/**
 * A smoke test in Firefox, which has no File System Access API: the page must
 * still work, keep drafts across reloads, and offer the download path.
 * Firefox has no DevTools protocol to drive, so the page reports its results
 * to a local server. Skipped when Firefox is not installed.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileUrl, tempDir, writePage } from '../support/fixtures.ts';

const firefox = [process.env.FIREFOX_PATH, '/Applications/Firefox.app/Contents/MacOS/firefox', '/usr/bin/firefox', 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'].find((path) => path && existsSync(path));
const skip = firefox === undefined ? 'Firefox not found (set FIREFOX_PATH)' : false;

interface Report {
  visit: number;
  state: string;
  isStorage: boolean;
  before: string | null;
  after: string | null;
  dirty: boolean;
  keys: string[];
  label: string | null;
  canDownload: boolean;
  readsOwnFile: boolean;
  error?: string;
}

test('Firefox: the app works, drafts survive a reload, and the download path is offered', { skip, timeout: 90_000 }, async () => {
  const temp = tempDir();
  const profile = mkdtempSync(join(tmpdir(), 'filekept-firefox-'));
  const reports: Report[] = [];
  let done: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => (done = resolve));
  const server = createServer((request, response) => {
    response.setHeader('access-control-allow-origin', '*');
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      response.end('ok');
      if (request.method !== 'POST') return;
      reports.push(JSON.parse(body) as Report);
      if (reports.length === 2) done();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');

  // The page counts its visits in sessionStorage, reports, and reloads itself once.
  const app = `<!doctype html><html><head><meta charset="utf-8"><title>Firefox smoke</title></head><body><script>
    addEventListener('load', async () => {
      const visit = Number(sessionStorage.getItem('visit') || 0) + 1; sessionStorage.setItem('visit', String(visit));
      const report = { visit };
      try {
        report.state = filekept.state; report.isStorage = localStorage instanceof Storage;
        report.before = localStorage.getItem('note');
        localStorage.setItem('note', 'visit ' + visit); localStorage.other = 'x'; delete localStorage.other;
        report.after = localStorage.note; report.dirty = filekept.dirty; report.keys = Object.keys(localStorage);
        const root = document.querySelector('filekept-status').shadowRoot;
        report.label = root.querySelector('.label').textContent;
        root.querySelector('.pill').click();
        report.canDownload = [...root.querySelectorAll('.panel button')].some((b) => b.textContent === 'Download updated file');
        // The download rebuilds the file from its real source. Firefox lets a local page read itself.
        report.readsOwnFile = await new Promise((resolve) => { const x = new XMLHttpRequest(); x.open('GET', location.href); x.onload = () => resolve(x.responseText.includes('id="filekept"')); x.onerror = () => resolve(false); x.send(); });
      } catch (e) { report.error = String(e); }
      await fetch('http://127.0.0.1:${address.port}/', { method: 'POST', body: JSON.stringify(report) });
      if (visit === 1) location.reload();
    });
  </script></body></html>`;
  const path = writePage(temp.dir, 'firefox.html', app);
  const original = readFileSync(path, 'utf8');
  writeFileSync(join(profile, 'user.js'), 'user_pref("browser.shell.checkDefaultBrowser", false);\nuser_pref("datareporting.policy.dataSubmissionEnabled", false);\nuser_pref("toolkit.telemetry.reportingpolicy.firstRun", false);\n');
  const child = spawn(firefox as string, ['--headless', '--no-remote', '--profile', profile, fileUrl(path)], { stdio: 'ignore' });
  try {
    await Promise.race([finished, new Promise((_, reject) => setTimeout(() => reject(new Error('Firefox did not report in time. Reports so far: ' + JSON.stringify(reports))), 60_000))]);
  } finally {
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 500));
    server.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
  const [first, second] = reports as [Report, Report];
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.deepEqual([first.visit, first.state, first.isStorage, first.before, first.after, first.dirty, first.keys], [1, 'browser-only', true, null, 'visit 1', true, ['note']]);
  assert.deepEqual([second.visit, second.before, second.after], [2, 'visit 1', 'visit 2'], 'the draft survived the reload');
  assert.equal(first.label, 'In this browser only');
  assert.equal(first.canDownload, true);
  assert.equal(first.readsOwnFile, true, 'the download needs no file prompt in Firefox');
  assert.equal(readFileSync(path, 'utf8'), original, 'the file on disk is untouched');
  temp.cleanup();
});
