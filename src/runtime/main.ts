/**
 * The filekept runtime. Inlined at the top of <head>, it replaces
 * `window.localStorage` with an object whose data lives in this file's data
 * block, and writes that block back to the file when the browser allows it.
 */
import { BLOCK_ID, BlockError, emptyBlock, newId, parseBlock, readSource, writeSource, type Block, type Conflict } from '../core/block.ts';
import { parsePatterns } from '../core/policy.ts';
import { VERSION } from '../version.ts';
import { NotUtf8Error, decode, forgetHandle, readFile, recallHandle, rememberHandle, writeFile } from './files.ts';
import { createStorage, nativeArea } from './shim.ts';
import { Store, type Change } from './store.ts';
import { mountUi } from './ui.ts';

export type State = 'unlinked' | 'needs-permission' | 'linked' | 'browser-only' | 'error';

export interface Snapshot {
  version: string;
  state: State;
  /** Changes exist that are not in the file yet. */
  dirty: boolean;
  saving: boolean;
  /** Name of this page's file, from its address. */
  fileName: string;
  rev: number;
  /** The last problem, in words meant for the person using the page. */
  error: string | null;
  conflicts: Conflict[];
  /** Keys kept in this browser instead of in the file. */
  localKeys: string[];
}

export interface Api extends Snapshot {
  /** Link this page to its file. Opens a picker unless a handle is given. Needs a user gesture. */
  link(handle?: FileSystemFileHandle): Promise<void>;
  unlink(): Promise<void>;
  /** Write pending changes to the linked file now. */
  save(): Promise<void>;
  /** Download a copy of this file with the current data inside. */
  download(): Promise<void>;
  /** Settle a conflict: keep this page's value or take the other one. */
  resolve(key: string, choice: 'mine' | 'theirs'): void;
}

const SAVE_DELAY = 300;

class Controller {
  state: State = 'unlinked';
  error: string | null = null;
  saving = false;
  readonly fileName: string;
  private handle: FileSystemFileHandle | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | null = null;
  private again = false;
  private lastModified = -1;
  private lastSize = -1;
  private render: () => void = () => undefined;
  readonly store: Store;
  private readonly path = location.pathname;
  /**
   * Saving in place is offered for files opened from disk, and for pages served from this
   * machine (a local preview server serves the very file that would be written). A page served
   * from a website is a different copy from any file on disk: on the next visit it would start
   * from the site's copy again, not from the file.
   */
  private readonly canLink = typeof window.showOpenFilePicker === 'function' && (location.protocol === 'file:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname));
  private readonly fatal: string | null;
  private readonly native: Storage | null;
  /** The object the page sees as `localStorage`. */
  area: Storage | null = null;

  constructor(block: Block, fatal: string | null, native: Storage | null, script: HTMLOrSVGScriptElement | null) {
    this.fatal = fatal;
    this.native = native;
    let name = this.path.slice(this.path.lastIndexOf('/') + 1);
    try {
      name = decodeURIComponent(name);
    } catch {
      // Keep the raw name.
    }
    this.fileName = name;
    const attribute = (key: string): string | null => (script instanceof HTMLScriptElement ? script.getAttribute(key) : null);
    this.store = new Store(block, {
      native: native === null ? null : nativeArea(native),
      path: this.path,
      policy: { local: parsePatterns(attribute('data-local')), portable: parsePatterns(attribute('data-portable')) },
      // With a damaged block the page runs on an empty store. Drafts kept for the real data, and
      // whatever else the browser holds, must not be touched.
      adopt: fatal === null && attribute('data-adopt') !== null && attribute('data-adopt') !== 'off',
      journal: fatal === null,
      onWrite: () => this.changed(),
    });
    if (fatal !== null) {
      this.state = 'error';
      this.error = fatal;
    } else if (!this.canLink) {
      this.state = 'browser-only';
    }
    this.listen();
    if (attribute('data-ui') !== 'none') {
      const position = attribute('data-position') ?? 'bottom-right';
      const mount = (): void => {
        this.render = mountUi(this.api, position);
      };
      if (document.body) mount();
      else document.addEventListener('DOMContentLoaded', mount, { once: true });
    }
    void this.resume().then(() => this.tidy());
  }

  // Public surface

  snapshot(): Snapshot {
    return {
      version: VERSION,
      state: this.state,
      dirty: this.store.dirty,
      saving: this.saving,
      fileName: this.fileName,
      rev: this.store.rev,
      error: this.error,
      conflicts: this.store.conflicts,
      localKeys: [...this.store.local.keys()].sort(),
    };
  }

  readonly api: Api = Object.defineProperties(
    {
      link: (handle?: FileSystemFileHandle) => this.link(handle),
      unlink: () => this.unlink(),
      save: () => this.save(),
      download: () => this.download(),
      resolve: (key: string, choice: 'mine' | 'theirs') => this.resolve(key, choice),
    } as Partial<Api>,
    Object.fromEntries(
      (['version', 'state', 'dirty', 'saving', 'fileName', 'rev', 'error', 'conflicts', 'localKeys'] as const).map((name) => [
        name,
        { enumerable: true, get: () => this.snapshot()[name] },
      ]),
    ),
  ) as Api;

  // Linking

  private async resume(): Promise<void> {
    if (this.state !== 'unlinked') return;
    const handle = await recallHandle(this.path);
    if (handle === null || this.state !== 'unlinked') return;
    let granted: boolean;
    try {
      granted = (handle.queryPermission ? await handle.queryPermission({ mode: 'readwrite' }) : 'granted') === 'granted';
      if (granted) await this.verify(handle);
    } catch {
      // The remembered file is gone or holds another document now.
      await forgetHandle(this.path);
      return;
    }
    if (this.state !== 'unlinked') return;
    this.handle = handle;
    if (granted) {
      this.setLinked();
      // A failure here is reported like any failed save; the link itself stands.
      await this.save().catch(() => undefined);
    } else {
      this.state = 'needs-permission';
      this.emit();
    }
  }

  /** A tab that does not save still clears out what the file already holds, when no save is running. */
  private tidy(): void {
    if (this.state === 'linked') return; // Saving does it.
    const work = (): void => {
      this.announce(this.store.tidy());
      this.emit();
    };
    if (navigator.locks) void navigator.locks.request(this.store.prefix + 'save', work);
    else work();
  }

  private async link(given?: FileSystemFileHandle): Promise<void> {
    if (this.fatal !== null) throw new Error(this.fatal);
    try {
      if (!this.canLink && typeof window.showOpenFilePicker === 'function') {
        throw new Error('Saving into a file works for pages opened from your disk. Download a copy of this page and open that copy.');
      }
      let handle = given ?? (this.state === 'needs-permission' ? this.handle : null);
      if (handle === null) {
        if (window.showOpenFilePicker === undefined) {
          throw new Error('This browser cannot write into files. Download an updated copy instead.');
        }
        const picked = await window.showOpenFilePicker({
          id: 'filekept',
          types: [{ description: 'HTML file', accept: { 'text/html': ['.html', '.htm'] } }],
        });
        handle = picked[0] ?? null;
        if (handle === null) return;
      }
      // Ask for write access first, while the click still counts as a user gesture.
      const permission = handle.requestPermission ? await handle.requestPermission({ mode: 'readwrite' }) : 'granted';
      if (permission !== 'granted') throw new Error('Write access to the file was not granted.');
      await this.verify(handle);
      this.handle = handle;
      await rememberHandle(this.path, handle);
      this.setLinked();
      await this.save();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return; // The picker was closed.
      this.error = message(error);
      this.emit();
      throw error;
    }
  }

  /** Refuse a file that is not this page's file. */
  private async verify(handle: FileSystemFileHandle): Promise<void> {
    if (this.fileName !== '' && handle.name !== this.fileName) {
      throw new Error(`Choose "${this.fileName}", the file this page was opened from. "${handle.name}" is a different file.`);
    }
    let block: Block;
    try {
      block = readSource((await readFile(handle)).text).block;
    } catch (error) {
      if (error instanceof BlockError && error.code === 'no-block') {
        throw new Error(`"${handle.name}" has no filekept data block, so it is not this page's file.`);
      }
      throw error;
    }
    if (block.id !== undefined && block.id !== this.store.id) {
      // Also when this page has no identifier yet: it was not opened from a file that has been saved.
      throw new Error(`"${handle.name}" holds a different document than the one open here. If it is the right file, reload this page first.`);
    }
  }

  private setLinked(): void {
    this.state = 'linked';
    this.error = null;
    this.store.durable = true;
    this.emit();
  }

  private async unlink(): Promise<void> {
    clearTimeout(this.timer);
    this.handle = null;
    this.store.durable = false;
    this.state = this.canLink ? 'unlinked' : 'browser-only';
    await forgetHandle(this.path);
    this.emit();
  }

  // Saving

  private changed(): void {
    if (this.state === 'linked') this.schedule();
    this.emit();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save().catch(() => undefined), SAVE_DELAY);
  }

  private save(): Promise<void> {
    if (this.state !== 'linked' || this.handle === null) {
      return Promise.reject(new Error('This page is not linked to its file.'));
    }
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    clearTimeout(this.timer);
    const handle = this.handle;
    const work = (): Promise<void> => this.sync(handle);
    const locked = navigator.locks ? (navigator.locks.request(this.store.prefix + 'save', work) as Promise<void>) : work();
    this.running = locked
      .catch((error: unknown) => {
        this.failed(error);
        throw error;
      })
      .finally(() => {
        this.running = null;
        this.saving = false;
        if (this.again) {
          this.again = false;
          if (this.state === 'linked') this.schedule();
        }
        this.emit();
      });
    return this.running;
  }

  /** Read the file, merge, and write if anything is pending. */
  private async sync(handle: FileSystemFileHandle, attempt = 0): Promise<void> {
    const read = await readFile(handle);
    const { block: disk, location: at } = readSource(read.text);
    if (disk.id !== undefined && this.store.id !== undefined && disk.id !== this.store.id) {
      throw new Error('The linked file now holds a different document. Nothing was written.');
    }
    // Changes other tabs made may still be on their way as events. Take them from storage now, so
    // that what is written is the latest this browser holds.
    this.announce(this.store.resync());
    this.announce(this.store.absorb(disk));
    if (!this.store.dirty) {
      this.lastModified = read.lastModified;
      this.lastSize = read.size;
      this.error = null;
      return;
    }
    const { block, written } = this.store.compose(disk, disk.id ?? this.store.id ?? newId());
    try {
      const out = writeSource(read.text, at, block, { ascii: document.characterSet !== 'UTF-8' });
      // Another program may have written the file since it was read. Look again before replacing it.
      const latest = await handle.getFile();
      if (latest.lastModified !== read.lastModified || latest.size !== read.size) {
        this.store.abort();
        if (attempt >= 3) throw new Error('The file keeps changing while it is being saved. Your changes are still kept in this browser.');
        return await this.sync(handle, attempt + 1);
      }
      this.saving = true;
      this.emit();
      await writeFile(handle, out);
      const check = await readFile(handle);
      if (check.text !== out) throw new Error('The file did not read back as written. Your changes are still kept in this browser.');
      this.store.commit(block, written);
      this.lastModified = check.lastModified;
      this.lastSize = check.size;
      this.error = null;
    } catch (error) {
      this.store.abort();
      throw error;
    }
  }

  private failed(error: unknown): void {
    const name = error instanceof DOMException ? error.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      this.state = 'needs-permission';
      this.store.durable = false;
      this.error = 'Permission to write the file ended. Click to resume saving.';
    } else if (name === 'NotFoundError') {
      this.handle = null;
      this.state = 'unlinked';
      this.store.durable = false;
      this.error = 'The linked file was moved or deleted. Your changes are kept in this browser; link the file again.';
      void forgetHandle(this.path);
    } else {
      this.error = message(error);
    }
  }

  /** Pick up changes made to the file by something else (another tab, an editor, a script). */
  private async refresh(): Promise<void> {
    if (this.state !== 'linked' || this.handle === null || this.running !== null) return;
    try {
      const file = await this.handle.getFile();
      // Nothing new on disk and nothing waiting here: no need to read the file.
      if (file.lastModified === this.lastModified && file.size === this.lastSize && !this.store.stale && !this.store.dirty) return;
      await this.save();
    } catch {
      // Reported by save().
    }
  }

  // Export

  private async download(): Promise<void> {
    try {
      let text: string;
      try {
        text = decode(await ownBytes());
      } catch (error) {
        if (error instanceof NotUtf8Error) throw error;
        text = await pickSource(); // The page cannot read its own file here; ask for it.
      }
      const { block: disk, location: at } = readSource(text);
      if (disk.id !== undefined && this.store.id !== undefined && disk.id !== this.store.id) {
        throw new Error('That file holds a different document than the one open here.');
      }
      // Built on a copy: the page's own state keeps describing the file it was opened from.
      const block = this.store.preview(disk, disk.id ?? this.store.id ?? newId());
      const out = writeSource(text, at, block, { ascii: document.characterSet !== 'UTF-8' });
      const url = URL.createObjectURL(new Blob([out], { type: 'text/html' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = this.fileName || 'page.html';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      this.error = null;
      this.emit();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      this.error = message(error);
      this.emit();
      throw error;
    }
  }

  // Events

  private listen(): void {
    const native = this.native;
    window.addEventListener(
      'storage',
      (event) => {
        if (native === null || event.storageArea !== native) return;
        // The app must only see events about its own keys, which are dispatched below.
        event.stopImmediatePropagation();
        this.announce(this.store.onNativeChange(event.key, event.newValue));
        this.emit();
        if (this.store.stale) void this.refresh();
        else if (this.state === 'linked' && this.store.dirty) this.schedule(); // Another tab made a change: this one can save it.
      },
      true,
    );
    // Storage events can be missed while a tab is in the background or restored from the
    // back/forward cache. Catch up whenever the tab is looked at again.
    const attend = (): void => {
      this.announce(this.store.resync());
      this.emit();
      if (this.state === 'linked' && this.store.dirty) this.schedule();
      void this.refresh();
    };
    window.addEventListener('focus', attend);
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) attend();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') attend();
      else if (this.state === 'linked' && this.store.dirty) void this.save().catch(() => undefined);
    });
  }

  private resolve(key: string, choice: 'mine' | 'theirs'): void {
    // Taking the other value changes what the page reads without the page having written it.
    this.announce(this.store.resolve(key, choice));
    this.emit();
  }

  private announce(changes: readonly Change[]): void {
    for (const change of changes) {
      const event = new StorageEvent('storage', { key: change.key, oldValue: change.oldValue, newValue: change.newValue, url: location.href });
      // The constructor only accepts the browser's own Storage objects, so the area is set afterwards.
      // Apps commonly test `event.storageArea === localStorage`.
      if (this.area !== null) Object.defineProperty(event, 'storageArea', { value: this.area, enumerable: true, configurable: true });
      window.dispatchEvent(event);
    }
  }

  private emit(): void {
    this.render();
    window.dispatchEvent(new CustomEvent('filekept', { detail: this.snapshot() }));
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The bytes of the page's own file, when the browser lets a page read them:
 * hosted pages through fetch, local files in Firefox through XMLHttpRequest.
 * Chrome allows neither for local files.
 */
async function ownBytes(): Promise<ArrayBuffer> {
  try {
    const response = await fetch(location.href, { cache: 'no-store' });
    if (response.ok) return await response.arrayBuffer();
  } catch {
    // Try the older API below.
  }
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('GET', location.href);
    request.responseType = 'arraybuffer';
    request.onload = () => (request.response instanceof ArrayBuffer && request.response.byteLength > 0 ? resolve(request.response) : reject(new Error('empty')));
    request.onerror = () => reject(new Error('unreadable'));
    request.send();
  });
}

/** Ask the person for the page's own file, read-only. Works in every browser. */
function pickSource(): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.html,.htm,text/html';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return reject(new DOMException('No file chosen.', 'AbortError'));
      file.arrayBuffer().then((bytes) => resolve(decode(bytes)), reject);
    });
    input.addEventListener('cancel', () => reject(new DOMException('No file chosen.', 'AbortError')));
    input.click();
  });
}

function boot(): void {
  // `window.filekept` already resolves to the data block (an element with that id), so test for an own property.
  if (Object.prototype.hasOwnProperty.call(window, 'filekept')) return;
  const element = document.getElementById(BLOCK_ID);
  if (element === null) {
    console.warn('filekept: no data block found before the script, so localStorage is left untouched. Run "npx filekept add" on this file.');
    return;
  }
  let native: Storage | null = null;
  try {
    native = window.localStorage;
    void native.length;
  } catch {
    native = null; // Storage is blocked here; drafts then live in memory only.
  }
  let block = emptyBlock();
  let fatal: string | null = null;
  try {
    block = parseBlock(element.textContent ?? '');
  } catch (error) {
    fatal = message(error) + ' filekept will not write to this file until the block is repaired.';
    console.error('filekept: ' + fatal);
  }
  const controller = new Controller(block, fatal, native, document.currentScript);
  const storage = createStorage(controller.store);
  controller.area = storage;
  Object.defineProperty(window, 'localStorage', { configurable: true, enumerable: true, get: () => storage });
  Object.defineProperty(window, 'filekept', { configurable: true, enumerable: true, writable: false, value: controller.api });
}

boot();
