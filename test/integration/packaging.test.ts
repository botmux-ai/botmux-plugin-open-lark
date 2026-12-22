import { describe, it, expect } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = resolve(import.meta.dirname, '..', '..');

function runCmd(
  bin: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolvePromise({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

function runCmdWithStdin(
  bin: string,
  args: string[],
  input: string,
  opts: { cwd: string; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, opts.timeoutMs ?? 30_000);
    child.stdout?.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', chunk => {
      stderr += String(chunk);
    });
    child.on('error', err => {
      clearTimeout(timer);
      resolvePromise({ exitCode: 1, stdout, stderr: stderr + String(err) });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
    child.stdin?.end(input);
  });
}

describe('Tarball packaging, zero-node_modules self-containment, and Node + Bun runtime compatibility', () => {
  it('packs via npm pack, installs with --ignore-scripts into a clean temp dir, and runs standalone dist/ under both Node and Bun', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-pack-test-'));
    try {
      const packRes = await runCmd('npm', ['pack', '--pack-destination', tmp, '--json'], {
        cwd: rootDir,
      });
      expect(packRes.exitCode, `npm pack failed: ${packRes.stderr}`).toBe(0);
      const packInfo = JSON.parse(packRes.stdout) as Array<{ filename: string }>;
      const tgzName = packInfo[0]?.filename;
      expect(tgzName, 'npm pack must emit a tarball filename').toBeTruthy();
      if (!tgzName) throw new Error('npm pack did not emit a tarball filename');
      const tgzPath = join(tmp, tgzName);

      // Verify tarball contains package/package.json and full package/dist/ layout
      const tarList = await runCmd('tar', ['-tzf', tgzPath], { cwd: tmp });
      expect(tarList.exitCode, `tar -tzf failed: ${tarList.stderr}`).toBe(0);
      const tarEntries = tarList.stdout.split(/\r?\n/).filter(Boolean);
      for (const expectedEntry of [
        'package/package.json',
        'package/dist/package.json',
        'package/dist/dashboard/index.js',
        'package/dist/server/settings.js',
        'package/dist/service/index.js',
        'package/dist/service/runner.js',
        'package/dist/cli/index.js',
        'package/dist/cli/commands.json',
        'package/dist/prerequisites/index.js',
        'package/dist/prerequisites/index.mjs',
        'package/dist/im-user-bridge/index.json',
        'package/dist/mcp/index.json',
        'package/dist/mcp/server.js',
        'package/dist/skills/open-lark/SKILL.md',
      ]) {
        expect(tarEntries.includes(expectedEntry), `Packed tarball must contain ${expectedEntry}`).toBeTruthy();
      }

      // Verify SRI sha512 format matches Botmux GitHub Release integrity contract
      const tgzBytes = await fsp.readFile(tgzPath);
      const sri = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
      expect(sri).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);

      // Install cleanly with --ignore-scripts --omit=dev
      const installDir = join(tmp, 'install-target');
      await fsp.mkdir(installDir, { recursive: true });
      await fsp.writeFile(
        join(installDir, 'package.json'),
        JSON.stringify({ name: 'tarball-consumer', private: true, version: '1.0.0' }),
      );

      const instRes = await runCmd(
        'npm',
        ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', tgzPath],
        { cwd: installDir },
      );
      expect(instRes.exitCode, `npm install tarball failed: ${instRes.stderr}`).toBe(0);

      // Copy ONLY dist/ to an isolated dir (exact simulation of ~/.botmux/plugins/open-lark/dist/)
      const installedPkgDir = join(installDir, 'node_modules', '@botmux-ai', 'plugin-open-lark');
      const isolatedDist = join(tmp, 'isolated-dist');
      await fsp.cp(join(installedPkgDir, 'dist'), isolatedDist, { recursive: true });

      const topPkgs = await fsp.readdir(join(installDir, 'node_modules'));
      expect(topPkgs.filter(p => !p.startsWith('.')), 'Installed tarball must pull ZERO runtime dependencies').toEqual(['@botmux-ai']);

      // Verify standalone dist imports and executes under Node
      const svcMod = await import(pathToFileURL(join(isolatedDist, 'service', 'index.js')).href);
      expect(svcMod.default().mode).toBe('auto');

      const settingsMod = await import(pathToFileURL(join(isolatedDist, 'server', 'settings.js')).href);
      expect(typeof settingsMod.getSettings).toBe('function');
      expect(typeof settingsMod.saveSettings).toBe('function');

      const cliMod = await import(pathToFileURL(join(isolatedDist, 'cli', 'index.js')).href);
      const statusOut = await cliMod.default['open-lark:status'].run(
        { args: ['--json'], api: { config: { path: join(tmp, 'fake-home', 'config.json') } } },
        { config: { path: join(tmp, 'fake-home', 'config.json') } },
      );
      expect(JSON.parse(String(statusOut)).bridge.reason).toBe('not_configured');

      const prereqCheck = await runCmd(
        process.execPath,
        [join(isolatedDist, 'prerequisites', 'index.mjs'), 'check'],
        { cwd: isolatedDist, env: { ...process.env, BOTMUX_PLUGIN_HOME: join(tmp, 'fake-home') } },
      );
      expect(prereqCheck.exitCode).toBe(0);
      expect(JSON.parse(prereqCheck.stdout).reason).toBe('not_configured');

      // Verify standalone dist ALSO runs cleanly under Bun (when bun is installed)
      const bunCheck = await runCmd('bun', ['--version'], { cwd: tmp });
      if (bunCheck.exitCode === 0) {
        const bunProbe = await runCmd(
          'bun',
          [
            '-e',
            [
              `const svc = (await import(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))})).default();`,
              `const settings = await import(${JSON.stringify(join(isolatedDist, 'server', 'settings.js'))});`,
              `const cli = (await import(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))})).default;`,
              `const prereq = await import(${JSON.stringify(join(isolatedDist, 'prerequisites', 'index.mjs'))});`,
              `const st = JSON.parse(await cli['open-lark:status'].run({ args: ['--json'] }, { config: { path: ${JSON.stringify(join(tmp, 'bun-home', 'config.json'))} } }));`,
              `const pr = await prereq.checkPrerequisites({ pluginHome: ${JSON.stringify(join(tmp, 'bun-home'))} });`,
              `if (svc.mode !== 'auto' || typeof settings.getSettings !== 'function' || st.bridge.reason !== 'not_configured' || pr.ready !== false) process.exit(2);`,
              `console.log('BUN_OK');`,
            ].join(' '),
          ],
          { cwd: tmp },
        );
        expect(bunProbe.exitCode, `Bun runtime check failed: ${bunProbe.stderr}`).toBe(0);
        expect(bunProbe.stdout.includes('BUN_OK')).toBeTruthy();
      }

      // Explicit Node probe: the in-process imports above run under the bun:test
      // runner, so verify the standalone bundle also executes under Node 22+.
      const nodeCheck = await runCmd('node', ['--version'], { cwd: tmp });
      if (nodeCheck.exitCode === 0) {
        const nodeProbe = await runCmd(
          'node',
          [
            '--input-type=module',
            '-e',
            [
              `const svc = (await import(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))})).default();`,
              `const settings = await import(${JSON.stringify(join(isolatedDist, 'server', 'settings.js'))});`,
              `const cli = (await import(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))})).default;`,
              `const prereq = await import(${JSON.stringify(join(isolatedDist, 'prerequisites', 'index.mjs'))});`,
              `const st = JSON.parse(await cli['open-lark:status'].run({ args: ['--json'] }, { config: { path: ${JSON.stringify(join(tmp, 'node-home', 'config.json'))} } }));`,
              `const pr = await prereq.checkPrerequisites({ pluginHome: ${JSON.stringify(join(tmp, 'node-home'))} });`,
              `if (svc.mode !== 'auto' || typeof settings.getSettings !== 'function' || st.bridge.reason !== 'not_configured' || pr.ready !== false) process.exit(2);`,
              `console.log('NODE_OK');`,
            ].join(' '),
          ],
          { cwd: tmp },
        );
        expect(nodeProbe.exitCode, `Node runtime check failed: ${nodeProbe.stderr}`).toBe(0);
        expect(nodeProbe.stdout.includes('NODE_OK')).toBeTruthy();
      }

      // MCP stdio server must complete initialize + tools/list under BOTH Bun and
      // Node (dist/mcp/index.json advertises the node command; Bun must also run it).
      const mcpInit = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pack-test', version: '1.0' } },
      });
      const mcpList = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const mcpInput = `${mcpInit}\n${mcpList}\n`;
      for (const [runtime, bin] of [
        ['bun', 'bun'],
        ['node', 'node'],
      ] as const) {
        const versionCheck = await runCmd(bin, ['--version'], { cwd: tmp });
        if (versionCheck.exitCode !== 0) continue;
        const mcpProbe = await runCmdWithStdin(bin, [join(isolatedDist, 'mcp', 'server.js')], mcpInput, {
          cwd: tmp,
        });
        expect(mcpProbe.exitCode, `${runtime} MCP handshake failed: ${mcpProbe.stderr}`).toBe(0);
        const lines = mcpProbe.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
        const init = lines.find((m: { id?: number }) => m.id === 1);
        const list = lines.find((m: { id?: number }) => m.id === 2);
        expect(init?.result?.serverInfo?.name).toBe('@botmux-ai/plugin-open-lark');
        expect(Array.isArray(list?.result?.tools) && list.result.tools.length >= 6).toBe(true);
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('defines dual-channel publish.yml (independent release-github and publish-npm jobs) and fail-closed README SRI install snippets', async () => {
    const workflowPath = join(rootDir, '.github', 'workflows', 'publish.yml');
    const yml = await fsp.readFile(workflowPath, 'utf8');

    expect(yml).toMatch(/tags:\s*\n\s*-\s*['"]v\*['"]/);
    expect(yml).toMatch(/^permissions:\s*\{\}/m);

    const releaseStart = yml.indexOf('\n  release-github:');
    const npmStart = yml.indexOf('\n  publish-npm:');
    expect(releaseStart > 0 && npmStart > releaseStart).toBeTruthy();

    const releaseSection = yml.slice(releaseStart, npmStart);
    const npmSection = yml.slice(npmStart);

    expect(!/^\s+needs:/m.test(releaseSection)).toBeTruthy();
    expect(!/^\s+needs:/m.test(npmSection)).toBeTruthy();
    expect(releaseSection.includes('bun-version: 1.5.0')).toBeTruthy();
    expect(releaseSection.includes('bun install --frozen-lockfile')).toBeTruthy();
    expect(releaseSection.includes('bun run test')).toBeTruthy();
    expect(releaseSection.includes('npm pack')).toBeTruthy();
    expect(releaseSection.includes('createHash("sha512")')).toBeTruthy();
    expect(releaseSection.includes('.sha512')).toBeTruthy();
    expect(releaseSection.includes('gh release create "${GITHUB_REF_NAME}"')).toBeTruthy();
    expect(npmSection.includes('npm install -g npm@^11.5.1')).toBeTruthy();
    expect(npmSection.includes('bun-version: 1.5.0')).toBeTruthy();
    expect(npmSection.includes('bun install --frozen-lockfile')).toBeTruthy();
    expect(npmSection.includes('bun run test')).toBeTruthy();
    expect(npmSection.includes('npm publish --access public --provenance')).toBeTruthy();

    // ci.yml must use Bun 1.5.0 native install/test while retaining Node for the
    // npm-pack tarball self-containment probe.
    const ciYml = await fsp.readFile(join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ciYml.includes('oven-sh/setup-bun@v2')).toBeTruthy();
    expect(ciYml.includes('bun-version: 1.5.0')).toBeTruthy();
    expect(ciYml.includes('bun install --frozen-lockfile')).toBeTruthy();
    expect(ciYml.includes('bun run test')).toBeTruthy();

    const readme = await fsp.readFile(join(rootDir, 'README.md'), 'utf8');
    const gatedMatches = readme.match(
      /test -n "\$\{EXPECTED\}" \\\n\s+&& test "\$\{ACTUAL\}" = "\$\{EXPECTED\}" \\\n\s+&& botmux plugin install "\.\/botmux-ai-plugin-open-lark-\$\{VERSION\}\.tgz"/g,
    );
    expect(gatedMatches?.length, 'Both EN and ZH README GitHub Release snippets must fail-closed gate install after SRI check').toBe(2);
  });
});
