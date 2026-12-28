/**
 * The in-page state: the file's data, pending operations and device-local
 * keys, plus the draft journal that mirrors pending operations into the
 * browser's own storage so nothing is lost before it reaches the file.
 */
import { record, type Block, type Conflict } from '../core/block.ts';
import { hash, valueHash } from '../core/hash.ts';
import { isLocal, type Policy } from '../core/policy.ts';
import { applyOps, diffViews, mergeConflicts, reconcile, type Op } from '../core/reconcile.ts';

export interface Change {
  key: string;
  oldValue: string | null;
  newValue: string | null;
}

interface Journal {
  /** Identifier of the document the journal belongs to, when it has one. */
  i?: string;
  /** Pending operations: key to [value or null, base hash]. */
  o: Record<string, [string | null, string]>;
  /** The last save: revision and the changes it applied, for other tabs. */
  s?: [number, [string, string | null][]];
}

/** The part of the browser's own storage that the store needs. */
export interface NativeArea {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StoreOptions {
  native: NativeArea | null;
  path: string;
  policy: Policy;
  /** Read keys this browser already holds, the first time the app asks for them. */
  adopt: boolean;
  /** Called after any change to pending operations made by this tab. */
  onWrite: () => void;
}

export class Store {
  file: Map<string, string>;
  ops = new Map<string, Op>();
  local = new Map<string, string>();
  conflicts: Conflict[];
  rev: number;
  id: string | undefined;
  /** Set when conflicts changed without any pending operation, so a save is still needed. */
  metaDirty = false;
  /** True when another tab changed the file in a way this tab could not follow exactly. */
  stale = false;
  /** True while a linked file will receive the data, so a full browser quota is not fatal. */
  durable = false;
  /** Conflicts the user settled since the last save. */
  private resolved = new Set<string>();
  readonly prefix: string;
  private readonly native: NativeArea | null;
  private readonly policy: Policy;
  private readonly onWrite: () => void;
  private adopt: boolean;
  private lastRaw: string | null = null;
  /** True while the journal in the browser's storage lacks some of this tab's operations. */
  private detached = false;
  private lastSave: Journal['s'];
  private cleanup: ReturnType<typeof setTimeout> | undefined;

  constructor(block: Block, options: StoreOptions) {
    this.file = new Map(Object.entries(block.data));
    this.conflicts = block.conflicts ?? [];
    this.rev = block.rev;
    this.id = block.id;
    this.native = options.native;
    this.policy = options.policy;
    this.onWrite = options.onWrite;
    this.adopt = options.adopt && block.rev === 0 && block.id === undefined;
    this.prefix = 'filekept:' + hash(options.path) + ':';
    this.loadLocal();
    this.loadJournal();
  }

  // Reading

  get(key: string): string | null {
    const local = this.local.get(key);
    if (local !== undefined) return local;
    const op = this.ops.get(key);
    if (op !== undefined) return op.v;
    const value = this.file.get(key);
    if (value !== undefined) return value;
    if (this.adopt && this.native !== null && !key.startsWith('filekept:')) {
      const existing = this.read(key);
      if (existing !== null) {
        this.set(key, existing);
        return existing;
      }
    }
    return null;
  }

  has(key: string): boolean {
    if (this.local.has(key)) return true;
    const op = this.ops.get(key);
    return op !== undefined ? op.v !== null : this.file.has(key);
  }

  keys(): string[] {
    const keys = new Set(applyOps(this.file, this.ops).keys());
    for (const key of this.local.keys()) keys.add(key);
    return [...keys];
  }

  /** The portable data as the page sees it. */
  view(): Map<string, string> {
    return applyOps(this.file, this.ops);
  }

  get dirty(): boolean {
    return this.ops.size > 0 || this.metaDirty;
  }

  // Writing (called by the storage object)

  set(key: string, value: string): void {
    if (isLocal(key, value, this.policy)) {
      this.writeNative(this.prefix + 'k:' + key, value, 'must');
      this.local.set(key, value);
      if (this.portableHas(key)) this.putOp(key, null);
    } else {
      this.putOp(key, value);
      this.dropLocal(key);
    }
  }

  remove(key: string): void {
    this.dropLocal(key);
    if (this.portableHas(key)) this.putOp(key, null);
    if (this.adopt) this.removeNative(key);
  }

  clear(): void {
    for (const key of [...this.local.keys()]) this.dropLocal(key);
    this.pull();
    for (const key of applyOps(this.file, this.ops).keys()) this.stage(key, null);
    this.adopt = false;
    this.push();
    this.onWrite();
  }

  /** Whether a key is kept on this device instead of in the file. */
  isLocalKey(key: string): boolean {
    return this.local.has(key);
  }

  // Merging with the file

  /** Take in the file's current contents. Returns what changed for the page. */
  absorb(block: Block, now: string): Change[] {
    const before = this.view();
    this.pull();
    this.file = new Map(Object.entries(block.data));
    this.rev = block.rev;
    if (block.id !== undefined) this.id = block.id;
    const result = reconcile(this.file, this.ops, now);
    this.ops = result.ops;
    const known = mergeConflicts(block.conflicts, this.conflicts).filter((conflict) => !this.resolved.has(conflict.key));
    this.conflicts = mergeConflicts(known, result.conflicts);
    this.stale = false;
    this.push();
    return diffViews(before, this.view());
  }

  /** The block to write: the file's data with pending operations applied. */
  compose(base: Block, id: string): { block: Block; written: Map<string, Op> } {
    const data = record();
    for (const [key, value] of this.view()) data[key] = value;
    const block: Block = { v: 1, id, rev: base.rev + 1, data };
    if (this.conflicts.length > 0) block.conflicts = this.conflicts;
    return { block, written: new Map(this.ops) };
  }

  /** Record that `block` is now on disk. */
  commit(block: Block, written: ReadonlyMap<string, Op>): void {
    this.pull();
    const changes: [string, string | null][] = [];
    for (const [key, op] of written) {
      changes.push([key, op.v]);
      const current = this.ops.get(key);
      if (current === undefined) continue;
      if (current.v === op.v) this.ops.delete(key);
      else this.ops.set(key, { v: current.v, h: valueHash(op.v) }); // Changed again while saving.
    }
    this.file = new Map(Object.entries(block.data));
    this.rev = block.rev;
    this.id = block.id;
    this.metaDirty = false;
    this.resolved.clear();
    this.adopt = false;
    this.lastSave = [block.rev, changes];
    this.push();
  }

  /** Settle a conflict by keeping the page's value or taking the other one. */
  resolve(key: string, choice: 'mine' | 'theirs'): void {
    const conflict = this.conflicts.find((item) => item.key === key);
    if (conflict === undefined) return;
    this.conflicts = this.conflicts.filter((item) => item !== conflict);
    this.resolved.add(key);
    this.metaDirty = true;
    if (choice === 'theirs') {
      if (conflict.value === null) this.remove(key);
      else this.set(key, conflict.value);
    } else {
      this.onWrite();
    }
  }

  // Other tabs

  /** React to a change of the browser's storage made by another tab. Returns app-visible changes. */
  onNativeChange(nativeKey: string | null): Change[] {
    if (nativeKey === null) {
      // Another page cleared the browser's storage (in Chrome, every local file
      // shares it). This tab still has everything in memory: write it back.
      this.lastRaw = null;
      this.push();
      for (const [key, value] of this.local) this.writeNative(this.prefix + 'k:' + key, value, 'quiet');
      return [];
    }
    if (!nativeKey.startsWith(this.prefix)) return [];
    const before = this.snapshot();
    if (nativeKey === this.prefix + 'j') {
      this.pull();
    } else if (nativeKey.startsWith(this.prefix + 'k:')) {
      const key = nativeKey.slice(this.prefix.length + 2);
      const value = this.read(nativeKey);
      if (value === null) this.local.delete(key);
      else this.local.set(key, value);
    }
    return this.changesSince(before);
  }

  private snapshot(): Map<string, string> {
    const all = this.view();
    for (const [key, value] of this.local) all.set(key, value);
    return all;
  }

  private changesSince(before: Map<string, string>): Change[] {
    return diffViews(before, this.snapshot());
  }

  // Internals

  private portableHas(key: string): boolean {
    const op = this.ops.get(key);
    return op !== undefined ? op.v !== null : this.file.has(key);
  }

  private putOp(key: string, value: string | null): void {
    this.pull();
    const previous = this.ops.get(key);
    this.stage(key, value);
    try {
      this.push();
    } catch (error) {
      // The browser refused the draft (quota). Behave like real storage: the write did not happen.
      if (previous === undefined) this.ops.delete(key);
      else this.ops.set(key, previous);
      throw error;
    }
    this.onWrite();
  }

  private stage(key: string, value: string | null): void {
    const current = this.file.get(key) ?? null;
    if (value === current) {
      this.ops.delete(key);
      return;
    }
    const existing = this.ops.get(key);
    this.ops.set(key, { v: value, h: existing !== undefined ? existing.h : valueHash(current) });
  }

  private dropLocal(key: string): void {
    if (!this.local.delete(key)) return;
    this.removeNative(this.prefix + 'k:' + key);
  }

  private loadLocal(): void {
    const native = this.native;
    if (native === null) return;
    const start = this.prefix + 'k:';
    try {
      for (let i = 0; i < native.length; i++) {
        const nativeKey = native.key(i);
        if (nativeKey === null || !nativeKey.startsWith(start)) continue;
        const value = native.getItem(nativeKey);
        if (value !== null) this.local.set(nativeKey.slice(start.length), value);
      }
    } catch {
      // Storage is unavailable; device-local keys live in memory only.
    }
  }

  private loadJournal(): void {
    const raw = this.read(this.prefix + 'j');
    const journal = parseJournal(raw);
    if (journal === null) return;
    const sameDocument = journal.i === undefined || journal.i === this.id;
    if (!sameDocument) {
      // The file at this path was replaced by another document. Set its drafts aside.
      if (raw !== null && Object.keys(journal.o).length > 0) this.writeNative(this.prefix + 'j.old', raw, 'quiet');
      this.removeNative(this.prefix + 'j');
      return;
    }
    this.lastRaw = raw;
    for (const [key, [value, base]] of Object.entries(journal.o)) this.ops.set(key, { v: value, h: base });
    const result = reconcile(this.file, this.ops, new Date().toISOString());
    this.ops = result.ops;
    this.conflicts = mergeConflicts(this.conflicts, result.conflicts);
    this.push();
  }

  /** Take in pending operations written by another tab. */
  private pull(): void {
    const raw = this.read(this.prefix + 'j');
    if (raw === this.lastRaw) return;
    this.lastRaw = raw;
    const journal = parseJournal(raw);
    const ops = new Map<string, Op>();
    let saved = false;
    if (journal !== null) {
      for (const [key, [value, base]] of Object.entries(journal.o)) ops.set(key, { v: value, h: base });
      const save = journal.s;
      if (save !== undefined && save[0] > this.rev) {
        // Another tab saved. Apply what it wrote so this tab's copy of the file is current.
        for (const [key, value] of save[1]) {
          if (value === null) this.file.delete(key);
          else this.file.set(key, value);
        }
        saved = true;
        this.stale = save[0] !== this.rev + 1;
        this.rev = save[0];
        if (journal.i !== undefined) this.id = journal.i;
        this.adopt = false;
      }
    }
    if (this.detached) {
      // Some of this tab's operations never fitted in the journal. They exist only here: keep them.
      for (const [key, op] of this.ops) if (!ops.has(key)) ops.set(key, op);
    } else if (!saved) {
      // Operations that vanish without a note about a save mean this tab may have missed one.
      for (const key of this.ops.keys()) if (!ops.has(key)) this.stale = true;
    }
    this.ops = ops;
  }

  /** Mirror pending operations into the browser's storage. */
  private push(): void {
    if (this.native === null) return;
    clearTimeout(this.cleanup);
    const key = this.prefix + 'j';
    if (this.ops.size === 0 && this.lastSave === undefined) {
      this.removeNative(key);
      this.lastRaw = null;
      return;
    }
    const journal: Journal = { o: record() as unknown as Journal['o'] };
    if (this.id !== undefined) journal.i = this.id;
    for (const [opKey, op] of this.ops) journal.o[opKey] = [op.v, op.h];
    if (this.lastSave !== undefined) journal.s = this.lastSave;
    const raw = JSON.stringify(journal);
    if (this.writeNative(key, raw)) {
      this.lastRaw = raw;
      this.detached = false;
    } else {
      // The browser had no room for the journal, which is tolerated while a linked file
      // receives the data. Memory is now ahead of the journal; remember what storage holds.
      this.detached = true;
      this.lastRaw = this.read(key);
    }
    if (this.ops.size === 0) {
      // Nothing is pending: the note about the last save is only needed briefly.
      this.cleanup = setTimeout(() => {
        this.lastSave = undefined;
        if (this.ops.size === 0 && this.read(key) === this.lastRaw) {
          this.removeNative(key);
          this.lastRaw = null;
        }
      }, 3000);
    } else {
      this.lastSave = undefined;
    }
  }

  private read(nativeKey: string): string | null {
    try {
      return this.native === null ? null : this.native.getItem(nativeKey);
    } catch {
      return null;
    }
  }

  /**
   * Write to the browser's storage and say whether it worked. `must`: failure is the caller's error.
   * `draft`: failure is an error unless a linked file will receive the data.
   * `quiet`: best effort.
   */
  private writeNative(nativeKey: string, value: string, mode: 'must' | 'draft' | 'quiet' = 'draft'): boolean {
    if (this.native === null) return false;
    try {
      this.native.setItem(nativeKey, value);
      return true;
    } catch (error) {
      if (mode === 'must' || (mode === 'draft' && !this.durable)) throw error;
      return false;
    }
  }

  private removeNative(nativeKey: string): void {
    try {
      this.native?.removeItem(nativeKey);
    } catch {
      // Nothing to remove.
    }
  }
}

function parseJournal(raw: string | null): Journal | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<Journal> | null;
    if (value === null || typeof value !== 'object' || typeof value.o !== 'object' || value.o === null) return null;
    const journal: Journal = { o: value.o };
    if (typeof value.i === 'string') journal.i = value.i;
    if (Array.isArray(value.s) && typeof value.s[0] === 'number' && Array.isArray(value.s[1])) journal.s = value.s;
    return journal;
  } catch {
    return null;
  }
}
