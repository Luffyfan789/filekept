/**
 * Behaviour of pages opened straight from disk (file://), and the status
 * control. Writing into the file itself needs the native picker, which
 * automation cannot drive; that path is covered in saving.test.ts with a
 * stand-in file handle and listed as a manual check in CONTRIBUTING.md.
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { readSource } from '../../src/core/block.ts';
import { writeData } from '../../src/index.ts';
import { Browser, findChrome, type Page } from '../support/chrome.ts';
import { BLANK_PAGE, fileUrl, tempDir, writePage } from '../support/fixtures.ts';

const skip = findChrome() === null && !process.env.FILEKEPT_REQUIRE_BROWSER ? 'Chrome not found (set CHROME_PATH)' : false;
const temp = tempDir();
let browser: Browser;

before(async () => {
  if (!skip) browser = await Browser.launch();
});
after(async () => {
  if (!skip) await browser.close();
  temp.cleanup();
});

/** Read text out of the status control's shadow root. */
const ui = (expression: string): string => `(() => { const root = document.querySelector('filekept-status')?.shadowRoot; if (!root) return null; return ${expression}; })()`;
const label = ui(`root.querySelector('.label').textContent`);
const panelText = ui(`root.querySelector('.panel').hidden ? null : root.querySelector('.panel').textContent`);
const buttons = ui(`[...root.querySelectorAll('.panel button')].map((b) => b.textContent)`);

async function waitForDownload(file: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error('No download at ' + file);
}

test('data stored in the file is there wherever the file is opened from', { skip }, async () => {
  const source = writeData(readFileSync(writePage(temp.dir, 'original.html'), 'utf8'), { todos: '["travels with the file"]' });
  writeFileSync(join(temp.dir, 'renamed copy.html'), source);
  const page = await browser.open(fileUrl(join(temp.dir, 'renamed copy.html')));
  assert.equal(await page.evaluate(`localStorage.getItem('todos')`), '["travels with the file"]');
  assert.deepEqual(await page.evaluate('[filekept.dirty, filekept.rev, filekept.fileName]'), [false, 1, 'renamed copy.html']);
  assert.deepEqual(page.errors, []);
});

test('two local files no longer share one storage', { skip }, async () => {
  // Chrome gives every file:// page the same localStorage. With filekept each file has its own.
  const a = await browser.open(fileUrl(writePage(temp.dir, 'app-a.html')));
  await a.evaluate(`localStorage.setItem('todos', 'from A'); true`);
  const b = await browser.open(fileUrl(writePage(temp.dir, 'app-b.html')));
  assert.equal(await b.evaluate(`localStorage.getItem('todos')`), null);
  assert.equal(await b.evaluate(`localStorage.length`), 0);
  await b.evaluate(`localStorage.setItem('todos', 'from B'); localStorage.clear(); true`);
  assert.equal(await a.evaluate(`localStorage.getItem('todos')`), 'from A', 'clear() in one file leaves the other alone');
});

test('before the file is linked, changes survive a reload as drafts', { skip }, async () => {
  const page = await browser.open(fileUrl(writePage(temp.dir, 'drafts.html')));
  assert.equal(await page.evaluate('filekept.state'), 'unlinked');
  await page.evaluate(`localStorage.setItem('note', 'unsaved'); localStorage.setItem('gone', 'x'); localStorage.removeItem('gone'); true`);
  await page.reload();
  assert.deepEqual(await page.evaluate(`[localStorage.getItem('note'), localStorage.getItem('gone'), localStorage.length, filekept.dirty]`), ['unsaved', null, 1, true]);
  // The file on disk was not touched.
  assert.deepEqual({ ...readSource(readFileSync(join(temp.dir, 'drafts.html'), 'utf8')).block.data }, {});
});

test('a draft too large for the browser fails loudly, as localStorage does, and stores nothing', { skip }, async () => {
  const page = await browser.open(fileUrl(writePage(temp.dir, 'quota.html')));
  const result = await page.evaluate<unknown[]>(`(() => {
    localStorage.setItem('small', 'ok');
    let error = null;
    try { localStorage.setItem('huge', 'x'.repeat(12 * 1024 * 1024)); } catch (e) { error = [e instanceof DOMException, e.name]; }
    return [error, localStorage.getItem('huge'), localStorage.getItem('small'), localStorage.length];
  })()`);
  assert.deepEqual(result, [[true, 'QuotaExceededError'], null, 'ok', 1]);
  await page.reload();
  assert.deepEqual(await page.evaluate(`[localStorage.getItem('small'), localStorage.length]`), ['ok', 1]);
});

test('the status control says where the data is and offers the next step', { skip }, async () => {
  const page = await browser.open(fileUrl(writePage(temp.dir, 'status.html')));
  assert.equal(await page.evaluate(label), 'Not linked to file');
  assert.equal(await page.evaluate(panelText), null, 'the panel starts closed');
  await page.evaluate(`localStorage.setItem('a', '1'); true`);
  assert.equal(await page.evaluate(label), 'Save into this file');
  await page.evaluate(ui(`root.querySelector('.pill').click()`));
  assert.match((await page.evaluate<string>(panelText)) ?? '', /Changes are kept in this browser for now/);
  assert.deepEqual(await page.evaluate(buttons), ['Choose status.html', 'Download a copy']);
  await page.evaluate(ui(`root.querySelector('.pill').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }))`));
  assert.equal(await page.evaluate(panelText), null, 'Escape closes the panel');
  assert.equal(await page.evaluate(`document.querySelector('filekept-status').parentElement === document.documentElement`), true);
  assert.deepEqual(page.errors, []);
});

test('the status control survives a page that rewrites its body, and can be turned off', { skip }, async () => {
  const page = await browser.open(fileUrl(writePage(temp.dir, 'rewrite.html')));
  await page.evaluate(`document.body.innerHTML = '<p>replaced</p>'; localStorage.setItem('a', '1'); true`);
  assert.equal(await page.evaluate(label), 'Save into this file');
  const hidden = await browser.open(fileUrl(writePage(temp.dir, 'no-ui.html', BLANK_PAGE, { ui: 'none' })));
  assert.equal(await hidden.evaluate(`document.querySelector('filekept-status')`), null);
  assert.equal(await hidden.evaluate(`(localStorage.setItem('a', '1'), filekept.dirty)`), true, 'the API still works without the control');
});

test('the filekept event reports state changes', { skip }, async () => {
  const page = await browser.open(fileUrl(writePage(temp.dir, 'events.html')));
  const seen = await page.evaluate<{ dirty: boolean; state: string }[]>(`(() => { const seen = []; addEventListener('filekept', (e) => seen.push({ dirty: e.detail.dirty, state: e.detail.state })); localStorage.setItem('a', '1'); return seen; })()`);
  assert.deepEqual(seen, [{ dirty: true, state: 'unlinked' }]);
});

test('in a browser that cannot write files, the page offers an updated copy to download', { skip }, async () => {
  const path = writePage(temp.dir, 'fallback.html');
  const source = readFileSync(path, 'utf8');
  const page = await browser.open('about:blank');
  await page.preload('delete window.showOpenFilePicker;'); // What Firefox and Safari look like to the runtime.
  await page.goto(fileUrl(path));
  assert.equal(await page.evaluate('filekept.state'), 'browser-only');
  await page.evaluate(`localStorage.setItem('note', 'kept'); true`);
  assert.equal(await page.evaluate(label), 'In this browser only');
  await page.evaluate(ui(`root.querySelector('.pill').click()`));
  assert.deepEqual(await page.evaluate(buttons), ['Download updated file']);
  assert.match(await page.evaluate<string>(`filekept.link().then(() => 'linked', (e) => e.message)`), /cannot write into files/);

  // A file:// page cannot read its own source in Chrome, so the download asks for the file once.
  await browser.allowDownloads(join(temp.dir, 'downloads'));
  await page.chooseFiles([path]);
  await page.evaluate(ui(`root.querySelector('.panel button').click()`));
  const text = await waitForDownload(join(temp.dir, 'downloads', 'fallback.html'));
  const { block, location } = readSource(text);
  assert.deepEqual({ ...block.data }, { note: 'kept' });
  const original = readSource(source).location;
  assert.equal(text.slice(0, location.start), source.slice(0, original.start));
  assert.equal(text.slice(location.end), source.slice(original.end));
  assert.deepEqual(page.errors, []);
});

test('Ctrl+S saves, unless the page handles the shortcut itself', { skip }, async () => {
  const path = writePage(temp.dir, 'shortcut.html');
  const page = await browser.open('about:blank');
  await page.preload('delete window.showOpenFilePicker;');
  await page.goto(fileUrl(path));
  await browser.allowDownloads(join(temp.dir, 'shortcut-downloads'));
  await page.evaluate(`localStorage.setItem('a', '1'); true`);
  // Dispatched where real key presses land (the focused element), so it travels through the page first.
  const press = `document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true, bubbles: true }))`;
  // A page that takes the shortcut for itself keeps it: filekept does nothing.
  const counted = await page.evaluate<number[]>(`(() => {
    const real = filekept.download; let calls = 0; filekept.download = () => { calls++; return Promise.resolve(); };
    const own = (e) => { if (e.key === 's') e.preventDefault(); };
    document.addEventListener('keydown', own, true); ${press}; const whenHandled = calls;
    document.removeEventListener('keydown', own, true); ${press}; const whenFree = calls;
    filekept.download = real; return [whenHandled, whenFree];
  })()`);
  assert.deepEqual(counted, [0, 1]);
  await page.chooseFiles([path]);
  assert.equal(await page.evaluate(press), false, 'filekept takes the shortcut, so the browser dialog does not open');
  const text = await waitForDownload(join(temp.dir, 'shortcut-downloads', 'shortcut.html'));
  assert.equal(readSource(text).block.data.a, '1');
});

test('a page opened from disk finds its remembered file again after a reload', { skip }, async () => {
  // Linking stores the chosen file's handle in IndexedDB so later visits do not need the dialog.
  // The dialog cannot be automated, so a real handle for the file on disk is obtained by a
  // simulated drop and stored where the runtime keeps it. After a reload the runtime must find
  // it and, since the browser wants the permission confirmed, offer "Resume saving".
  const path = writePage(temp.dir, 'remember.html');
  const page = await browser.open(fileUrl(path));
  await page.evaluate(`(() => { window.dropped = null; addEventListener('dragover', (e) => e.preventDefault()); addEventListener('drop', async (e) => { e.preventDefault(); window.dropped = await e.dataTransfer.items[0].getAsFileSystemHandle(); }); })()`);
  for (const type of ['dragEnter', 'dragOver', 'drop']) await page.send('Input.dispatchDragEvent', { type, x: 40, y: 40, data: { items: [], files: [path], dragOperationsMask: 1 } });
  await page.waitFor('window.dropped !== null');
  assert.deepEqual(await page.evaluate(`[window.dropped instanceof FileSystemFileHandle, window.dropped.name]`), [true, 'remember.html']);
  const database = `new Promise((resolve, reject) => { const open = indexedDB.open('filekept', 1); open.onupgradeneeded = () => open.result.createObjectStore('handles'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); })`;
  await page.evaluate(`${database}.then((db) => new Promise((resolve, reject) => { const tx = db.transaction('handles', 'readwrite'); tx.objectStore('handles').put(window.dropped, location.pathname); tx.oncomplete = () => resolve(true); tx.onerror = () => reject(tx.error); }))`);
  await page.evaluate(`localStorage.setItem('pending', 'yes'); true`);
  await page.reload();
  await page.waitFor(`filekept.state === 'needs-permission'`);
  assert.equal(await page.evaluate(label), 'Resume saving');
  assert.deepEqual(await page.evaluate(`[localStorage.getItem('pending'), filekept.dirty]`), ['yes', true]);
  assert.deepEqual({ ...readSource(readFileSync(path, 'utf8')).block.data }, {}, 'nothing is written before the permission is confirmed');
  assert.deepEqual(page.errors, []);
});

test('a page without the data block is left completely alone', { skip }, async () => {
  const path = join(temp.dir, 'no-block.html');
  const withRuntime = readFileSync(writePage(temp.dir, 'tmp.html'), 'utf8').replace(/<script type="application\/json" id="filekept">[\s\S]*?<\/script>\n/, '');
  writeFileSync(path, withRuntime);
  const page = await browser.open(fileUrl(path));
  assert.equal(await page.evaluate(`Object.getOwnPropertyDescriptor(window, 'localStorage').get.toString().includes('[native code]')`), true);
  assert.equal(await page.evaluate(`Object.prototype.hasOwnProperty.call(window, 'filekept')`), false);
  assert.equal(await page.evaluate(`Storage.prototype.getItem.toString().includes('[native code]')`), true);
});
