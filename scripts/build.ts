#!/usr/bin/env bun
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const stampDirName = 'botmux-build';

function assertNoSymlinks(dir: string): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in build output: ${full}`);
    }
    if (st.isDirectory()) {
      assertNoSymlinks(full);
    }
  }
}

function copyTreeNoSymlinks(src: string, dst: string): void {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink in source tree: ${src}`);
  }
  if (st.isFile()) {
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { preserveTimestamps: true });
    return;
  }
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src)) {
    copyTreeNoSymlinks(join(src, entry), join(dst, entry));
  }
}

async function bundle(entry: string, outfile: string, target: 'bun' | 'browser'): Promise<void> {
  const result = await Bun.build({
    entrypoints: [entry],
    target,
    format: 'esm',
  });
  if (!result.success) {
    const logs = result.logs.map(log => `${log.level}: ${log.message}`).join('\n');
    throw new Error(`Bun.build failed for ${entry}\n${logs}`);
  }
  const output = result.outputs[0];
  if (!output) {
    throw new Error(`Bun.build produced no output for ${entry}`);
  }
  mkdirSync(dirname(outfile), { recursive: true });
  // BuildArtifact extends Blob in Bun 1.5 — write the artifact directly.
  await Bun.write(outfile, output);
}

const bundleNode = (entry: string, outfile: string): Promise<void> =>
  bundle(entry, outfile, 'bun');

const bundleBrowser = (entry: string, outfile: string): Promise<void> =>
  bundle(entry, outfile, 'browser');

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function swapDistAtomically(stagingDir: string): void {
  mkdirSync(distDir, { recursive: true });
  const backupDir = join(rootDir, `.dist-previous-${process.pid}-${Date.now()}`);
  mkdirSync(backupDir, { recursive: true });

  const movedOut: string[] = [];
  const movedIn: string[] = [];

  try {
    for (const name of readdirSync(distDir)) {
      if (name === stampDirName) continue;
      renameSync(join(distDir, name), join(backupDir, name));
      movedOut.push(name);
    }

    for (const name of readdirSync(stagingDir)) {
      if (name === stampDirName) continue;
      renameSync(join(stagingDir, name), join(distDir, name));
      movedIn.push(name);
    }

    // Write dist/botmux-build/stamp LAST so Botmux --link supervisor reloads cleanly once
    const stampDir = join(distDir, stampDirName);
    mkdirSync(stampDir, { recursive: true });
    writeFileSync(join(stampDir, 'stamp'), `${Date.now()}\n`, 'utf8');

    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  } catch (err) {
    for (const name of movedIn) {
      rmSync(join(distDir, name), { recursive: true, force: true });
    }
    for (const name of movedOut) {
      if (existsSync(join(backupDir, name))) {
        renameSync(join(backupDir, name), join(distDir, name));
      }
    }
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    throw err;
  }
}

async function main(): Promise<void> {
  const stagingDir = join(rootDir, `.dist-next-${process.pid}-${Date.now()}`);
  mkdirSync(stagingDir, { recursive: true });

  try {
    // 1. Emit dist/package.json so standalone installed dist/ always resolves ESM
    writeJson(join(stagingDir, 'package.json'), {
      private: true,
      type: 'module',
    });

    // 2. Bundle all Node + Browser runtime entrypoints into self-contained ESM
    await Promise.all([
      bundleNode(
        join(rootDir, 'src', 'service', 'index.ts'),
        join(stagingDir, 'service', 'index.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'service', 'runner.ts'),
        join(stagingDir, 'service', 'runner.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'server', 'settings.ts'),
        join(stagingDir, 'server', 'settings.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'cli', 'index.ts'),
        join(stagingDir, 'cli', 'index.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'prerequisites', 'index.ts'),
        join(stagingDir, 'prerequisites', 'index.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'prerequisites', 'index.ts'),
        join(stagingDir, 'prerequisites', 'index.mjs'),
      ),
      bundleNode(
        join(rootDir, 'src', 'mcp', 'server.ts'),
        join(stagingDir, 'mcp', 'server.js'),
      ),
      bundleBrowser(
        join(rootDir, 'src', 'dashboard', 'index.ts'),
        join(stagingDir, 'dashboard', 'index.js'),
      ),
    ]);

    // 3. Emit dist/im-user-bridge/index.json (exact Botmux imUserBridge v1 protocol)
    writeJson(join(stagingDir, 'im-user-bridge', 'index.json'), {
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

    // 4. Emit dist/mcp/index.json
    writeJson(join(stagingDir, 'mcp', 'index.json'), {
      transport: 'stdio',
      command: ['node', './mcp/server.js'],
    });

    // 5. Copy skills/ tree into dist/skills/
    copyTreeNoSymlinks(join(rootDir, 'skills'), join(stagingDir, 'skills'));

    // 6. Generate dist/cli/commands.json from compiled CLI bundle
    const cliEntry = join(stagingDir, 'cli', 'index.js');
    const cliMod = await import(pathToFileURL(cliEntry).href);
    const cliMap: Record<string, unknown> = (cliMod.default ?? cliMod) as Record<string, unknown>;
    const commands = Object.entries(cliMap)
      .map(([name, handler]) => ({
        name,
        ...(typeof handler === 'object' && handler && typeof (handler as { description?: unknown }).description === 'string'
          ? { description: (handler as { description: string }).description }
          : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    writeJson(join(stagingDir, 'cli', 'commands.json'), {
      schemaVersion: 1,
      commands,
    });

    // 7. Verify zero symlinks and swap into dist/ atomically
    assertNoSymlinks(stagingDir);
    swapDistAtomically(stagingDir);

    console.log(
      `Built @botmux-ai/plugin-open-lark into dist/ (${commands.length} CLI commands, imUserBridge v1 + MCP + Skill + prerequisites, atomic stamp updated).`,
    );
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

await main();
