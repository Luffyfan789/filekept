// Regenerates examples/*.html: each plain app with filekept added, exactly as "filekept add" does it.
// Run after "npm run build". With --check, reports stale files instead of writing them.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { inject } from '../dist/index.js';

const check = process.argv.includes('--check');
const plain = new URL('../examples/plain/', import.meta.url);
let stale = 0;
for (const name of readdirSync(plain).filter((file) => file.endsWith('.html')).sort()) {
  const { html } = inject(readFileSync(new URL(name, plain), 'utf8'));
  const target = new URL('../examples/' + name, import.meta.url);
  let current = null;
  try {
    current = readFileSync(target, 'utf8');
  } catch {
    // Not generated yet.
  }
  if (current === html) continue;
  stale++;
  if (check) console.error(`examples/${name} is out of date. Run: npm run examples`);
  else {
    writeFileSync(target, html);
    console.log(`examples/${name} written`);
  }
}
if (check && stale > 0) process.exit(1);
