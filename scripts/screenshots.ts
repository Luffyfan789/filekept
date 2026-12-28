// Takes the README screenshots from the real example in headless Chrome.
// Linking uses a stand-in file handle, because the native file picker cannot be automated;
// what is on screen is the same status control a person sees after choosing the file.
// Run: node scripts/screenshots.ts   (after "npm run build && npm run examples")
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Browser } from '../test/support/chrome.ts';
import { PAGE_HELPERS, serve } from '../test/support/fixtures.ts';

const examples = fileURLToPath(new URL('../examples/', import.meta.url));
const assets = fileURLToPath(new URL('../assets/', import.meta.url));
const server = await serve(examples);
const browser = await Browser.launch();
try {
  const page = await browser.open('about:blank');
  await page.preload(PAGE_HELPERS);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1040, height: 620, deviceScaleFactor: 2, mobile: false });
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await page.goto(`${server.origin}/board.html`);
  const shot = async (name: string): Promise<void> => {
    const { data } = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    writeFileSync(assets + name, Buffer.from(data, 'base64'));
    console.log('assets/' + name);
  };
  const add = (column: string, text: string): Promise<unknown> =>
    page.evaluate(`(() => { const input = document.querySelector('input[data-column="${column}"]'); input.value = ${JSON.stringify(text)}; input.form.requestSubmit(); document.activeElement.blur(); })()`);
  await page.evaluate(`(() => { const t = document.getElementById('title'); t.textContent = 'Release 0.1'; t.dispatchEvent(new Event('input')); })()`);
  for (const [column, text] of [['todo', 'Write the changelog'], ['todo', 'Ask two people to try it'], ['doing', 'Browser support table'], ['doing', 'Record the demo'], ['done', 'Differential tests against Chrome'], ['done', 'Command line'], ['done', 'Merge rule']] as const) await add(column, text);
  const pill = `document.querySelector('filekept-status').shadowRoot.querySelector('.pill')`;
  await page.evaluate(`${pill}.click()`);
  await shot('before.png');
  await page.evaluate(`${pill}.click()`);
  const source = readFileSync(examples + 'board.html', 'utf8');
  await page.evaluate(`fkOpfs('board.html', ${JSON.stringify(source)}).then((handle) => filekept.link(handle)).then(() => fkSettled())`);
  await page.evaluate(`${pill}.click()`);
  await shot('after.png');
} finally {
  await browser.close();
  await server.close();
}
