/**
 * A minimal Chrome DevTools Protocol client for the browser tests. It drives
 * the Chrome that is already installed, so the test suite needs no browser
 * download and no dependency.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

export function findChrome(): string | null {
  for (const candidate of CANDIDATES) if (candidate && existsSync(candidate)) return candidate;
  return null;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

type Listener = (params: Record<string, unknown>) => void;

export class Browser {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();

  private readonly socket: WebSocket;
  private readonly child: ChildProcess;
  private readonly profile: string;

  private constructor(socket: WebSocket, child: ChildProcess, profile: string) {
    this.socket = socket;
    this.child = child;
    this.profile = profile;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      if (message.id !== undefined) {
        const waiting = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (!waiting) return;
        if (message.error) waiting.reject(new Error(message.error.message));
        else waiting.resolve(message.result);
      } else if (message.method !== undefined) {
        for (const listener of this.listeners.get(`${message.sessionId ?? ''}:${message.method}`) ?? []) listener(message.params ?? {});
      }
    });
  }

  static async launch(flags: readonly string[] = []): Promise<Browser> {
    const executable = findChrome();
    if (executable === null) throw new Error('Chrome was not found. Set CHROME_PATH to run the browser tests.');
    const profile = mkdtempSync(join(tmpdir(), 'filekept-chrome-'));
    const child = spawn(
      executable,
      ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions', ...(process.env.CI ? ['--no-sandbox'] : []), ...flags, 'about:blank'],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const endpoint = await new Promise<string>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Chrome did not start: ' + output)), 30_000);
      child.stderr!.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve(match[1] as string);
        }
      });
      child.on('exit', () => reject(new Error('Chrome exited early: ' + output)));
    });
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome.')), { once: true });
    });
    return new Browser(socket, child, profile);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(sessionId: string, method: string, listener: Listener): () => void {
    const key = `${sessionId}:${method}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key)!.add(listener);
    return () => this.listeners.get(key)?.delete(listener);
  }

  async open(url: string): Promise<Page> {
    const { targetId } = await this.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, targetId, sessionId);
    await this.send('Page.enable', {}, sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    await page.goto(url);
    return page;
  }

  /** Let pages download files into a directory. */
  async allowDownloads(directory: string): Promise<void> {
    await this.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
  }

  async close(): Promise<void> {
    try {
      await Promise.race([this.send('Browser.close'), new Promise((resolve) => setTimeout(resolve, 2000))]);
    } catch {
      // Already gone.
    }
    this.socket.close();
    this.child.kill();
    await new Promise((resolve) => setTimeout(resolve, 300));
    rmSync(this.profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

export class Page {
  readonly errors: string[] = [];

  private readonly browser: Browser;
  readonly targetId: string;
  readonly sessionId: string;

  constructor(browser: Browser, targetId: string, sessionId: string) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    browser.on(sessionId, 'Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      this.errors.push(details?.exception?.description ?? details?.text ?? 'unknown error');
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.browser.send<T>(method, params, this.sessionId);
  }

  private loaded(): Promise<void> {
    return new Promise((resolve) => {
      const off = this.browser.on(this.sessionId, 'Page.loadEventFired', () => {
        off();
        resolve();
      });
    });
  }

  async goto(url: string): Promise<void> {
    const done = this.loaded();
    await this.send('Page.navigate', { url });
    await done;
  }

  async reload(): Promise<void> {
    const done = this.loaded();
    await this.send('Page.reload', {});
    await done;
  }

  /** Evaluate an expression in the page, with a user gesture, awaiting promises. */
  async evaluate<T = unknown>(expression: string, timeout = 20_000): Promise<T> {
    type Result = { result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A promise that never settles in the page (a native prompt, for instance) must fail the test, not hang it.
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeout} ms evaluating: ${expression.slice(0, 120)}`)), timeout);
    });
    const result = await Promise.race([this.send<Result>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }), late]).finally(() => clearTimeout(timer));
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value as T;
  }

  /** Poll an expression until it is truthy. */
  async waitFor(expression: string, timeout = 5000): Promise<void> {
    const start = Date.now();
    for (;;) {
      if (await this.evaluate<boolean>(`Boolean(${expression})`)) return;
      if (Date.now() - start > timeout) throw new Error(`Timed out waiting for: ${expression}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Run a script in every document this page loads, before the page's own scripts. */
  async preload(source: string): Promise<void> {
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source });
  }

  /** Answer the next file chooser the page opens with the given files. */
  async chooseFiles(files: string[]): Promise<void> {
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
    const off = this.browser.on(this.sessionId, 'Page.fileChooserOpened', (params) => {
      off();
      void this.send('DOM.setFileInputFiles', { files, backendNodeId: params.backendNodeId as number });
    });
  }

  async bringToFront(): Promise<void> {
    await this.send('Page.bringToFront');
  }

  async close(): Promise<void> {
    await this.browser.send('Target.closeTarget', { targetId: this.targetId });
  }
}
