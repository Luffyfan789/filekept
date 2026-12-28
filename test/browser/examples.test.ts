/**
 * The examples are ordinary localStorage apps with filekept added by the
 * tool. This drives one through its own interface, the way a person would.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSource } from '../../src/core/block.ts';
import { inject } from '../../src/index.ts';
import { Browser, findChrome } from '../support/chrome.ts';
import { PAGE_HELPERS, fileUrl, serve, tempDir } from '../support/fixtures.ts';

const skip = findChrome() === null && !process.env.FILEKEPT_REQUIRE_BROWSER ? 'Chrome not found (set CHROME_PATH)' : false;
const EXAMPLES = fileURLToPath(new URL('../../examples/', import.meta.url));
const temp = tempDir();
let browser: Browser;
let server: Awaited<ReturnType<typeof serve>>;

before(async () => {
  if (skip) return;
  browser = await Browser.launch();
  server = await serve(EXAMPLES);
});
after(async () => {
  if (!skip) {
    await browser.close();
    await server.close();
  }
  temp.cleanup();
});

test('every example is the plain app plus what "filekept add" inserts', () => {
  const names = readdirSync(join(EXAMPLES, 'plain')).filter((name) => name.endsWith('.html'));
  assert.ok(names.length >= 2);
  for (const name of names) {
    const plain = readFileSync(join(EXAMPLES, 'plain', name), 'utf8');
    assert.equal(/filekept/i.test(plain), false, `${name}: the plain app knows nothing about filekept`);
    assert.equal(readFileSync(join(EXAMPLES, name), 'utf8'), inject(plain).html, `${name} is out of date, run: npm run examples`);
  }
});

test('the board example keeps its cards in the file', { skip }, async () => {
  const source = readFileSync(join(EXAMPLES, 'board.html'), 'utf8');
  const page = await browser.open('about:blank');
  await page.preload(PAGE_HELPERS);
  await page.goto(`${server.origin}/board.html`);
  const addCard = (column: string, text: string): string =>
    `(() => { const input = document.querySelector('input[data-column="${column}"]'); input.value = ${JSON.stringify(text)}; input.form.requestSubmit(); })()`;
  await page.evaluate(addCard('todo', 'Write the README'));
  await page.evaluate(addCard('todo', 'Record a demo'));
  await page.evaluate(addCard('doing', 'Ship 0.1.0'));
  await page.evaluate(`document.querySelector('section li button[title="Move right"]').click()`);
  assert.equal(await page.evaluate(`document.querySelectorAll('li').length`), 3);
  assert.equal(await page.evaluate('filekept.dirty'), true);

  // Link the page to (a stand-in for) its file: everything typed so far is written into it.
  await page.evaluate(`fkOpfs('board.html', ${JSON.stringify(source)}).then((handle) => filekept.link(handle)).then(() => fkSettled())`);
  const saved = await page.evaluate<string>(`fkRead('board.html')`);
  const cards = JSON.parse(readSource(saved).block.data['board.cards'] ?? '[]') as { text: string; column: string }[];
  assert.deepEqual(cards.map((card) => [card.text, card.column]).sort(), [['Record a demo', 'todo'], ['Ship 0.1.0', 'doing'], ['Write the README', 'doing']]);

  // The saved file, moved somewhere else and opened from disk, shows the same board.
  const moved = join(temp.dir, 'my board.html');
  writeFileSync(moved, saved);
  const reopened = await browser.open(fileUrl(moved));
  assert.deepEqual(await reopened.evaluate(`[...document.querySelectorAll('section')].map((s) => s.querySelectorAll('li').length)`), [1, 2, 0]);
  assert.equal(await reopened.evaluate(`document.getElementById('count').textContent`), '3 cards');
  assert.deepEqual([...page.errors, ...reopened.errors], []);
});

test('the notes example works across two tabs', { skip }, async () => {
  const a = await browser.open(`${server.origin}/notes.html`);
  const b = await browser.open(`${server.origin}/notes.html`);
  await a.evaluate(`(() => { document.getElementById('new').click(); const t = document.getElementById('text'); t.value = 'Shopping\\nmilk'; t.dispatchEvent(new Event('input')); })()`);
  // The app's own "storage" listener redraws the other tab.
  await b.waitFor(`document.querySelectorAll('#list li').length === 1`);
  assert.equal(await b.evaluate(`document.querySelector('#list button').firstChild.textContent`), 'Shopping');
  assert.deepEqual([...a.errors, ...b.errors], []);
});
