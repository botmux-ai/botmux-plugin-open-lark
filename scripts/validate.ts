#!/usr/bin/env bun
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PLUGIN_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const CLI_NAME_RE = /^[a-z][a-z0-9._:-]{0,63}$/;
const CATEGORY_RE = /^[a-z][a-z0-9-]{0,31}$/;

function assertNoSymlinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    assert.ok(!st.isSymbolicLink(), `Symlink forbidden in dist/: ${full}`);
    if (st.isDirectory()) assertNoSymlinks(full);
  }
}

function validatePackageManifest(): void {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    license?: string;
    keywords?: string[];
    files?: string[];
    dependencies?: Record<string, unknown>;
    publishConfig?: { registry?: string; access?: string };
    botmux?: {
      schemaVersion?: number;
      id?: string;
      displayName?: string;
      service?: { mode?: string };
      prerequisites?: boolean;
    };
  };
  assert.equal(pkg.name, '@botmux-ai/plugin-open-lark');
  assert.match(pkg.version, SEMVER_RE);
  assert.equal(pkg.license, 'MIT');
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('botmux-plugin'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('dist/'));
  assert.equal(pkg.publishConfig?.registry, 'https://registry.npmjs.org/');
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.equal(
    Object.keys(pkg.dependencies ?? {}).length,
    0,
    'Plugin must have zero runtime dependencies',
  );
  assert.equal(pkg.botmux?.schemaVersion, 1);
  assert.equal(pkg.botmux?.id, 'open-lark');
  assert.equal(pkg.botmux?.displayName, 'Open Lark');
  assert.match(pkg.botmux?.id ?? '', PLUGIN_ID_RE);
  assert.equal(pkg.botmux?.service?.mode, 'auto');
  assert.equal(pkg.botmux?.prerequisites, true);
}

function validateLockfileRegistry(): void {
  // bun.lock must only reference the public npm registry (or omit the resolved
  // URL, which Bun treats as the default registry) — no internal mirrors.
  const lockPath = join(rootDir, 'bun.lock');
  assert.ok(existsSync(lockPath), 'bun.lock must be committed');
  const lockText = readFileSync(lockPath, 'utf8');
  const resolvedUrls = [...lockText.matchAll(/"(https?:\/\/[^"]+)"/g)].map(m => m[1]!);
  for (const url of resolvedUrls) {
    assert.ok(
      url.startsWith('https://registry.npmjs.org/'),
      `bun.lock must only reference https://registry.npmjs.org/, got: ${url}`,
    );
  }
}

function validateDistLayout(): void {
  const requiredFiles = [
    'package.json',
    'service/index.js',
    'service/runner.js',
    'server/settings.js',
    'dashboard/index.js',
    'cli/index.js',
    'cli/commands.json',
    'prerequisites/index.js',
    'prerequisites/index.mjs',
    'im-user-bridge/index.json',
    'mcp/index.json',
    'mcp/server.js',
    'skills/open-lark/SKILL.md',
    'botmux-build/stamp',
  ];
  for (const rel of requiredFiles) {
    const full = join(distDir, rel);
    assert.ok(existsSync(full) && statSync(full).isFile(), `Missing required dist file: ${rel}`);
  }
  assertNoSymlinks(distDir);

  const distPkg = JSON.parse(readFileSync(join(distDir, 'package.json'), 'utf8')) as {
    private?: boolean;
    type?: string;
  };
  assert.equal(distPkg.private, true);
  assert.equal(distPkg.type, 'module');

  // Ensure zero react / node:* imports in browser dashboard bundle
  const dashboardSrc = readFileSync(join(distDir, 'dashboard', 'index.js'), 'utf8');
  assert.ok(!/\bfrom\s+["']react["']/.test(dashboardSrc), 'Dashboard must NOT import/bundle react');
  assert.ok(!/\bfrom\s+["']node:/.test(dashboardSrc), 'Dashboard browser bundle must NOT import node:*');
  assert.ok(!/bun:sqlite/.test(dashboardSrc), 'Must not reference bun:sqlite');

  for (const rel of [
    'service/index.js',
    'service/runner.js',
    'server/settings.js',
    'cli/index.js',
    'prerequisites/index.js',
    'prerequisites/index.mjs',
    'mcp/server.js',
  ]) {
    const code = readFileSync(join(distDir, rel), 'utf8');
    assert.ok(!/bun:sqlite/.test(code), `Forbidden bun:sqlite import in dist/${rel}`);
  }

  // Exact imUserBridge v1 protocol contract check
  const bridgeJson = JSON.parse(readFileSync(join(distDir, 'im-user-bridge', 'index.json'), 'utf8'));
  assert.deepEqual(bridgeJson, {
    schemaVersion: 1,
    platforms: ['lark'],
    capabilities: ['status', 'send', 'react', 'inbound'],
    endpoints: {
      status: '/botmux/im-user-bridge/status',
      send: '/botmux/im-user-bridge/send',
      react: '/botmux/im-user-bridge/react',
      inboundPoll: '/botmux/im-user-bridge/inbound/poll',
    },
  });

  // MCP descriptor check
  const mcpJson = JSON.parse(readFileSync(join(distDir, 'mcp', 'index.json'), 'utf8'));
  assert.equal(mcpJson.transport, 'stdio');
  assert.deepEqual(mcpJson.command, ['node', './mcp/server.js']);

  // CLI commands check
  const commandsJson = JSON.parse(readFileSync(join(distDir, 'cli', 'commands.json'), 'utf8')) as {
    schemaVersion: number;
    commands: Array<{ name: string }>;
  };
  assert.equal(commandsJson.schemaVersion, 1);
  assert.ok(Array.isArray(commandsJson.commands) && commandsJson.commands.length === 4);
  for (const cmd of commandsJson.commands) {
    assert.match(cmd.name, CLI_NAME_RE);
  }
}

function validateMarketEntry(): void {
  const entryPath = join(rootDir, 'docs', 'plugin-market-entry.json');
  assert.ok(existsSync(entryPath), 'Missing docs/plugin-market-entry.json');
  const entry = JSON.parse(readFileSync(entryPath, 'utf8')) as Record<string, unknown>;

  const allowedKeys = new Set([
    'id',
    'package',
    'displayName',
    'description',
    'repo',
    'docs',
    'categories',
    'compatibility',
    'official',
    'distribution',
  ]);
  for (const key of Object.keys(entry)) {
    assert.ok(allowedKeys.has(key), `Unexpected market entry key: ${key}`);
  }
  assert.equal(entry.id, 'open-lark');
  assert.equal(entry.package, '@botmux-ai/plugin-open-lark');
  assert.equal(entry.official, true);
  assert.ok(typeof entry.displayName === 'string' && (entry.displayName as string).length >= 1);
  assert.ok(typeof entry.description === 'string' && (entry.description as string).length >= 1);
  assert.ok(typeof entry.repo === 'string' && (entry.repo as string).startsWith('https://'));
  if (entry.docs !== undefined) {
    assert.ok(typeof entry.docs === 'string' && (entry.docs as string).startsWith('https://'));
  }
  assert.ok(Array.isArray(entry.categories) && entry.categories.length >= 1);
  for (const c of entry.categories as string[]) {
    assert.match(c, CATEGORY_RE);
  }
  assert.deepEqual(Object.keys((entry.compatibility ?? {}) as object), ['botmux']);
  assert.ok(
    typeof (entry.compatibility as { botmux?: unknown })?.botmux === 'string' &&
      (entry.compatibility as { botmux: string }).botmux.length > 0,
  );
  assert.equal((entry.distribution as { type?: string })?.type, 'github-release');
  assert.equal((entry.distribution as { repo?: string })?.repo, 'botmux-ai/botmux-plugin-open-lark');
  assert.equal(
    (entry.distribution as { assetPattern?: string })?.assetPattern,
    'botmux-ai-plugin-open-lark-*.tgz',
  );
}

async function validateStandaloneDistCopy(): Promise<void> {
  const sandbox = mkdtempSync(join(tmpdir(), 'botmux-plugin-open-lark-validate-'));
  const copiedDist = join(sandbox, 'dist');
  const fakeHome = join(sandbox, 'plugin-home');
  try {
    cpSync(distDir, copiedDist, { recursive: true });

    // 1. Service factory check
    const svcMod = (await import(pathToFileURL(join(copiedDist, 'service', 'index.js')).href)) as {
      default: (config?: unknown) => Record<string, any>;
    };
    assert.equal(typeof svcMod.default, 'function');
    const defDefault = svcMod.default();
    assert.equal(defDefault.mode, 'auto');
    assert.equal(defDefault.pm2.script, './service/runner.js');
    assert.equal(defDefault.pm2.env.PORT, String(defDefault.port));

    const defCustom = svcMod.default({
      config: { get: (k: string) => (k === 'service.port' ? 19555 : undefined) },
    });
    assert.equal(defCustom.port, 19555);
    assert.equal(defCustom.pm2.env.PORT, '19555');
    const urls = defCustom.urls({ host: '[::1]', env: {}, port: 19555 });
    assert.equal(urls.healthUrl, 'http://[::1]:19555/health');

    // Built service advertises v0.3 features and the additive inbound v1 capability.
    const runnerMod = (await import(pathToFileURL(join(copiedDist, 'service', 'runner.js')).href)) as {
      startOpenLarkService: (opts: {
        pluginHome: string;
        port: number;
        imUserBridgeToken: string;
      }) => Promise<{ port: number; close: () => Promise<void> }>;
    };
    const running = await runnerMod.startOpenLarkService({
      pluginHome: fakeHome,
      port: 0,
      imUserBridgeToken: 'standalone-validation-host-token',
    });
    try {
      const statusResponse = await fetch(`http://127.0.0.1:${running.port}/botmux/im-user-bridge/status`, {
        headers: {
          Authorization: 'Bearer standalone-validation-host-token',
          'X-Botmux-Plugin-Id': 'open-lark',
        },
      });
      assert.equal(statusResponse.status, 200);
      const status = (await statusResponse.json()) as {
        capabilities: string[];
        features: Record<string, unknown>;
      };
      assert.deepEqual(status.capabilities, ['status', 'send', 'react', 'inbound']);
      assert.deepEqual(status.features, {
        image: true,
        file: true,
        quote: true,
        react: true,
        inboundPoll: true,
        mentions: true,
        emojis: true,
        richText: true,
        postTitle: true,
        inlineImages: true,
        maxImageBytes: 7340032,
        maxFileBytes: 20971520,
        maxAttachments: 5,
        endpoints: {
          members: '/botmux/im-user-bridge/members',
          emojis: '/botmux/im-user-bridge/emojis',
          media: '/botmux/im-user-bridge/media',
        },
      });
      const unauthenticated = await fetch(`http://127.0.0.1:${running.port}/botmux/im-user-bridge/emojis`);
      assert.equal(unauthenticated.status, 401);
    } finally {
      await running.close();
    }

    // 2. Settings adapter check (never returns plaintext token)
    const settingsMod = (await import(pathToFileURL(join(copiedDist, 'server', 'settings.js')).href)) as {
      getSettings: (api: unknown) => Promise<{ ok: boolean; config?: { openLark?: { hasToken: boolean } }; bridge?: { reason?: string } }>;
      saveSettings: (...args: unknown[]) => unknown;
    };
    assert.equal(typeof settingsMod.getSettings, 'function');
    assert.equal(typeof settingsMod.saveSettings, 'function');
    let memCfg: Record<string, unknown> = {};
    const fakeApi = {
      config: {
        path: join(fakeHome, 'config.json'),
        get: () => memCfg,
        set: () => {},
        replace: (v: Record<string, unknown>) => {
          memCfg = v;
        },
      },
    };
    const initial = await settingsMod.getSettings(fakeApi);
    assert.equal(initial.ok, true);
    assert.equal(initial.config?.openLark?.hasToken, false);
    assert.equal(initial.bridge?.reason, 'not_configured');

    // 3. Prerequisites check (fails closed with clear notice when unconfigured)
    const prereqMod = (await import(pathToFileURL(join(copiedDist, 'prerequisites', 'index.mjs')).href)) as {
      checkPrerequisites: (opts: { pluginHome: string }) => Promise<{ ready: boolean; reason?: string; message?: string }>;
    };
    const prereqRes = await prereqMod.checkPrerequisites({ pluginHome: fakeHome });
    assert.equal(prereqRes.ready, false);
    assert.equal(prereqRes.reason, 'not_configured');
    assert.ok(prereqRes.message?.includes('不附带 Open Lark 服务端'));

    // 4. CLI commands index matches exported handlers
    const commandsJson = JSON.parse(readFileSync(join(copiedDist, 'cli', 'commands.json'), 'utf8')) as {
      commands: Array<{ name: string }>;
    };
    const cliMod = (await import(pathToFileURL(join(copiedDist, 'cli', 'index.js')).href)) as Record<
      string,
      unknown
    > & { default?: Record<string, unknown> };
    const cliMap = (cliMod.default ?? cliMod) as Record<string, unknown>;
    for (const entry of commandsJson.commands) {
      const handler = cliMap[entry.name];
      assert.ok(
        typeof handler === 'function' ||
          (handler && typeof (handler as { run?: unknown }).run === 'function'),
        `CLI handler missing for ${entry.name}`,
      );
    }

    // 5. Dashboard exports default + integrated management prerequisite gate
    const dashMod = (await import(pathToFileURL(join(copiedDist, 'dashboard', 'index.js')).href)) as {
      default?: unknown;
      management?: { version?: number; placement?: string; Component?: unknown };
    };
    assert.equal(typeof dashMod.default, 'function');
    assert.equal(dashMod.management?.version, 1);
    assert.equal(dashMod.management?.placement, 'before-scope-controls');
    assert.equal(typeof dashMod.management?.Component, 'function');

    // 6. MCP module check
    const mcpMod = (await import(pathToFileURL(join(copiedDist, 'mcp', 'server.js')).href)) as {
      MCP_TOOLS?: unknown[];
    };
    assert.ok(Array.isArray(mcpMod.MCP_TOOLS) && (mcpMod.MCP_TOOLS?.length ?? 0) >= 6);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

validatePackageManifest();
validateLockfileRegistry();
validateDistLayout();
validateMarketEntry();
await validateStandaloneDistCopy();
console.log('All @botmux-ai/plugin-open-lark build & standalone dist validations passed.');
