import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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

describe('Tarball packaging, zero-node_modules self-containment, and Node + Bun runtime compatibility', () => {
  it('packs via npm pack, installs with --ignore-scripts into a clean temp dir, and runs standalone dist/ under both Node and Bun', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-pack-test-'));
    try {
      const packRes = await runCmd('npm', ['pack', '--pack-destination', tmp, '--json'], {
        cwd: rootDir,
      });
      assert.equal(packRes.exitCode, 0, `npm pack failed: ${packRes.stderr}`);
      const packInfo = JSON.parse(packRes.stdout) as Array<{ filename: string }>;
      const tgzName = packInfo[0]?.filename;
      assert.ok(tgzName, 'npm pack must emit a tarball filename');
      const tgzPath = join(tmp, tgzName);

      // Verify tarball contains package/package.json and full package/dist/ layout
      const tarList = await runCmd('tar', ['-tzf', tgzPath], { cwd: tmp });
      assert.equal(tarList.exitCode, 0, `tar -tzf failed: ${tarList.stderr}`);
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
        assert.ok(
          tarEntries.includes(expectedEntry),
          `Packed tarball must contain ${expectedEntry}`,
        );
      }

      // Verify SRI sha512 format matches Botmux GitHub Release integrity contract
      const tgzBytes = await fsp.readFile(tgzPath);
      const sri = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
      assert.match(sri, /^sha512-[A-Za-z0-9+/]{86}==$/);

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
      assert.equal(instRes.exitCode, 0, `npm install tarball failed: ${instRes.stderr}`);

      // Copy ONLY dist/ to an isolated dir (exact simulation of ~/.botmux/plugins/open-lark/dist/)
      const installedPkgDir = join(installDir, 'node_modules', '@botmux-ai', 'plugin-open-lark');
      const isolatedDist = join(tmp, 'isolated-dist');
      await fsp.cp(join(installedPkgDir, 'dist'), isolatedDist, { recursive: true });

      const topPkgs = await fsp.readdir(join(installDir, 'node_modules'));
      assert.deepEqual(
        topPkgs.filter(p => !p.startsWith('.')),
        ['@botmux-ai'],
        'Installed tarball must pull ZERO runtime dependencies',
      );

      // Verify standalone dist imports and executes under Node
      const svcMod = await import(pathToFileURL(join(isolatedDist, 'service', 'index.js')).href);
      assert.equal(svcMod.default().mode, 'auto');

      const settingsMod = await import(pathToFileURL(join(isolatedDist, 'server', 'settings.js')).href);
      assert.equal(typeof settingsMod.getSettings, 'function');
      assert.equal(typeof settingsMod.saveSettings, 'function');

      const cliMod = await import(pathToFileURL(join(isolatedDist, 'cli', 'index.js')).href);
      const statusOut = await cliMod.default['open-lark:status'].run(
        { args: ['--json'], api: { config: { path: join(tmp, 'fake-home', 'config.json') } } },
        { config: { path: join(tmp, 'fake-home', 'config.json') } },
      );
      assert.equal(JSON.parse(String(statusOut)).bridge.reason, 'not_configured');

      const prereqCheck = await runCmd(
        process.execPath,
        [join(isolatedDist, 'prerequisites', 'index.mjs'), 'check'],
        { cwd: isolatedDist, env: { ...process.env, BOTMUX_PLUGIN_HOME: join(tmp, 'fake-home') } },
      );
      assert.equal(prereqCheck.exitCode, 0);
      assert.equal(JSON.parse(prereqCheck.stdout).reason, 'not_configured');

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
        assert.equal(bunProbe.exitCode, 0, `Bun runtime check failed: ${bunProbe.stderr}`);
        assert.ok(bunProbe.stdout.includes('BUN_OK'));
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('defines dual-channel publish.yml (independent release-github and publish-npm jobs) and fail-closed README SRI install snippets', async () => {
    const workflowPath = join(rootDir, '.github', 'workflows', 'publish.yml');
    const yml = await fsp.readFile(workflowPath, 'utf8');

    assert.match(yml, /tags:\s*\n\s*-\s*['"]v\*['"]/);
    assert.match(yml, /^permissions:\s*\{\}/m);

    const releaseStart = yml.indexOf('\n  release-github:');
    const npmStart = yml.indexOf('\n  publish-npm:');
    assert.ok(releaseStart > 0 && npmStart > releaseStart);

    const releaseSection = yml.slice(releaseStart, npmStart);
    const npmSection = yml.slice(npmStart);

    assert.ok(!/^\s+needs:/m.test(releaseSection));
    assert.ok(!/^\s+needs:/m.test(npmSection));
    assert.ok(releaseSection.includes('createHash("sha512")'));
    assert.ok(releaseSection.includes('.sha512'));
    assert.ok(releaseSection.includes('gh release create "${GITHUB_REF_NAME}"'));
    assert.ok(npmSection.includes('npm install -g npm@^11.5.1'));
    assert.ok(npmSection.includes('npm publish --access public --provenance'));

    const readme = await fsp.readFile(join(rootDir, 'README.md'), 'utf8');
    const gatedMatches = readme.match(
      /test -n "\$\{EXPECTED\}" \\\n\s+&& test "\$\{ACTUAL\}" = "\$\{EXPECTED\}" \\\n\s+&& botmux plugin install "\.\/botmux-ai-plugin-open-lark-\$\{VERSION\}\.tgz"/g,
    );
    assert.equal(
      gatedMatches?.length,
      2,
      'Both EN and ZH README GitHub Release snippets must fail-closed gate install after SRI check',
    );
  });
});
