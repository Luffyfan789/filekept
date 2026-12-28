/**
 * Linking a page to its file and saving into it.
 *
 * The native file picker and permission prompt cannot be driven by automation,
 * so these tests hand the page a file in the browser's origin private file
 * system: a real FileSystemFileHandle with a real createWritable(). That
 * storage is not available to file:// pages, so the pages are served from a
 * local HTTP server here. Behaviour specific to file:// is in local.test.ts.
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { readSource, writeSource } from '../../src/core/block.ts';
import { writeData } from '../../src/index.ts';
import { Browser, findChrome, type Page } from '../support/chrome.ts';
import { BLANK_PAGE, PAGE_HELPERS, serve, tempDir, writePage } from '../support/fixtures.ts';

const skip = findChrome() === null && !process.env.FILEKEPT_REQUIRE_BROWSER ? 'Chrome not found (set CHROME_PATH)' : false;
const temp = tempDir();
let browser: Browser;
let server: Awaited<ReturnType<typeof serve>>;
let counter = 0;

before(async () => {
  if (skip) return;
  browser = await Browser.launch();
  server = await serve(temp.dir);
});
after(async () => {
  if (!skip) {
    await browser.close();
    await server.close();
  }
  temp.cleanup();
});

interface Setup {
  page: Page;
  name: string;
  source: string;
}

/** A fresh page, plus a copy of its source in the private file system under the same name. */
async function setup(html = BLANK_PAGE, options: Parameters<typeof writePage>[3] = {}): Promise<Setup> {
  const name = `page-${++counter}.html`;
  const path = writePage(temp.dir, name, html, options);
  const source = readFileSync(path, 'utf8');
  const page = await openPage(name);
  await page.evaluate(`fkOpfs(${JSON.stringify(name)}, ${JSON.stringify(source)}).then(() => true)`);
  return { page, name, source };
}

async function openPage(name: string): Promise<Page> {
  const page = await browser.open('about:blank');
  await page.preload(PAGE_HELPERS);
  await page.goto(`${server.origin}/${name}`);
  return page;
}

const link = (name: string): string => `fkOpfs(${JSON.stringify(name)}).then((h) => filekept.link(h)).then(() => fkSettled())`;
const fileText = (page: Page, name: string): Promise<string> => page.evaluate<string>(`fkRead(${JSON.stringify(name)})`);

/** Everything in a source except the data block's content. */
function outside(source: string): [string, string] {
  const { location } = readSource(source);
  return [source.slice(0, location.start), source.slice(location.end)];
}

test('linking writes pending changes into the file and changes nothing else', { skip }, async () => {
  const { page, name, source } = await setup();
  await page.evaluate(`localStorage.setItem('todos', '[1,2,3]'); localStorage.setItem('note', 'caf\\u00e9 <b> </scr' + 'ipt> <!-- \\u2028'); true`);
  assert.equal(await page.evaluate('filekept.state'), 'unlinked');
  assert.equal(await page.evaluate('filekept.dirty'), true);
  assert.equal(await page.evaluate(link(name)), true);
  const saved = await fileText(page, name);
  const { block } = readSource(saved);
  assert.deepEqual({ ...block.data }, { note: 'café <b> </script> <!-- \u2028', todos: '[1,2,3]' });
  assert.equal(block.rev, 1);
  assert.match(block.id ?? '', /^[a-z0-9]{10,}$/);
  assert.deepEqual(outside(saved), outside(source));
  assert.deepEqual(await page.evaluate('[filekept.state, filekept.dirty, filekept.error, filekept.rev]'), ['linked', false, null, 1]);
  assert.deepEqual(page.errors, []);
});

test('after linking, every change is saved without further action', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(link(name));
  await page.evaluate(`localStorage.a = '1'; localStorage.b = '2'; fkSettled()`);
  await page.evaluate(`localStorage.removeItem('a'); localStorage.c = '3'; fkSettled()`);
  const { block } = readSource(await fileText(page, name));
  assert.deepEqual({ ...block.data }, { b: '2', c: '3' });
  assert.ok(block.rev >= 2);
});

test('once linked, values larger than the browser quota are saved in the file', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(link(name));
  const size = 12 * 1024 * 1024;
  assert.equal(await page.evaluate(`(() => { try { localStorage.setItem('big', 'x'.repeat(${size})); return 'stored'; } catch (e) { return e.name; } })()`), 'stored');
  assert.equal(await page.evaluate('fkSettled()'), true);
  assert.equal(await page.evaluate(`fkRead(${JSON.stringify(name)}).then((text) => text.length > ${size})`), true);
  assert.deepEqual(await page.evaluate(`[localStorage.getItem('big').length, filekept.dirty, filekept.error]`), [size, false, null]);
});

test('a write with nothing changed leaves the file alone', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(link(name));
  await page.evaluate(`localStorage.a = '1'; fkSettled()`);
  const before = await fileText(page, name);
  await page.evaluate(`localStorage.a = '1'; filekept.save().then(() => fkSettled())`);
  assert.equal(await fileText(page, name), before);
});

test('the saved file reopens with its data and the link is remembered', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(`localStorage.setItem('todos', '["write tests"]'); true`);
  await page.evaluate(link(name));
  // Put the saved file where the server reads it, as if it had been written on disk.
  writeFileSync(join(temp.dir, name), await fileText(page, name));
  await page.reload();
  assert.equal(await page.evaluate(`localStorage.getItem('todos')`), '["write tests"]');
  await page.waitFor(`filekept.state === 'linked'`);
  assert.equal(await page.evaluate('filekept.dirty'), false);
  await page.evaluate(`localStorage.more = 'yes'; fkSettled()`);
  assert.equal(readSource(await fileText(page, name)).block.data.more, 'yes');
});

test('a change made to the file by another program is merged in and announced', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(`localStorage.mine = 'a'; true`);
  await page.evaluate(link(name));
  const edited = writeData(await fileText(page, name), { theirs: 'b' });
  await page.evaluate(`fkEvents.length = 0; fkOpfs(${JSON.stringify(name)}, ${JSON.stringify(edited)}).then(() => { window.dispatchEvent(new Event('focus')); })`);
  await page.waitFor(`localStorage.getItem('theirs') === 'b'`);
  assert.deepEqual(await page.evaluate('fkEvents'), [{ key: 'theirs', oldValue: null, newValue: 'b' }]);
  await page.evaluate(`localStorage.third = 'c'; fkSettled()`);
  assert.deepEqual({ ...readSource(await fileText(page, name)).block.data }, { mine: 'a', theirs: 'b', third: 'c' });
});

test('a change another program makes while a save is under way is not overwritten', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(`localStorage.mine = 'a'; true`);
  await page.evaluate(link(name));
  const edited = writeData(await fileText(page, name), { theirs: 'b' });
  // The other program writes after the save has read the file and before it replaces it.
  assert.equal(await page.evaluate(`fkBeforeRecheck(${JSON.stringify(name)}, ${JSON.stringify(edited)}); localStorage.second = 'c'; fkSettled()`), true);
  assert.deepEqual({ ...readSource(await fileText(page, name)).block.data }, { mine: 'a', second: 'c', theirs: 'b' });
  assert.deepEqual(await page.evaluate('[localStorage.theirs, filekept.error]'), ['b', null]);
});

test('when both sides change the same key, the page wins and the other value is kept as a conflict', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(`localStorage.k = 'base'; localStorage.other = 'x'; true`);
  await page.evaluate(link(name));
  const edited = writeData(await fileText(page, name), { k: 'theirs', other: 'y' });
  await page.evaluate(`fkOpfs(${JSON.stringify(name)}, ${JSON.stringify(edited)}).then(() => { localStorage.k = 'mine'; return fkSettled(); })`);
  let { block } = readSource(await fileText(page, name));
  assert.deepEqual({ ...block.data }, { k: 'mine', other: 'y' });
  assert.equal(block.conflicts?.length, 1);
  assert.deepEqual([block.conflicts?.[0]?.key, block.conflicts?.[0]?.value], ['k', 'theirs']);
  assert.equal(await page.evaluate('filekept.conflicts.length'), 1);
  await page.evaluate(`filekept.resolve('k', 'theirs'); fkSettled()`);
  ({ block } = readSource(await fileText(page, name)));
  assert.equal(block.data.k, 'theirs');
  assert.equal(block.conflicts, undefined);
  assert.equal(await page.evaluate(`localStorage.k`), 'theirs');
});

test('a file with another name, another document or no data block is refused', { skip }, async () => {
  const { page, name, source } = await setup();
  await page.evaluate(`localStorage.a = '1'; true`);
  const attempt = (expression: string): Promise<string> => page.evaluate<string>(`${expression}.then((h) => filekept.link(h)).then(() => 'linked', (e) => e.message)`);
  assert.match(await attempt(`fkOpfs('other-name.html', ${JSON.stringify(source)})`), /Choose "page-\d+\.html"/);
  await page.evaluate(link(name));
  // Same name, but the file now carries another document's identifier.
  const foreign = (await fileText(page, name)).replace(/"id": "[a-z0-9]+"/, '"id": "someoneelse"');
  await page.evaluate(`filekept.unlink().then(() => fkOpfs(${JSON.stringify(name)}, ${JSON.stringify(foreign)}))`);
  assert.match(await attempt(`fkOpfs(${JSON.stringify(name)})`), /different document/);
  await page.evaluate(`fkOpfs(${JSON.stringify(name)}, '<!doctype html><title>plain</title>')`);
  assert.match(await attempt(`fkOpfs(${JSON.stringify(name)})`), /no filekept data block/);
  assert.equal(await fileText(page, name), '<!doctype html><title>plain</title>');
  assert.equal(await page.evaluate('filekept.state'), 'unlinked');
});

test('a page that was never saved does not take over a file that already belongs to a document', { skip }, async () => {
  const { page, name, source } = await setup();
  const owned = writeSource(source, readSource(source).location, { v: 1, id: 'anotherdocument', rev: 3, data: { theirs: 'kept' } });
  await page.evaluate(`localStorage.mine = 'draft'; fkOpfs(${JSON.stringify(name)}, ${JSON.stringify(owned)}).then(() => true)`);
  assert.match(await page.evaluate<string>(`fkOpfs(${JSON.stringify(name)}).then((h) => filekept.link(h)).then(() => 'linked', (e) => e.message)`), /different document/);
  assert.equal(await fileText(page, name), owned);
  assert.deepEqual(await page.evaluate('[filekept.state, localStorage.mine]'), ['unlinked', 'draft']);
});

test('a save the disk refuses is reported, keeps the link, and is tried again when the tab is looked at', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(link(name));
  await page.evaluate(`sessionStorage.setItem('fkRefuseWrites', '1'); localStorage.kept = 'yes'; true`);
  await page.waitFor('filekept.error !== null');
  assert.deepEqual(await page.evaluate('[filekept.state, filekept.dirty, filekept.saving]'), ['linked', true, false]);
  // The same on the next visit: the page finds its file, and the failed save does not undo the link.
  await page.reload();
  await page.waitFor(`filekept.state === 'linked' && filekept.error !== null`);
  assert.deepEqual(await page.evaluate('[localStorage.kept, filekept.dirty]'), ['yes', true]);
  assert.equal(readSource(await fileText(page, name)).block.data.kept, undefined);
  assert.equal(await page.evaluate(`sessionStorage.removeItem('fkRefuseWrites'); window.dispatchEvent(new Event('focus')); fkSettled()`), true);
  assert.equal(readSource(await fileText(page, name)).block.data.kept, 'yes');
  assert.equal(await page.evaluate('filekept.error'), null);
});

test('a page served from a website is not offered saving into a file', { skip }, async () => {
  // A browser of its own, told to treat a made-up host name as this machine and as a secure site.
  const origin = `http://hosted.test:${new URL(server.origin).port}`;
  const hosted = await Browser.launch(['--host-resolver-rules=MAP hosted.test 127.0.0.1', `--unsafely-treat-insecure-origin-as-secure=${origin}`]);
  try {
    const name = `page-${++counter}.html`;
    const source = readFileSync(writePage(temp.dir, name), 'utf8');
    const page = await hosted.open('about:blank');
    await page.preload(PAGE_HELPERS);
    await page.goto(`${origin}/${name}`);
    assert.equal(await page.evaluate('typeof showOpenFilePicker'), 'function', 'this browser could write files for the page');
    assert.equal(await page.evaluate('filekept.state'), 'browser-only');
    const panel = `(() => { const root = document.querySelector('filekept-status').shadowRoot; root.querySelector('.pill').click(); return root.querySelector('.panel').textContent; })()`;
    assert.match(await page.evaluate<string>(panel), /comes from a website.*Download updated file/);
    await page.evaluate(`localStorage.a = '1'; fkOpfs(${JSON.stringify(name)}, ${JSON.stringify(source)}).then(() => true)`);
    assert.match(await page.evaluate<string>(`fkOpfs(${JSON.stringify(name)}).then((h) => filekept.link(h)).then(() => 'linked', (e) => e.message)`), /opened from your disk/);
    assert.equal(await fileText(page, name), source);
    assert.deepEqual(await page.evaluate('[filekept.state, localStorage.a]'), ['browser-only', '1']);
    await page.reload();
    assert.equal(await page.evaluate('localStorage.a'), '1', 'drafts still survive a reload');
  } finally {
    await hosted.close();
  }
});

test('a damaged data block leaves the drafts kept for the file alone', { skip }, async () => {
  const name = `page-${++counter}.html`;
  const path = writePage(temp.dir, name);
  const good = readFileSync(path, 'utf8');
  const page = await openPage(name);
  await page.evaluate(`localStorage.draft = 'unsaved work'; true`);
  writeFileSync(path, good.replace('"data": {}', '"data": {oops}'));
  await page.reload();
  assert.equal(await page.evaluate('filekept.state'), 'error');
  await page.evaluate(`localStorage.typed = 'while broken'; localStorage.removeItem('draft'); localStorage.clear(); true`);
  writeFileSync(path, good); // Repaired.
  await page.reload();
  assert.deepEqual(await page.evaluate(`[filekept.state, localStorage.draft, localStorage.getItem('typed')]`), ['unlinked', 'unsaved work', null]);
});

test('a damaged data block puts the page in an error state and is never overwritten', { skip }, async () => {
  const broken = writePage(temp.dir, 'broken.html');
  const source = readFileSync(broken, 'utf8').replace('"data": {}', '"data": {oops}');
  writeFileSync(broken, source);
  const page = await openPage('broken.html');
  assert.equal(await page.evaluate('filekept.state'), 'error');
  assert.match(await page.evaluate<string>('filekept.error'), /not valid JSON/);
  await page.evaluate(`localStorage.a = '1'; fkOpfs('broken.html', ${JSON.stringify(source)})`);
  assert.equal(await page.evaluate(`localStorage.a`), '1'); // The page still works on drafts.
  assert.match(await page.evaluate<string>(`fkOpfs('broken.html').then((h) => filekept.link(h)).then(() => 'linked', (e) => e.message)`), /not valid JSON/);
  assert.equal(await fileText(page, 'broken.html'), source);
});

test('a file that is not UTF-8 is refused and left untouched', { skip }, async () => {
  const { page, name, source } = await setup();
  const bytes = [...Buffer.from(source, 'utf8'), 0xff, 0xfe];
  await page.evaluate(`localStorage.a = '1'; fkWriteBytes(${JSON.stringify(name)}, ${JSON.stringify(bytes)}).then(() => true)`);
  assert.match(await page.evaluate<string>(`fkOpfs(${JSON.stringify(name)}).then((h) => filekept.link(h)).then(() => 'linked', (e) => e.message)`), /not UTF-8/);
  assert.deepEqual(await page.evaluate(`fkBytes(${JSON.stringify(name)})`), bytes);
});

test('Windows line endings and a byte order mark survive a save byte for byte', { skip }, async () => {
  const name = `page-${++counter}.html`;
  const path = writePage(temp.dir, name, '\ufeff' + BLANK_PAGE.replace(/\n/g, '\r\n'));
  const original = readFileSync(path);
  const page = await openPage(name);
  await page.evaluate(`fkWriteBytes(${JSON.stringify(name)}, ${JSON.stringify([...original])}).then(() => { localStorage.a = '1'; })`);
  await page.evaluate(link(name));
  const saved = Buffer.from(await page.evaluate<number[]>(`fkBytes(${JSON.stringify(name)})`));
  assert.deepEqual([...saved.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = saved.toString('utf8');
  assert.equal(readSource(text).block.data.a, '1');
  assert.deepEqual(outside(text), outside(original.toString('utf8')));
  assert.equal(/[^\r]\n/.test(text), false, 'no bare line feed was introduced');
});

test('if the linked file disappears, changes stay safe in the browser', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(link(name));
  await page.evaluate(`navigator.storage.getDirectory().then((d) => d.removeEntry(${JSON.stringify(name)})).then(() => { localStorage.kept = 'yes'; })`);
  await page.waitFor(`filekept.state === 'unlinked'`);
  assert.match(await page.evaluate<string>('filekept.error'), /moved or deleted/);
  assert.equal(await page.evaluate('filekept.dirty'), true);
  await page.reload();
  assert.equal(await page.evaluate(`localStorage.kept`), 'yes');
});

test('two tabs of the same file share changes, and the linked one saves for both', { skip }, async () => {
  const { page: a, name } = await setup();
  const b = await openPage(name);
  await a.evaluate(`localStorage.fromA = '1'; true`);
  await b.waitFor(`localStorage.getItem('fromA') === '1'`);
  assert.deepEqual(await b.evaluate('fkEvents'), [{ key: 'fromA', oldValue: null, newValue: '1' }]);
  assert.deepEqual(await b.evaluate('fkAreas'), [true], 'event.storageArea is the localStorage the app sees');
  await a.evaluate(link(name));
  assert.equal(await b.evaluate(`localStorage.getItem('fromA')`), '1', 'the other tab keeps seeing the value after it was saved');
  await b.evaluate(`localStorage.fromB = '2'; true`);
  await a.waitFor(`localStorage.getItem('fromB') === '2'`);
  await a.evaluate('fkSettled()');
  await a.waitFor('!filekept.dirty');
  assert.deepEqual({ ...readSource(await fileText(a, name)).block.data }, { fromA: '1', fromB: '2' });
  await b.waitFor('!filekept.dirty');
  assert.equal(await b.evaluate(`localStorage.getItem('fromB')`), '2');
  assert.deepEqual([...a.errors, ...b.errors], []);
});

test('keys that look like credentials stay in the browser and never reach the file', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(`localStorage.setItem('openai_api_key', 'abc'); localStorage.setItem('settings', JSON.stringify({ k: 'sk-' + 'a'.repeat(40) })); localStorage.setItem('author', 'me'); true`);
  await page.evaluate(link(name));
  const saved = await fileText(page, name);
  assert.deepEqual({ ...readSource(saved).block.data }, { author: 'me' });
  assert.equal(saved.includes('sk-aaaa'), false);
  assert.deepEqual(await page.evaluate('filekept.localKeys'), ['openai_api_key', 'settings']);
  assert.deepEqual(await page.evaluate(`[localStorage.openai_api_key, localStorage.length, Object.keys(localStorage).sort()]`), ['abc', 3, ['author', 'openai_api_key', 'settings']]);
  await page.reload();
  assert.equal(await page.evaluate(`localStorage.getItem('openai_api_key')`), 'abc');
});

test('a key whose value becomes a credential is taken out of the file, and comes back when it no longer is', { skip }, async () => {
  const { page, name } = await setup();
  await page.evaluate(link(name));
  await page.evaluate(`localStorage.setItem('settings', '{"theme":"dark"}'); fkSettled()`);
  assert.equal(readSource(await fileText(page, name)).block.data.settings, '{"theme":"dark"}');
  await page.evaluate(`localStorage.setItem('settings', JSON.stringify({ theme: 'dark', key: 'sk-' + 'b'.repeat(40) })); fkSettled()`);
  const withSecret = await fileText(page, name);
  assert.equal(readSource(withSecret).block.data.settings, undefined);
  assert.equal(withSecret.includes('sk-bbbb'), false);
  assert.deepEqual(await page.evaluate(`[filekept.localKeys, JSON.parse(localStorage.settings).theme]`), [['settings'], 'dark']);
  await page.evaluate(`localStorage.setItem('settings', '{"theme":"light"}'); fkSettled()`);
  assert.equal(readSource(await fileText(page, name)).block.data.settings, '{"theme":"light"}');
  assert.deepEqual(await page.evaluate('filekept.localKeys'), []);
});

test('data-local and data-portable override the defaults', { skip }, async () => {
  const { page, name } = await setup(BLANK_PAGE, { local: ['draft*'], portable: ['token'] });
  await page.evaluate(`localStorage.draft_1 = 'x'; localStorage.token = 'public-demo'; localStorage.kept = 'y'; true`);
  await page.evaluate(link(name));
  assert.deepEqual({ ...readSource(await fileText(page, name)).block.data }, { kept: 'y', token: 'public-demo' });
  assert.deepEqual(await page.evaluate('filekept.localKeys'), ['draft_1']);
});

test('with --adopt, data the app already stored in the browser is brought in on first read', { skip }, async () => {
  writeFileSync(join(temp.dir, 'plain.html'), BLANK_PAGE);
  const plain = await browser.open(`${server.origin}/plain.html`);
  await plain.evaluate(`localStorage.setItem('legacy-todos', '[9]'); true`);
  const { page: strict } = await setup();
  assert.equal(await strict.evaluate(`localStorage.getItem('legacy-todos')`), null, 'not adopted by default');
  const { page, name } = await setup(BLANK_PAGE, { adopt: true });
  assert.equal(await page.evaluate(`localStorage.getItem('legacy-todos')`), '[9]');
  assert.equal(await page.evaluate('filekept.dirty'), true);
  await page.evaluate(link(name));
  assert.equal(readSource(await fileText(page, name)).block.data['legacy-todos'], '[9]');
  await plain.evaluate(`localStorage.removeItem('legacy-todos'); true`);
});

test('download gives a copy of the file with the current data inside', { skip }, async () => {
  const { page, name, source } = await setup();
  await browser.allowDownloads(join(temp.dir, 'downloads'));
  await page.evaluate(`localStorage.a = '1'; filekept.download().then(() => true)`);
  const target = join(temp.dir, 'downloads', name);
  let text = '';
  for (let i = 0; i < 100 && text === ''; i++) {
    try {
      text = readFileSync(target, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  assert.equal(readSource(text).block.data.a, '1');
  assert.deepEqual(outside(text), outside(source));
  assert.equal(await page.evaluate('filekept.dirty'), true, 'the open page still describes the file it came from');
});
