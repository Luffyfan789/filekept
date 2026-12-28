import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readSource } from '../../src/core/block.ts';
import { info, inject, readData as readRecord, runtimeSource, strip, writeData, VERSION } from '../../src/index.ts';
import { runtimeVersion } from '../../src/node/inject.ts';

// readData returns an object without a prototype (so a key named __proto__ is safe); copy it to compare.
const readData = (html: string): Record<string, string> => ({ ...readRecord(html) });
const RUNTIME = 'console.log("runtime")';
const add = (html: string, options: Parameters<typeof inject>[1] = {}) => inject(html, { runtime: RUNTIME, ...options });
const FULL = '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>App</title>\n<script>app()</script>\n</head>\n<body></body>\n</html>\n';

test('the version in the source matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test('adding puts the block and the runtime before every other script, after the charset', () => {
  const { html, action, warnings } = add(FULL);
  assert.equal(action, 'added');
  assert.deepEqual(warnings, []);
  const charset = html.indexOf('<meta charset');
  const block = html.indexOf('id="filekept"');
  const runtime = html.indexOf('data-filekept=');
  const app = html.indexOf('<script>app()');
  assert.ok(charset < block && block < runtime && runtime < app);
  assert.equal(runtimeVersion(html), VERSION);
  assert.deepEqual(readData(html), {});
  // Everything that was there is still there, in order.
  assert.equal(html.replace(/<script type="application\/json" id="filekept">[\s\S]*?<\/script>\n<script data-filekept[\s\S]*?<\/script>\n/, ''), FULL);
});

test('adding works on documents with no head, no html element, or nothing at all', () => {
  for (const source of ['<h1>Hi</h1><script>app()</script>', '<!doctype html><title>t</title><body>x</body>', '<html><body>x</body></html>', '', '<!-- note --><!doctype html><html><head></head></html>']) {
    const { html } = add(source);
    assert.deepEqual(readData(html), {}, source);
    assert.equal(runtimeVersion(html), VERSION, source);
    const first = /<script\b/.exec(html);
    assert.equal(html.slice(first?.index).startsWith('<script type="application/json" id="filekept">'), true, source);
    // Removing gives the original back, up to a line break where the insertion was made mid-line.
    assert.equal(strip(html, { purge: true }).html.replace(/\n/g, ''), source.replace(/\n/g, ''), 'removing restores: ' + source);
  }
});

test('a doctype stays first', () => {
  const { html } = add('<!DOCTYPE html>\n<p>hello</p>');
  assert.ok(html.startsWith('<!DOCTYPE html>\n<script'));
});

test('a script inside a comment is not taken for the first script', () => {
  const { html } = add('<!doctype html><html><head><!-- <script>old()</script> --><meta charset="utf-8"><script>app()</script></head></html>');
  assert.ok(html.indexOf('<meta charset') < html.indexOf('id="filekept"'));
});

test('a charset declared after the first script is reported', () => {
  const { warnings } = add('<!doctype html><html><head><script>early()</script><meta charset="utf-8"></head></html>');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] as string, /charset/);
});

test('adding twice changes nothing, and options are remembered', () => {
  const first = add(FULL, { local: ['draft*'], portable: ['token'], ui: 'none', position: 'top-left', adopt: true });
  for (const attribute of ['data-local="draft*"', 'data-portable="token"', 'data-ui="none"', 'data-position="top-left"', 'data-adopt=']) assert.ok(first.html.includes(attribute), attribute);
  const second = add(first.html);
  assert.equal(second.action, 'unchanged');
  assert.equal(second.html, first.html);
});

test('a newer runtime replaces the old one and keeps data and options', () => {
  const old = inject(FULL, { runtime: 'console.log("old")', local: ['cache'] }).html.replace(`data-filekept="${VERSION}"`, 'data-filekept="0.0.1"');
  const withData = writeData(old, { todos: '[1]' });
  const updated = add(withData);
  assert.equal(updated.action, 'updated');
  assert.equal(runtimeVersion(updated.html), VERSION);
  assert.ok(updated.html.includes(RUNTIME) && !updated.html.includes('console.log("old")'));
  assert.ok(updated.html.includes('data-local="cache"'));
  assert.deepEqual(readData(updated.html), { todos: '[1]' });
});

test('a runtime that could break out of its script element is refused', () => {
  assert.throws(() => inject(FULL, { runtime: 'x="</script>"' }), /script/i);
  assert.throws(() => inject(FULL, { runtime: 'x="<!--"' }));
});

test('line endings of the host file are respected', () => {
  const { html } = add(FULL.replace(/\n/g, '\r\n'));
  assert.equal(/[^\r]\n/.test(html), false);
});

test('removing keeps stored data unless asked to purge', () => {
  const withData = writeData(add(FULL).html, { a: '1', b: '2' });
  const kept = strip(withData);
  assert.deepEqual([kept.removedRuntime, kept.removedBlock, kept.keptKeys], [true, false, 2]);
  assert.deepEqual(readData(kept.html), { a: '1', b: '2' });
  assert.equal(runtimeVersion(kept.html), null);
  const purged = strip(withData, { purge: true });
  assert.equal(purged.html, FULL);
  assert.equal(strip(add(FULL).html).html, FULL, 'an empty block goes away with the runtime');
  assert.deepEqual(strip(FULL), { html: FULL, removedRuntime: false, removedBlock: false, keptKeys: 0 });
});

test('remove then add keeps the data, with the runtime back after the block', () => {
  const withData = writeData(add(FULL).html, { a: '1' });
  const again = add(strip(withData).html);
  assert.equal(again.action, 'added');
  assert.deepEqual(readData(again.html), { a: '1' });
  assert.ok(again.html.indexOf('id="filekept"') < again.html.indexOf('data-filekept='));
  assert.equal(again.html, withData);
});

test('writeData changes values, deletes with null, and bumps the revision once', () => {
  const base = add(FULL).html;
  const one = writeData(base, { a: '1', b: '2' });
  assert.equal(readSource(one).block.rev, 1);
  const two = writeData(one, { a: null, c: '</script>' });
  assert.deepEqual(readData(two), { b: '2', c: '</script>' });
  assert.equal(readSource(two).block.rev, 2);
  assert.equal(writeData(two, { b: '2', missing: null }), two, 'no change, same text');
});

test('readData returns an object without a prototype, so any key name is safe', () => {
  const html = writeData(add(FULL).html, { ['__proto__']: 'p', constructor: 'c' });
  const data = readRecord(html);
  assert.equal(Object.getPrototypeOf(data), null);
  assert.deepEqual(Object.keys(data).sort(), ['__proto__', 'constructor']);
  assert.equal(data['__proto__'], 'p');
});

test('info describes a file', () => {
  assert.deepEqual(info(FULL), { hasBlock: false, runtime: null, id: null, rev: 0, keys: [], conflicts: [] });
  const details = info(writeData(add(FULL).html, { note: 'h\u00e9llo' }));
  assert.equal(details.hasBlock, true);
  assert.equal(details.runtime, VERSION);
  assert.equal(details.rev, 1);
  assert.deepEqual(details.keys, [{ key: 'note', bytes: 6 }]);
});

test('the built runtime is safe to inline', () => {
  const runtime = runtimeSource();
  assert.equal(/<\/script/i.test(runtime), false);
  assert.equal(runtime.includes('<!--'), false);
  assert.equal(/[\r\n]/.test(runtime.trim()), false);
  assert.equal(/[^\x00-\x7f]/.test(runtime), false);
  assert.ok(runtime.includes(VERSION));
  // The runtime must not be mistaken for the data block by the block finder.
  assert.deepEqual(readData(inject(FULL).html), {});
});
