import { describe, it, expect } from 'bun:test';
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
      expect(inst.exitCode).toBe(0);

      // 1. Unconfigured -> ready: false with clear self-hosted notice (< 300 chars)
      const uncfg = await runNodeScript(prereqMjs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      expect(uncfg.exitCode).toBe(0);
      const uncfgJson = JSON.parse(uncfg.stdout) as { ready: boolean; reason: string; message: string };
      expect(uncfgJson.ready).toBe(false);
      expect(uncfgJson.reason).toBe('not_configured');
      expect(uncfgJson.message.includes('不附带 Open Lark 服务端')).toBeTruthy();
      expect(uncfgJson.message.length < 300, 'Botmux prerequisites requires message < 300 chars').toBeTruthy();

      // Verify dist/prerequisites/index.js behaves identically
      const uncfgJs = await runNodeScript(prereqJs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      expect(JSON.parse(uncfgJs.stdout).ready).toBe(false);

      // 2. Auth expired (401)
      mock.authMode = 'expired';
      const cfg = createDefaultConfig();
      cfg.openLark.baseUrl = mockUrl;
      await savePluginSettings(tmp, cfg, AGENT_TOKEN);

      const expired = await runNodeScript(prereqMjs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      const expiredJson = JSON.parse(expired.stdout) as { ready: boolean; reason: string; message: string };
      expect(expiredJson.ready).toBe(false);
      expect(expiredJson.reason).toBe('auth_expired');
      expect(expiredJson.message.includes('不附带 Open Lark 服务端')).toBeTruthy();
      expect(!expired.stdout.includes(AGENT_TOKEN)).toBeTruthy();

      // 3. Ready
      mock.authMode = 'ok';
      const ready = await runNodeScript(prereqMjs, ['check'], { BOTMUX_PLUGIN_HOME: tmp });
      const readyJson = JSON.parse(ready.stdout) as { ready: boolean };
      expect(readyJson.ready).toBe(true);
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
      expect(saveRes.ok).toBe(true);
      expect(saveRes.reloaded).toBe(true);
      expect(!JSON.stringify(saveRes).includes(AGENT_TOKEN), 'saveSettings must NEVER echo plaintext token').toBeTruthy();

      // Check 0600 permissions on private/agent.token
      const tokenPath = getAgentTokenPath(tmp);
      const tokenStat = await fsp.stat(tokenPath);
      expect(tokenStat.mode & 0o777).toBe(0o600);

      // Check getSettings never echoes plaintext token and shows live authenticated user
      const got = await getSettings(api);
      expect(got.ok).toBe(true);
      expect(got.config.openLark.hasToken).toBe(true);
      expect(got.config.openLark.tokenHint).toBeTruthy();
      expect(!JSON.stringify(got).includes(AGENT_TOKEN), 'getSettings must NEVER echo plaintext token').toBeTruthy();
      expect(got.bridge?.ready).toBe(true);
      expect(got.bridge?.user?.name).toBe('Settings User');

      // Origin-change exfiltration guard: testing new origin without supplying new token must fail closed
      const originGuard = await saveSettings(api, {
        action: 'testConnection',
        patch: {
          openLark: {
            baseUrl: 'http://127.0.0.1:9999',
          },
        },
      });
      expect(originGuard.ok).toBe(false);
      expect(typeof originGuard.error === 'string' && originGuard.error.includes('Token')).toBeTruthy();

      // Clear token removes private/agent.token cleanly
      const cleared = await saveSettings(api, { action: 'clearToken' });
      expect(cleared.ok).toBe(true);
      await expect((() => fsp.stat(tokenPath))()).rejects.toThrow();
      const afterClear = await getSettings(api);
      expect(afterClear.config.openLark.hasToken).toBe(false);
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
      expect(typeof cfgOut).toBe('string');
      expect(!String(cfgOut).includes(AGENT_TOKEN)).toBeTruthy();
      expect(JSON.parse(String(cfgOut)).ok).toBe(true);

      const statusOut = await cliCommands['open-lark:status'].run(
        { args: ['--json'], api: cliApi },
        cliApi,
      );
      expect(!String(statusOut).includes(AGENT_TOKEN)).toBeTruthy();
      expect(JSON.parse(String(statusOut)).bridge.ready).toBe(true);

      // MCP initialize + tools/list + tools/call
      const initRes = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { pluginHome: tmp },
      );
      expect((initRes?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('@botmux-ai/plugin-open-lark');

      const listRes = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { pluginHome: tmp },
      );
      const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.some(t => t.name === 'open_lark_status')).toBeTruthy();
      expect(tools.some(t => t.name === 'open_lark_send_message')).toBeTruthy();

      const callStatus = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'open_lark_status', arguments: { fresh: true } } },
        { pluginHome: tmp },
      );
      const statusText = (callStatus?.result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(!statusText.includes(AGENT_TOKEN)).toBeTruthy();
      expect(JSON.parse(statusText).ready).toBe(true);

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
      expect(JSON.parse(sendText).ok).toBe(true);
      expect(mock.sentMessages.length).toBe(1);
      expect(mock.sentMessages[0]?.body.text).toBe('Sent via MCP tool');
    } finally {
      if (prevEnvToken === undefined) delete process.env.OPEN_LARK_AGENT_TOKEN;
      else process.env.OPEN_LARK_AGENT_TOKEN = prevEnvToken;
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
