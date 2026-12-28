// Builds dist/: the inline runtime, the Node API, the CLI and type declarations.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const root = new URL('../', import.meta.url);
const path = (relative) => new URL(relative, root).pathname;
const version = JSON.parse(readFileSync(path('package.json'), 'utf8')).version;

rmSync(path('dist'), { recursive: true, force: true });
mkdirSync(path('dist'), { recursive: true });

// 1. The runtime: one self-contained script, safe to inline in HTML.
await build({
  entryPoints: [path('src/runtime/main.ts')],
  outfile: path('dist/filekept.min.js'),
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome86', 'firefox115', 'safari15'],
  // Without template literals the minifier writes "\n" instead of a raw line break,
  // which keeps the runtime on one line.
  supported: { 'template-literal': false },
  legalComments: 'none',
});
// The banner goes on the same line as the code: the runtime stays a single line.
const runtime = `/*! filekept ${version} | MIT */` + readFileSync(path('dist/filekept.min.js'), 'utf8').trim();
if (/<\/script/i.test(runtime) || runtime.includes('<!--')) {
  throw new Error('The runtime contains a sequence that would break an inline <script>.');
}
if (/<script\b[^>]*\sid\s*=\s*["']?filekept/i.test(runtime)) {
  throw new Error('The runtime contains text that looks like its own data block.');
}
if (/[\r\n]/.test(runtime)) {
  throw new Error('The runtime must be a single line so it never mixes line endings into a host file.');
}
if (/[^\x00-\x7f]/.test(runtime)) {
  throw new Error('The runtime must be ASCII so it survives any document encoding.');
}
writeFileSync(path('dist/filekept.min.js'), runtime + '\n');

// 2. Node API and CLI.
const node = { bundle: true, platform: 'node', format: 'esm', target: 'node20', legalComments: 'none' };
await build({ ...node, entryPoints: [path('src/index.ts')], outfile: path('dist/index.js') });
await build({ ...node, entryPoints: [path('src/cli.ts')], outfile: path('dist/cli.js'), banner: { js: '#!/usr/bin/env node' } });

// 3. Type declarations for the Node API.
execFileSync(process.execPath, [path('node_modules/typescript/bin/tsc'), '-p', path('tsconfig.build.json')], { stdio: 'inherit' });
// The sources import each other with ".ts" specifiers. Declarations must point at ".js",
// which is what a consumer's TypeScript resolves to the neighbouring ".d.ts".
for (const entry of readdirSync(path('dist'), { recursive: true })) {
  if (!String(entry).endsWith('.d.ts')) continue;
  const file = path('dist/' + entry);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/(from\s+['"]\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1.js$2'));
}

const bytes = Buffer.byteLength(runtime);
console.log(`runtime: ${bytes} bytes, ${gzipSync(runtime, { level: 9 }).length} bytes gzipped`);
