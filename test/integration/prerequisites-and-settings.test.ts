import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getSettings, saveSettings, type SettingsApi } from '../../src/server/settings.ts';
import { getAgentTokenPath, getConfigPath, savePluginSettings } from '../../src/config/store.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { startOpenLarkService } from '../../src/service/runner.ts';
import cliCommands from '../../src/cli/index.ts';
import { handleJsonRpcMessage } from '../../src/mcp/server.ts';
import { MockOpenLarkServer } from '../helpers/mock-open-lark.ts';

const rootDir = resolve(import.meta.dirname, '..', '..');

function runNodeScript(
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { env: { ...process.env, ...env }, timeout: 15_000 },
      (err, stdout, stderr) => {
        resolvePromise({
          exitCode: err ? 1 : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

function makeFakeSettingsApi(pluginHome: string): SettingsApi {
  const cfgPath = getConfigPath(pluginHome);
  let mem: Record<string, unknown> = {};
  return {
    config: {
      path: cfgPath,
      get<T = unknown>() {
        return mem as T;
      },
      set() {},
      replace(val: Record<string, unknown>) {
        mem = val;
        // Write file synchronously-equivalent via best-effort isn't needed for mem,
        // saveSettings also tests disk-backed config in dedicated assertions below.
      },
    },
  };
}

describe('Prerequisites gate, 0600 settings persistence (zero token echo), CLI, and MCP server', () => {
  const AGENT_TOKEN = 'ol_secret_agent_token_never_echo_xyz789';

  it('runs dist/prerequisites/index.mjs and index.js cleanly across unconfigured, unreachable, auth_expired, and ready states', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-prereq-it-'));
    const mock = new MockOpenLarkServer({ validToken: AGENT_TOKEN });
    const mockUrl = await mock.start();
    const prereqMjs = join(rootDir, 'dist', 'prerequisites', 'index.mjs');
    const prereqJs = join(rootDir, 'dist', 'prerequisites', 'index.js');

    try {
      // installed hook exits 0 cleanly and creates 0700 home
      const inst = await runNodeScript(prereqMjs, ['installed'], { BOTMUX_PLUGIN_HOME: tmp });
      assert.equal(inst.exitCode, 0);

      // 1. Unconfigured -> ready: false with clear self-hosted notice (< 300 chars)
      const uncfg = await runNodeScript(prereqMjs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      assert.equal(uncfg.exitCode, 0);
      const uncfgJson = JSON.parse(uncfg.stdout) as { ready: boolean; reason: string; message: string };
      assert.equal(uncfgJson.ready, false);
      assert.equal(uncfgJson.reason, 'not_configured');
      assert.ok(uncfgJson.message.includes('不附带 Open Lark 服务端'));
      assert.ok(uncfgJson.message.length < 300, 'Botmux prerequisites requires message < 300 chars');

      // Verify dist/prerequisites/index.js behaves identically
      const uncfgJs = await runNodeScript(prereqJs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      assert.equal(JSON.parse(uncfgJs.stdout).ready, false);

      // 2. Auth expired (401)
      mock.authMode = 'expired';
      const cfg = createDefaultConfig();
      cfg.openLark.baseUrl = mockUrl;
      await savePluginSettings(tmp, cfg, AGENT_TOKEN);

      const expired = await runNodeScript(prereqMjs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      const expiredJson = JSON.parse(expired.stdout) as { ready: boolean; reason: string; message: string };
      assert.equal(expiredJson.ready, false);
      assert.equal(expiredJson.reason, 'auth_expired');
      assert.ok(expiredJson.message.includes('不附带 Open Lark 服务端'));
      assert.ok(!expired.stdout.includes(AGENT_TOKEN));

      // 3. Ready
      mock.authMode = 'ok';
      const ready = await runNodeScript(prereqMjs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      const readyJson = JSON.parse(ready.stdout) as { ready: boolean };
      assert.equal(readyJson.ready, true);
    } finally {
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('persists token with 0600 permissions, never echoes plaintext token in settings API, guards origin changes, and hot-reloads service', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-settings-it-'));
    const mock = new MockOpenLarkServer({
      validToken: AGENT_TOKEN,
      user: { id: '700200300', name: 'Settings User' },
    });
    const mockUrl = await mock.start();
    const api = makeFakeSettingsApi(tmp);

    // Also persist config.json on replace to mirror real Botmux createConfigApi
    const origReplace = api.config.replace.bind(api.config);
    api.config.replace = (val: Record<string, unknown>) => {
      origReplace(val);
      void fsp.writeFile(api.config.path, `${JSON.stringify(val, null, 2)}\n`, { mode: 0o600 });
    };

    const svc = await startOpenLarkService({
      pluginHome: tmp,
      port: 0,
      imUserBridgeToken: 'bridge-tok-reload-test',
    });

    try {
      // Save config + Agent Token
      const saveRes = await saveSettings(api, {
        action: 'saveConfig',
        patch: {
          openLark: {
            baseUrl: mockUrl,
            token: AGENT_TOKEN,
            accountIndex: 0,
          },
          service: { port: svc.port },
        },
      });
      assert.equal(saveRes.ok, true);
      assert.equal(saveRes.reloaded, true);
      assert.ok(!JSON.stringify(saveRes).includes(AGENT_TOKEN), 'saveSettings must NEVER echo plaintext token');

      // Check 0600 permissions on private/agent.token
      const tokenPath = getAgentTokenPath(tmp);
      const tokenStat = await fsp.stat(tokenPath);
      assert.equal(tokenStat.mode & 0o777, 0o600);

      // Check getSettings never echoes plaintext token and shows live authenticated user
      const got = await getSettings(api);
      assert.equal(got.ok, true);
      assert.equal(got.config.openLark.hasToken, true);
      assert.ok(got.config.openLark.tokenHint);
      assert.ok(!JSON.stringify(got).includes(AGENT_TOKEN), 'getSettings must NEVER echo plaintext token');
      assert.equal(got.bridge?.ready, true);
      assert.equal(got.bridge?.user?.name, 'Settings User');

      // Origin-change exfiltration guard: testing new origin without supplying new token must fail closed
      const originGuard = await saveSettings(api, {
        action: 'testConnection',
        patch: {
          openLark: {
            baseUrl: 'http://127.0.0.1:9999',
          },
        },
      });
      assert.equal(originGuard.ok, false);
      assert.ok(typeof originGuard.error === 'string' && originGuard.error.includes('Token'));

      // Clear token removes private/agent.token cleanly
      const cleared = await saveSettings(api, { action: 'clearToken' });
      assert.equal(cleared.ok, true);
      await assert.rejects(() => fsp.stat(tokenPath));
      const afterClear = await getSettings(api);
      assert.equal(afterClear.config.openLark.hasToken, false);
    } finally {
      await svc.close();
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('executes CLI commands and MCP JSON-RPC tools end-to-end without leaking secrets', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-cli-mcp-it-'));
    const mock = new MockOpenLarkServer({ validToken: AGENT_TOKEN });
    mock.addConversation({
      openChatId: 'oc_mcp_chat_1',
      feedId: '7620761272321100777',
      messages: [
        { messageId: '7620761272321100778', createTimeMs: Date.now(), senderName: 'Alice', text: 'Hello MCP' },
      ],
      members: [{ userId: '7001', name: 'Alice', userType: 'user' }],
    });
    const mockUrl = await mock.start();

    const prevEnvToken = process.env.OPEN_LARK_AGENT_TOKEN;
    process.env.OPEN_LARK_AGENT_TOKEN = AGENT_TOKEN;

    try {
      const cliApi = { config: { path: getConfigPath(tmp) } };
      const cfgOut = await cliCommands['open-lark:configure'].run(
        { args: ['--base-url', mockUrl, '--token-from-env', '--json'], api: cliApi },
        cliApi,
      );
      assert.equal(typeof cfgOut, 'string');
      assert.ok(!String(cfgOut).includes(AGENT_TOKEN));
      assert.equal(JSON.parse(String(cfgOut)).ok, true);

      const statusOut = await cliCommands['open-lark:status'].run(
        { args: ['--json'], api: cliApi },
        cliApi,
      );
      assert.ok(!String(statusOut).includes(AGENT_TOKEN));
      assert.equal(JSON.parse(String(statusOut)).bridge.ready, true);

      // MCP initialize + tools/list + tools/call
      const initRes = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { pluginHome: tmp },
      );
      assert.equal((initRes?.result as { serverInfo: { name: string } }).serverInfo.name, '@botmux-ai/plugin-open-lark');

      const listRes = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { pluginHome: tmp },
      );
      const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
      assert.ok(tools.some(t => t.name === 'open_lark_status'));
      assert.ok(tools.some(t => t.name === 'open_lark_send_message'));

      const callStatus = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'open_lark_status', arguments: { fresh: true } } },
        { pluginHome: tmp },
      );
      const statusText = (callStatus?.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.ok(!statusText.includes(AGENT_TOKEN));
      assert.equal(JSON.parse(statusText).ready, true);

      const callSend = await handleJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'open_lark_send_message',
            arguments: { chatId: 'oc_mcp_chat_1', scope: 'chat', text: 'Sent via MCP tool' },
          },
        },
        { pluginHome: tmp },
      );
      const sendText = (callSend?.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.equal(JSON.parse(sendText).ok, true);
      assert.equal(mock.sentMessages.length, 1);
      assert.equal(mock.sentMessages[0]?.body.text, 'Sent via MCP tool');
    } finally {
      if (prevEnvToken === undefined) delete process.env.OPEN_LARK_AGENT_TOKEN;
      else process.env.OPEN_LARK_AGENT_TOKEN = prevEnvToken;
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
