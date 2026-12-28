/**
 * The replacement `localStorage` must behave like the real thing. These tests
 * run the same operations against the browser's own `sessionStorage` (an
 * untouched Storage object) and against filekept's, and compare the results.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, findChrome, type Page } from '../support/chrome.ts';
import { fileUrl, tempDir, writePage } from '../support/fixtures.ts';

const skip = findChrome() === null && !process.env.FILEKEPT_REQUIRE_BROWSER ? 'Chrome not found (set CHROME_PATH)' : false;
const temp = tempDir();
let browser: Browser;
let page: Page;

before(async () => {
  if (skip) return;
  browser = await Browser.launch();
  page = await browser.open(fileUrl(writePage(temp.dir, 'storage.html')));
});
after(async () => {
  if (!skip) await browser.close();
  temp.cleanup();
});

// Runs `body(storage)` against both objects and returns both results.
async function both<T>(body: string): Promise<{ real: T; ours: T }> {
  return page.evaluate(`(() => {
    const reset = (s) => { Storage.prototype.clear.call(s); for (const k of Reflect.ownKeys(s)) delete s[k]; };
    const run = (s) => { reset(s); try { return (${body})(s); } catch (e) { return 'THROWS ' + e.constructor.name; } finally { reset(s); } };
    return { real: run(sessionStorage), ours: run(localStorage) };
  })()`);
}

async function same(name: string, body: string): Promise<void> {
  const { real, ours } = await both<unknown>(body);
  assert.deepEqual(ours, real, name);
}

test('localStorage is replaced by a Storage object', { skip }, async () => {
  assert.equal(await page.evaluate('typeof filekept.link'), 'function');
  // Proof that the object under test is filekept's and not the browser's: writes show up as pending changes.
  assert.equal(await page.evaluate(`(() => { localStorage.setItem('probe', '1'); const dirty = filekept.dirty; localStorage.removeItem('probe'); return dirty; })()`), true);
  assert.equal(await page.evaluate(`Object.getOwnPropertyDescriptor(window, 'localStorage').get.toString().includes('[native code]')`), false);
  assert.equal(await page.evaluate('localStorage instanceof Storage'), true);
  assert.equal(await page.evaluate('Object.prototype.toString.call(localStorage)'), '[object Storage]');
  assert.equal(await page.evaluate('localStorage === window.localStorage && localStorage !== sessionStorage'), true);
});

const CASES: [string, string][] = [
  ['set and get', `(s) => { s.setItem('a', '1'); return [s.getItem('a'), s.getItem('missing'), s.length]; }`],
  ['values become strings', `(s) => { s.setItem('n', 42); s.setItem('o', {}); s.setItem('u', undefined); s.setItem('z', null); return [s.getItem('n'), s.getItem('o'), s.getItem('u'), s.getItem('z')]; }`],
  ['keys become strings', `(s) => { s.setItem(1, 'x'); s.setItem(null, 'y'); s.setItem(undefined, 'w'); return [s.getItem('1'), s.getItem('null'), s.getItem('undefined'), s.length]; }`],
  ['overwrite keeps one entry', `(s) => { s.setItem('a', '1'); s.setItem('a', '2'); return [s.getItem('a'), s.length]; }`],
  ['removeItem', `(s) => { s.setItem('a', '1'); s.removeItem('a'); s.removeItem('never'); return [s.getItem('a'), s.length]; }`],
  ['clear', `(s) => { s.setItem('a', '1'); s.setItem('b', '2'); s.clear(); return [s.length, s.getItem('a'), s.key(0)]; }`],
  ['key() covers every key once', `(s) => { s.setItem('a', '1'); s.setItem('b', '2'); s.setItem('c', '3'); return [[s.key(0), s.key(1), s.key(2)].sort(), s.key(3), s.key(-1), s.key(99)]; }`],
  ['key() converts its argument', `(s) => { s.setItem('a', '1'); return [s.key('0'), s.key(0.9), s.key(NaN), s.key(4294967296), s.key(undefined)]; }`],
  ['property read and write', `(s) => { s.a = '1'; s['b c'] = 2; return [s.a, s['b c'], s.getItem('a'), s.missing, s.length]; }`],
  ['delete operator', `(s) => { s.a = '1'; const r1 = delete s.a; const r2 = delete s.never; return [r1, r2, s.getItem('a'), s.length]; }`],
  ['in operator', `(s) => { s.a = '1'; return ['a' in s, 'b' in s, 'getItem' in s, 'length' in s]; }`],
  ['Object.keys and entries', `(s) => { s.b = '2'; s.a = '1'; return [Object.keys(s).sort(), Object.entries(s).sort(), JSON.stringify(Object.fromEntries(Object.entries(s).sort()))]; }`],
  ['for...in', `(s) => { s.a = '1'; s.b = '2'; const seen = []; for (const k in s) if (!(k in Storage.prototype)) seen.push(k); return seen.sort(); }`],
  ['hasOwnProperty and descriptors', `(s) => { s.a = '1'; const d = Object.getOwnPropertyDescriptor(s, 'a'); return [Object.prototype.hasOwnProperty.call(s, 'a'), Object.prototype.hasOwnProperty.call(s, 'b'), d && [d.value, d.writable, d.enumerable, d.configurable], Object.getOwnPropertyDescriptor(s, 'b')]; }`],
  ['a key named like a method is stored but does not hide the method', `(s) => { s.setItem('getItem', 'x'); s.setItem('length', 'y'); return [typeof s.getItem, s.getItem('getItem'), s.getItem('length'), typeof s.length, s.length, Object.getOwnPropertyNames(s).sort(), Object.entries(s)]; }`],
  ['assigning to a method name shadows the method and stores nothing', `(s) => { s.clear2 = 'a'; s.key = 'k'; const r = [typeof s.key, s.getItem('key'), s.getItem('clear2'), s.length]; delete s.key; return [...r, typeof s.key]; }`],
  ['the prototype methods work when called directly', `(s) => { const P = Storage.prototype; P.setItem.call(s, 'a', '1'); return [P.getItem.call(s, 'a'), P.key.call(s, 0), Object.getOwnPropertyDescriptor(P, 'length').get.call(s), (P.removeItem.call(s, 'a'), s.length), P.getItem.name, P.getItem.length, P.setItem.length, P.clear.length, 'prototype' in P.getItem]; }`],
  ['code that wraps a prototype method sees the calls', `(s) => { const P = Storage.prototype, original = P.setItem, seen = []; P.setItem = function (k, v) { seen.push(k); return original.apply(this, arguments); }; try { s.setItem('a', '1'); return [seen, s.getItem('a')]; } finally { P.setItem = original; } }`],
  ['the prototype methods reject other objects', `(s) => { const out = []; for (const f of [() => Storage.prototype.getItem.call({}, 'a'), () => Storage.prototype.getItem.call(undefined, 'a'), () => Storage.prototype.length]) { try { f(); out.push('ok'); } catch (e) { out.push(e.constructor.name); } } return out; }`],
  ['Object.preventExtensions, freeze and seal are refused', `(s) => { const out = []; for (const f of [() => Object.preventExtensions(s), () => Object.freeze(s), () => Object.seal(s)]) { try { f(); out.push('ok'); } catch (e) { out.push(e.constructor.name); } } return [out, Object.isExtensible(s)]; }`],
  ['numeric property names', `(s) => { s[0] = 'zero'; s[1.5] = 'x'; return [s.getItem('0'), s[0], Object.keys(s).sort(), delete s[0], s.length]; }`],
  ['keys with odd names', `(s) => { const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '', ' ', '\\u0000', 'emoji \\ud83d\\ude00', 'x'.repeat(2000)]; for (const n of names) s.setItem(n, 'v:' + n.length); return [names.map((n) => s.getItem(n)), s.length]; }`],
  ['values with odd content', `(s) => { const values = ['', ' ', '\\u0000', '</scr' + 'ipt><!-- x', '\\u2028\\u2029', '\\ud800', 'a'.repeat(100000), JSON.stringify({ a: [1, 2, { b: '<' }] })]; values.forEach((v, i) => s.setItem('k' + i, v)); return values.map((v, i) => s.getItem('k' + i) === v); }`],
  ['missing arguments throw TypeError', `(s) => { const out = []; for (const f of [() => s.getItem(), () => s.setItem('a'), () => s.removeItem(), () => s.key()]) { try { f(); out.push('ok'); } catch (e) { out.push(e.constructor.name); } } return out; }`],
  ['symbols as keys are rejected', `(s) => { try { s.setItem(Symbol('x'), 'v'); return 'ok'; } catch (e) { return e.constructor.name; } }`],
  ['symbol properties are ordinary', `(s) => { const y = Symbol('y'); s[y] = 1; const r = [s[y], s.length, y in s]; delete s[y]; return r; }`],
  ['Object.defineProperty with a value stores it', `(s) => { Object.defineProperty(s, 'a', { value: 5 }); return [s.getItem('a'), s.length]; }`],
  ['JSON.stringify of the storage', `(s) => { s.a = '1'; s.b = '2'; return JSON.parse(JSON.stringify(s)); }`],
  ['spread and assign', `(s) => { s.a = '1'; Object.assign(s, { b: 2, c: 'three' }); return [{ ...s }, s.length]; }`],
  ['methods work when detached', `(s) => { const { setItem, getItem } = s; try { setItem.call(s, 'a', '1'); return getItem.call(s, 'a'); } catch (e) { return e.constructor.name; } }`],
];

for (const [name, body] of CASES) {
  test(`matches the browser: ${name}`, { skip }, () => same(name, body));
}

test('matches the browser over a long random sequence', { skip }, async () => {
  const body = `(s) => {
    let seed = 12345; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const keys = ['a', 'b', 'c', 'length', 'key', '__proto__', '', '0', '1', 'long' + 'x'.repeat(50)];
    const log = [];
    for (let i = 0; i < 3000; i++) {
      const k = keys[rnd(keys.length)]; const op = rnd(9);
      if (op === 0) s.setItem(k, 'v' + i);
      else if (op === 1) s[k] = i;
      else if (op === 2) s.removeItem(k);
      else if (op === 3) delete s[k];
      else if (op === 4) log.push(s.getItem(k));
      else if (op === 5) log.push(s.length);
      else if (op === 6) log.push(Object.getOwnPropertyNames(s).sort().join('|') + '/' + Object.entries(s).length);
      else if (op === 7) log.push(k in s);
      else if (rnd(40) === 0) s.clear();
    }
    const keysByIndex = []; for (let i = 0; i < s.length; i++) keysByIndex.push(s.key(i));
    return [log, keysByIndex.sort()];
  }`;
  const { real, ours } = await both<unknown>(body);
  assert.deepEqual(ours, real);
});

// Names that also exist on Storage.prototype or Object.prototype are where browsers are least regular.
// The replacement follows Chrome everywhere except one documented point (see docs/compatibility.md).
test('matches the browser on keys named like Storage or Object members', { skip }, async () => {
  const result = await page.evaluate<{ real: Record<string, unknown>; ours: Record<string, unknown> }>(`(() => {
    const names = ['getItem', 'setItem', 'length', 'key', 'clear', 'constructor', 'toString', 'hasOwnProperty', '__proto__', 'plain'];
    const P = Storage.prototype, get = (s, n) => P.getItem.call(s, n), size = (s) => Object.getOwnPropertyDescriptor(P, 'length').get.call(s);
    const show = (v) => (typeof v === 'function' ? 'function' : v !== null && typeof v === 'object' ? 'object' : v);
    const attempt = (f) => { try { return show(f()); } catch (e) { return 'THROWS ' + e.constructor.name; } };
    const descriptor = (s, n) => { const d = Object.getOwnPropertyDescriptor(s, n); return d ? [show(d.value), d.writable, d.enumerable, d.configurable] : null; };
    const reset = (s) => { P.clear.call(s); for (const k of Reflect.ownKeys(s)) delete s[k]; };
    const run = (s) => {
      const r = {}; reset(s);
      for (const n of names) P.setItem.call(s, n, 'stored ' + n);
      r['Object.keys'] = Object.keys(s).sort();
      r['Object.getOwnPropertyNames'] = Object.getOwnPropertyNames(s).sort();
      r['for...in'] = (() => { const a = []; for (const k in s) if (names.includes(k)) a.push(k); return a.sort(); })();
      r['Object.entries'] = Object.entries(s).map(([k, v]) => [k, show(v)]).sort();
      for (const n of names) r['read ' + n] = [show(s[n]), n in s];
      for (const n of names) r['own ' + n] = [Object.prototype.hasOwnProperty.call(s, n), descriptor(s, n)];
      for (const n of names) r['delete ' + n] = [attempt(() => delete s[n]), get(s, n), show(s[n])];
      reset(s);
      for (const n of names) r['assign ' + n] = [attempt(() => { s[n] = 'assigned'; return 'ok'; }), show(s[n]), get(s, n), descriptor(s, n), size(s)];
      r['keys after assigning'] = Object.keys(s).sort();
      r['clear() leaves assigned members'] = (() => { P.clear.call(s); return [Object.keys(s).sort(), size(s), show(s.key)]; })();
      for (const n of names) r['delete assigned ' + n] = [attempt(() => delete s[n]), show(s[n])];
      for (const n of ['length', 'key', 'plain2']) r['strict assign ' + n] = [attempt(() => { 'use strict'; s[n] = 'strict'; return 'ok'; }), get(s, n)];
      reset(s);
      r['defineProperty'] = [attempt(() => { Object.defineProperty(s, 'accessor', { get() { return 1; } }); return 'ok'; }), attempt(() => { Object.defineProperty(s, 'key', { value: 'defined', configurable: true }); return 'ok'; }), get(s, 'key'), show(s.key)];
      reset(s);
      return r;
    };
    return { real: run(sessionStorage), ours: run(localStorage) };
  })()`);
  for (const [row, real] of Object.entries(result.real)) {
    if (row === 'Object.keys') continue; // Checked below.
    assert.deepEqual(result.ours[row], real, row);
  }
  // The one documented difference. For a stored key hidden by a prototype member, Chrome reports no
  // own property and leaves it out of Object.entries(), yet lists it in Object.keys().
  // A Proxy cannot answer both ways, so the replacement stays consistent with the first group.
  assert.deepEqual(result.real['Object.keys'], ['__proto__', 'clear', 'constructor', 'getItem', 'hasOwnProperty', 'key', 'plain', 'setItem', 'toString']);
  assert.deepEqual(result.ours['Object.keys'], ['plain']);
});

test('sessionStorage keeps working and stays separate', { skip }, async () => {
  assert.deepEqual(
    await page.evaluate(`(() => { sessionStorage.clear(); localStorage.clear(); sessionStorage.setItem('s', '1'); localStorage.setItem('l', '2'); const r = [sessionStorage.getItem('s'), sessionStorage.length, sessionStorage.getItem('l'), localStorage.getItem('s'), localStorage.length, sessionStorage.key(0)]; sessionStorage.clear(); localStorage.clear(); return r; })()`),
    ['1', 1, null, null, 1, 's'],
  );
});

test('the page reported no script errors', { skip }, () => {
  assert.deepEqual(page.errors, []);
});
