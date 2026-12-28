/**
 * The in-page state: what the file holds, the changes not yet in it, and the
 * device-only keys.
 *
 * Pending changes are mirrored into the browser's own storage, so they survive
 * a reload and are shared by every tab of the file:
 *
 *   <prefix>o:<key>   a pending operation: [value or null, base hash, time written]
 *   <prefix>s:<key>   a mark left by a save: hash of the value this browser
 *                     wrote into the file, when that value was set, when it
 *                     was saved. Kept while an operation for the key is
 *                     pending, and for a minute otherwise.
 *   <prefix>n         a note from the tab that last saved: revision, document
 *                     id, and for each key written the hash of the value now
 *                     in the file and the time that value was set
 *   <prefix>i         identifier of the document the operations belong to
 *   <prefix>old       operations set aside because they belong to another
 *                     document that used to be at this path
 *   <prefix>k:<key>   a device-only value
 *   <prefix>a         present once existing browser data is no longer adopted
 *
 * The rules that keep this safe when tabs interleave:
 *
 * - An operation entry is written when the page itself changes a key, with a
 *   time later than every write of that key the tab has seen. Nothing is
 *   rewritten in reaction to another tab, so a late reaction can never
 *   replace a newer value. (The one exception goes the other way: a tab puts
 *   its newer value back over an older one that reappeared.)
 * - An entry is removed only under the save lock, by a tab that has just seen
 *   its value in the file, and only if it is still the very entry that was
 *   saved. The mark and the note are written first.
 * - So an entry that is gone means its value, or one set after it, is in the
 *   file, and a tab then gives up its own operation for the key. Only when
 *   nothing says a save happened (no mark, no unseen note) was the browser's
 *   storage emptied, and the tab writes the entry back.
 * - Events about entries arrive late, and out of step with a tab's own writes.
 *   The entry as it is now always wins over an event.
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

/** Revision, document id, [key, hash of the value now in the file, time that value was set], unique stamp. */
type Note = [number, string | null, [string, string, number][], string];

/**
 * An operation entry as stored. `op` is null when the entry only says that a
 * newer value exists in the memory of the tab that wrote it. `t` orders the
 * writes of one key: wall-clock milliseconds, nudged forward so that a tab
 * never writes a time that is not after all it has seen.
 */
interface Cell {
  op: Op | null;
  t: number;
}

/** A mark left by a save: hash of the value written, when that value was set, when it was saved. */
interface Mark {
  h: string;
  t: number;
  at: number;
}

/** How long a mark is kept when no operation is pending for its key: longer than any tab lags behind a save. */
const KEEP_MARKS = 60_000;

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
  /** False keeps pending operations in memory only (used when the file's data block is damaged). */
  journal?: boolean;
  /** Called after any change to pending operations made by this tab. */
  onWrite: () => void;
  /** The clock that orders writes. Milliseconds; tests replace it. */
  now?: () => number;
}

/** `must`: failure is the caller's error. `draft`: an error unless a linked file will receive the data. `quiet`: best effort. */
type WriteMode = 'must' | 'draft' | 'quiet';

export class Store {
  /** The data this tab believes the file holds. */
  file: Map<string, string>;
  /** Changes not yet in the file. One whose value equals the file's changes nothing and is harmless. */
  ops = new Map<string, Op>();
  /** Keys kept on this device. */
  local = new Map<string, string>();
  rev: number;
  id: string | undefined;
  /** Set when a conflict was settled and the file's conflict list must be rewritten. */
  metaDirty = false;
  /** True when the file holds something this tab could not follow. A linked tab reads the file again. */
  stale = false;
  /** True while a linked file will receive the data, so a full browser quota is not fatal. */
  durable = false;
  readonly prefix: string;

  /** Conflicts recorded in the file. */
  private fileConflicts: Conflict[];
  /** Keys of recorded conflicts the user settled since the last save. */
  private resolved = new Set<string>();
  private composedResolved: string[] = [];
  /** The operations a save in progress is writing. */
  private inFlight: ReadonlyMap<string, Op> | null = null;
  /** Hash of the value the app last saw, for keys the file changed under it. Its next write is based on that. */
  private basis = new Map<string, string>();
  /** Hash of the file's value, for keys whose value in the file was written by this browser. */
  private ours = new Map<string, string>();
  /** Keys whose value in `file` is a guess: the file was saved from a value this tab never saw. */
  private unknown = new Set<string>();
  /** What this tab believes each operation entry in the browser's storage holds. */
  private cells = new Map<string, Cell>();
  /** The latest write time this tab has seen or made, per key. Kept after the entry is removed. */
  private stamps = new Map<string, number>();
  /** When the value of each pending operation was set. */
  private opTime = new Map<string, number>();
  /** The same, for the operations a save in progress is writing. */
  private flightTime = new Map<string, number>();
  private readonly now: () => number;
  /** Operations the browser had no room to mirror. They exist in this tab only. */
  private unpublished = new Set<string>();
  /** When each unsaved conflict was first noticed. */
  private detected = new Map<string, string>();
  /** Stamps of the notes this tab wrote or handled lately. Events arrive late, so the latest note is not always the last one handled. */
  private notes: string[] = [];
  /** A save happened that this tab was not told about. */
  private gap = false;
  /** The note as last read by `peek`, to avoid parsing it again. */
  private noteRaw: string | null = null;
  private ownerWritten = false;
  private readonly native: NativeArea | null;
  private readonly policy: Policy;
  private readonly onWrite: () => void;
  private readonly journal: boolean;
  private adopt: boolean;

  constructor(block: Block, options: StoreOptions) {
    this.file = new Map(Object.entries(block.data));
    this.fileConflicts = block.conflicts ?? [];
    this.rev = block.rev;
    this.id = block.id;
    this.native = options.native;
    this.policy = options.policy;
    this.onWrite = options.onWrite;
    this.now = options.now ?? Date.now;
    this.prefix = 'filekept:' + hash(options.path) + ':';
    this.journal = options.journal !== false && options.native !== null;
    this.adopt = options.adopt && this.journal && block.rev === 0 && block.id === undefined && this.read(this.prefix + 'a') === null;
    this.loadLocal();
    if (this.journal) this.loadOps();
  }

  // Reading

  get(key: string): string | null {
    const local = this.local.get(key);
    if (local !== undefined) return local;
    const value = this.portable(key);
    if (value === null && this.adopt && this.native !== null && !key.startsWith('filekept:')) {
      const existing = this.read(key);
      if (existing !== null) {
        this.set(key, existing);
        return existing;
      }
    }
    this.basis.delete(key); // The app has now seen the current value.
    return value;
  }

  has(key: string): boolean {
    return this.local.has(key) || this.portable(key) !== null;
  }

  keys(): string[] {
    const keys = new Set(this.view().keys());
    for (const key of this.local.keys()) keys.add(key);
    return [...keys];
  }

  /** The portable data as the page sees it. */
  view(): Map<string, string> {
    return applyOps(this.file, this.ops);
  }

  /** Whether something still has to reach the file. */
  get dirty(): boolean {
    if (this.metaDirty) return true;
    for (const [key, op] of this.ops) {
      if ((this.file.get(key) ?? null) !== op.v || this.unknown.has(key) || this.inFlight?.has(key)) return true;
    }
    return false;
  }

  /** Values that lost a merge and await a decision: those recorded in the file, and those found since. */
  get conflicts(): Conflict[] {
    return mergeConflicts(
      this.fileConflicts.filter((conflict) => !this.resolved.has(conflict.key)),
      this.pendingConflicts(),
    );
  }

  /** Whether a key is kept on this device instead of in the file. */
  isLocalKey(key: string): boolean {
    return this.local.has(key);
  }

  // Writing (called by the storage object)

  set(key: string, value: string): void {
    if (isLocal(key, value, this.policy)) {
      this.writeNative(this.prefix + 'k:' + key, value, 'must');
      this.local.set(key, value);
      this.putOp(key, null);
    } else {
      this.putOp(key, value);
      this.dropLocal(key);
    }
  }

  remove(key: string): void {
    this.dropLocal(key);
    this.putOp(key, null);
    if (this.adopt) this.removeNative(key);
  }

  clear(): void {
    for (const key of [...this.local.keys()]) this.dropLocal(key);
    for (const key of [...this.view().keys()]) this.stage(key, null, 'quiet');
    if (this.adopt) this.stopAdopting(); // What the app cleared must not come back from the browser's old storage.
    this.onWrite();
  }

  // Merging with the file

  /**
   * Take in the file's current contents. Returns what changed for the page.
   * Call it only while holding the save lock: it removes entries.
   */
  absorb(disk: Block): Change[] {
    const before = this.snapshot();
    const next = new Map(Object.entries(disk.data));
    // Values this browser wrote itself are not foreign changes. The marks left by saves say which,
    // also when the saving tab's note was not received.
    const { cells, marks } = this.scan();
    for (const [key, mark] of marks) if (valueHash(next.get(key) ?? null) === mark.h) this.ours.set(key, mark.h);
    for (const key of new Set([...this.file.keys(), ...next.keys()])) {
      const old = this.file.get(key) ?? null;
      const now = next.get(key) ?? null;
      if (old === now || this.ours.get(key) === valueHash(now)) continue;
      // Changed outside this browser. Until the app reads the key again, what it writes is based on the old value.
      if (!this.ops.has(key) && !this.basis.has(key)) this.basis.set(key, valueHash(old));
    }
    this.file = next;
    this.rev = disk.rev;
    if (disk.id !== undefined) this.id = disk.id;
    this.fileConflicts = disk.conflicts ?? [];
    for (const key of [...this.resolved]) {
      if (!this.fileConflicts.some((conflict) => conflict.key === key)) this.resolved.delete(key); // Settled by another tab.
    }
    this.metaDirty = this.resolved.size > 0;
    this.unknown.clear();
    this.stale = false;
    for (const [key, saved] of [...this.ours]) {
      if (valueHash(this.file.get(key) ?? null) !== saved) this.ours.delete(key); // Replaced by something else since.
    }
    for (const [key, mark] of [...marks]) {
      if (valueHash(this.file.get(key) ?? null) === mark.h) continue;
      this.removeNative(this.prefix + 's:' + key); // Replaced by something else since.
      marks.delete(key);
    }
    this.sweep(cells, marks);
    return this.changesSince(before);
  }

  /**
   * For a tab that cannot read the file: catch up with the browser's storage and remove
   * what is of no use any more. Call it only while holding the save lock.
   */
  tidy(): Change[] {
    if (!this.journal) return [];
    const changes = this.resync();
    const { cells, marks } = this.scan();
    this.sweep(cells, marks);
    return changes;
  }

  /**
   * Drop the operations the file already holds, telling other tabs, and remove leftovers from
   * storage. Only under the save lock: then no save is changing the file meanwhile.
   */
  private sweep(cells: ReadonlyMap<string, Cell>, marks: ReadonlyMap<string, Mark>): void {
    const present: [string, Op, number][] = [];
    for (const [key, op] of [...this.ops]) {
      if ((this.file.get(key) ?? null) !== op.v || this.unknown.has(key) || this.inFlight?.has(key)) continue;
      const mark = marks.get(key);
      if (mark !== undefined && mark.h !== valueHash(op.v)) continue; // A save this tab did not follow changed the key.
      present.push([key, op, this.opTime.get(key) ?? 0]);
      this.ours.set(key, valueHash(op.v));
      this.forgetOp(key);
    }
    const horizon = this.now() - KEEP_MARKS;
    for (const [key, mark] of marks) {
      if (!cells.has(key) && mark.at < horizon) this.removeNative(this.prefix + 's:' + key);
    }
    for (const [key, cell] of cells) {
      if (cell.op !== null || this.unpublished.has(key)) continue;
      // A value that lived only in another tab's memory. That tab saves it or is gone.
      this.removeNative(this.prefix + 'o:' + key);
      this.cells.delete(key);
    }
    this.announceSaved(present);
  }

  /** The block a save would write over `disk`, without changing any state. */
  preview(disk: Block, id: string): Block {
    return this.build(disk, id).block;
  }

  /** Start a save: the block to write over `disk`, and the operations it carries. */
  compose(disk: Block, id: string): { block: Block; written: Map<string, Op> } {
    const { block, ops } = this.build(disk, id);
    const written = new Map<string, Op>();
    this.flightTime.clear();
    for (const [key, op] of ops) {
      written.set(key, { v: op.v, h: op.h });
      this.flightTime.set(key, this.opTime.get(key) ?? 0);
    }
    this.inFlight = written;
    this.composedResolved = [...this.resolved];
    return { block, written };
  }

  /** The save did not happen. */
  abort(): void {
    this.inFlight = null;
  }

  /** Record that `block` is now on disk. */
  commit(block: Block, written: ReadonlyMap<string, Op>): void {
    this.file = new Map(Object.entries(block.data));
    this.rev = block.rev;
    this.id = block.id;
    this.fileConflicts = block.conflicts ?? [];
    this.unknown.clear();
    this.inFlight = null;
    const done: [string, Op, number][] = [];
    for (const [key, op] of written) {
      const saved = valueHash(op.v);
      this.ours.set(key, saved);
      const current = this.ops.get(key);
      // If the key was set again while the save was running, that later operation stays, even
      // when it ends on the same value: its entry is a different one and is cleared by the next save.
      if (current !== undefined && current.v === op.v && this.opTime.get(key) === this.flightTime.get(key)) this.forgetOp(key);
      done.push([key, op, this.flightTime.get(key) ?? 0]);
    }
    for (const key of this.composedResolved) this.resolved.delete(key);
    this.composedResolved = [];
    this.metaDirty = this.resolved.size > 0;
    if (this.adopt) this.stopAdopting();
    this.announceSaved(done);
  }

  /**
   * Settle a conflict by keeping the page's value or taking the other one.
   * Returns what changed for the page, which did not make this change itself.
   */
  resolve(key: string, choice: 'mine' | 'theirs'): Change[] {
    const before = this.snapshot();
    const op = this.ops.get(key);
    const current = this.file.get(key) ?? null;
    const recorded = this.resolved.has(key) ? undefined : this.fileConflicts.find((conflict) => conflict.key === key);
    if (op !== undefined && this.pendingConflicts().some((conflict) => conflict.key === key)) {
      // Found since the last save: the other value is what the file holds.
      if (choice === 'mine') this.restage(key, { v: op.v, h: valueHash(current) }, 'quiet');
      else this.stage(key, current, 'quiet');
    } else if (recorded !== undefined) {
      if (choice === 'theirs') this.stage(key, recorded.value, 'quiet');
    } else {
      return [];
    }
    this.detected.delete(key);
    if (recorded !== undefined) {
      this.resolved.add(key);
      this.metaDirty = true;
    }
    this.onWrite();
    return this.changesSince(before);
  }

  // Other tabs

  /**
   * React to a change another tab made to the browser's storage, as reported
   * by a `storage` event. Returns the changes the page should be told about.
   */
  onNativeChange(nativeKey: string | null, newValue: string | null): Change[] {
    if (nativeKey === null) {
      // The browser's storage was cleared (in Chrome every local file shares it).
      // This tab still has everything in memory: write it back.
      this.ownerWritten = false;
      this.cells.clear();
      for (const [key, op] of this.ops) this.publish(key, op, 'quiet');
      for (const [key, value] of this.local) this.writeNative(this.prefix + 'k:' + key, value, 'quiet');
      return [];
    }
    if (!nativeKey.startsWith(this.prefix)) return [];
    const before = this.snapshot();
    const rest = nativeKey.slice(this.prefix.length);
    if (rest.startsWith('k:')) {
      if (newValue === null) this.local.delete(rest.slice(2));
      else this.local.set(rest.slice(2), newValue);
    } else if (!this.journal) {
      return [];
    } else if (rest.startsWith('o:')) {
      const key = rest.slice(2);
      const now = parseCell(this.read(nativeKey));
      if (now !== null) {
        // The entry as it is now says more than the event, which may be older than this tab's own last write.
        this.take(key, now);
      } else {
        // Gone already. An entry is removed only once its value is in the file, so if this event
        // is later than everything this tab knows about the key, it tells what the file holds, or
        // held a moment ago. That is shown, but never held as a change to write: the note that
        // follows settles it.
        this.cells.delete(key);
        const written = parseCell(newValue);
        if (written !== null && written.op !== null && written.t > (this.stamps.get(key) ?? 0)) {
          this.stamps.set(key, written.t);
          if (written.op.v === null) this.file.delete(key);
          else this.file.set(key, written.op.v);
          this.unknown.add(key);
        }
      }
    } else if (rest === 'n') {
      const note = parseNote(newValue);
      if (note !== null) this.applyNote(note);
    }
    return this.changesSince(before);
  }

  /**
   * Catch up with the browser's storage. Events can be missed while a tab is
   * in the background or frozen, and may still be on their way before a save.
   */
  resync(): Change[] {
    if (!this.journal) return [];
    const before = this.snapshot();
    const { cells, marks } = this.scan();
    const note = parseNote(this.read(this.prefix + 'n'));
    const missed = this.gap || (note !== null && !this.notes.includes(note[3]));
    this.gap = false;
    for (const key of [...this.cells.keys()]) if (!cells.has(key)) this.cells.delete(key);
    for (const [key, cell] of cells) this.take(key, cell);
    if (note !== null && missed) this.applyNote(note);
    for (const [key, op] of [...this.ops]) {
      if (!cells.has(key)) this.orphan(key, op, marks.get(key), missed);
    }
    for (const [key, mark] of marks) this.learn(key, mark);
    this.local.clear();
    this.loadLocal();
    return this.changesSince(before);
  }

  // Internals: views

  private portable(key: string): string | null {
    const op = this.ops.get(key);
    return op !== undefined ? op.v : (this.file.get(key) ?? null);
  }

  private snapshot(): Map<string, string> {
    const all = this.view();
    for (const [key, value] of this.local) all.set(key, value);
    return all;
  }

  private changesSince(before: Map<string, string>): Change[] {
    return diffViews(before, this.snapshot());
  }

  /** Pending operations that would replace a value changed outside this browser. */
  private pendingConflicts(): Conflict[] {
    const known = new Map<string, Op>();
    for (const [key, op] of this.ops) if (!this.unknown.has(key)) known.set(key, op);
    const found = reconcile(this.file, known, '', this.ours).conflicts;
    for (const key of [...this.detected.keys()]) {
      if (!found.some((conflict) => conflict.key === key)) this.detected.delete(key);
    }
    for (const conflict of found) {
      let at = this.detected.get(conflict.key);
      if (at === undefined) {
        at = new Date().toISOString();
        this.detected.set(conflict.key, at);
      }
      conflict.at = at;
    }
    return found;
  }

  private build(disk: Block, id: string): { block: Block; ops: Map<string, Op> } {
    const onDisk = new Map(Object.entries(disk.data));
    const { ops, conflicts } = reconcile(onDisk, this.ops, new Date().toISOString(), this.ours);
    const data = record();
    for (const [key, value] of applyOps(onDisk, ops)) data[key] = value;
    const block: Block = { v: 1, id, rev: disk.rev + 1, data };
    const kept = mergeConflicts(
      (disk.conflicts ?? []).filter((conflict) => !this.resolved.has(conflict.key)),
      conflicts,
    );
    if (kept.length > 0) block.conflicts = kept;
    return { block, ops };
  }

  // Internals: operations

  private putOp(key: string, value: string | null): void {
    const previous = this.ops.get(key);
    const previousTime = this.opTime.get(key);
    const basis = this.basis.get(key);
    let changed: boolean;
    try {
      changed = this.stage(key, value, 'draft');
    } catch (error) {
      // The browser refused the draft (quota). Behave like real storage: the write did not happen.
      if (previous === undefined) this.ops.delete(key);
      else this.ops.set(key, previous);
      if (previousTime === undefined) this.opTime.delete(key);
      else this.opTime.set(key, previousTime);
      if (basis !== undefined) this.basis.set(key, basis);
      throw error;
    }
    if (changed) this.onWrite();
  }

  /** Record a change made by this tab's page. Returns false when there was nothing to record. */
  private stage(key: string, value: string | null, mode: WriteMode): boolean {
    const basis = this.basis.get(key);
    this.basis.delete(key); // From here on the app's writes follow from this one.
    // Nothing to record as far as this tab knows? Another tab's change may not have been
    // announced yet, so look at the storage itself before deciding.
    if (this.settled(key, value) && (!this.peek(key) || this.settled(key, value))) return false;
    const existing = this.ops.get(key);
    // An operation is never withdrawn, even when the value is back to the file's: a save
    // writing the earlier value may be running, in this tab or another.
    this.restage(key, { v: value, h: existing !== undefined ? existing.h : (basis ?? valueHash(this.file.get(key) ?? null)) }, mode);
    return true;
  }

  /** Whether writing `value` to `key` would change nothing this tab knows of. */
  private settled(key: string, value: string | null): boolean {
    const existing = this.ops.get(key);
    if (existing !== undefined) return existing.v === value;
    return (this.file.get(key) ?? null) === value && !this.unknown.has(key) && !this.inFlight?.has(key);
  }

  /** Take in what the storage holds for one key right now. Returns whether anything was new. */
  private peek(key: string): boolean {
    if (!this.journal) return false;
    let news = false;
    const raw = this.read(this.prefix + 'n');
    if (raw !== this.noteRaw) {
      this.noteRaw = raw;
      const note = parseNote(raw);
      if (note !== null && !this.notes.includes(note[3])) {
        this.applyNote(note);
        this.gap = true; // Seen out of turn: the notes before it may have been missed.
        news = true;
      }
    }
    const now = parseCell(this.read(this.prefix + 'o:' + key));
    if (now !== null) return this.take(key, now) || news;
    this.cells.delete(key);
    const mark = parseMark(this.read(this.prefix + 's:' + key));
    const op = this.ops.get(key);
    if (op !== undefined) return this.orphan(key, op, mark, this.gap) || news;
    return (mark !== null && this.learn(key, mark)) || news;
  }

  /**
   * Compare what this tab believes the file holds for a key with the mark the last save of
   * that key left. Returns true when the tab turns out to be behind.
   */
  private learn(key: string, mark: Mark): boolean {
    if (valueHash(this.file.get(key) ?? null) === mark.h) {
      this.ours.set(key, mark.h); // Written by this browser: not a foreign change.
      this.unknown.delete(key);
      return false;
    }
    if (this.unknown.has(key)) return false;
    this.unknown.add(key);
    if (!this.ops.has(key)) this.stale = true;
    return true;
  }

  /**
   * Deal with an operation whose entry is no longer in the browser's storage. Entries are
   * removed only once the file holds their value, so unless the storage was emptied, this
   * value or one set after it was saved. Returns whether the operation was given up.
   */
  private orphan(key: string, op: Op, mark: Mark | null | undefined, missed: boolean): boolean {
    if (this.unpublished.has(key) || this.inFlight?.has(key)) return false; // Those have no entry of their own.
    const saved = mark !== null && mark !== undefined && mark.t >= (this.opTime.get(key) ?? 0);
    if (saved || missed) {
      const exact = saved && mark.h === valueHash(op.v);
      const known = exact || (saved && mark.h === valueHash(this.file.get(key) ?? null));
      if (!known || exact) {
        // Keep showing it, without holding it as a change to write.
        if (op.v === null) this.file.delete(key);
        else this.file.set(key, op.v);
      }
      this.forgetOp(key);
      if (exact) this.ours.set(key, mark.h);
      if (known) {
        this.unknown.delete(key);
      } else {
        this.unknown.add(key); // A value this tab has not seen may have been saved after it.
        this.stale = true;
      }
      return true;
    }
    if ((this.file.get(key) ?? null) === op.v && !this.unknown.has(key)) {
      this.forgetOp(key); // It changed nothing, and a tab that saw that removed the entry.
      return true;
    }
    this.publish(key, op, 'quiet'); // Lost from storage, not saved: put it back.
    return false;
  }

  private restage(key: string, op: Op, mode: WriteMode): void {
    // Later than everything this tab has seen for the key, whatever the clock says.
    const t = Math.max((this.stamps.get(key) ?? 0) + 0.001, this.now());
    this.ops.set(key, op);
    this.opTime.set(key, t);
    this.stamps.set(key, t);
    this.publish(key, op, mode);
  }

  /** Note what an entry holds now. If that is news to this tab, take it in and return true. */
  private take(key: string, cell: Cell): boolean {
    if (sameCell(cell, this.cells.get(key) ?? null)) return false;
    this.cells.set(key, cell);
    const mine = this.ops.get(key);
    if (mine !== undefined && cell.t < (this.opTime.get(key) ?? 0)) {
      // Storage went back in time: a tab that lost track put an older value back. Restore the newer one.
      this.publish(key, mine, 'quiet');
      return false;
    }
    if (cell.t > (this.stamps.get(key) ?? 0)) this.stamps.set(key, cell.t);
    this.adoptCell(key, cell);
    return true;
  }

  /** Take in what another tab wrote. */
  private adoptCell(key: string, cell: Cell): void {
    if (cell.op === null) {
      // Another tab holds a newer value that did not fit in the browser's storage. Whatever this tab has is out of date.
      if (this.ops.has(key)) this.forgetOp(key);
      this.unknown.add(key);
      this.stale = true;
      return;
    }
    const mine = this.ops.get(key);
    if (mine !== undefined && mine.v === cell.op.v && mine.h === cell.op.h) {
      // The same change, made again in another tab. The entry in storage is that later one,
      // and it is the one a save has to clear.
      this.opTime.set(key, cell.t);
      this.unpublished.delete(key);
      return;
    }
    this.ops.set(key, cell.op);
    this.opTime.set(key, cell.t);
    this.unpublished.delete(key);
    this.basis.delete(key);
  }

  private forgetOp(key: string): void {
    this.ops.delete(key);
    this.opTime.delete(key);
    this.unpublished.delete(key);
    this.detected.delete(key);
  }

  /** Another tab reports what the file holds now. */
  private applyNote(note: Note): void {
    const [rev, id, pairs, stamp] = note;
    this.noted(stamp);
    if (rev < this.rev) {
      // Told late about an earlier save. What it wrote may have been replaced since, but an
      // operation set before the value it saved is done with all the same.
      for (const [key, saved, t] of pairs) {
        const op = this.ops.get(key);
        if (op !== undefined && t >= (this.opTime.get(key) ?? 0)) this.orphan(key, op, { h: saved, t, at: 0 }, false);
      }
      return;
    }
    for (const [key, saved, t] of pairs) {
      this.ours.set(key, saved);
      if (t > (this.stamps.get(key) ?? 0)) this.stamps.set(key, t);
      const op = this.ops.get(key);
      const inFlight = this.inFlight?.has(key) === true;
      if (op !== undefined && valueHash(op.v) === saved) {
        // The file holds this operation's value.
        if (op.v === null) this.file.delete(key);
        else this.file.set(key, op.v);
        this.unknown.delete(key);
      } else if (valueHash(this.file.get(key) ?? null) === saved) {
        this.unknown.delete(key);
      } else {
        this.unknown.add(key); // Saved from a value this tab does not hold.
      }
      // The operation is done with if it is the one that was saved, or was set before it. One
      // set later stays, even with the same value: its entry is another one, removed in its turn.
      if (op !== undefined && !inFlight && t >= (this.opTime.get(key) ?? 0)) this.forgetOp(key);
      if (this.unknown.has(key) && !this.ops.has(key)) this.stale = true;
    }
    if (rev > this.rev) {
      if (rev !== this.rev + 1) {
        // A revision in between was written without this tab being told.
        this.stale = true;
        this.gap = true;
      }
      this.rev = rev;
      if (id !== null) this.id = id;
      this.adopt = false;
    }
  }

  // Internals: the browser's storage

  private publish(key: string, op: Op, mode: WriteMode): void {
    if (!this.journal) return;
    const nativeKey = this.prefix + 'o:' + key;
    const t = this.opTime.get(key) as number;
    if (this.writeNative(nativeKey, JSON.stringify([op.v, op.h, t]), mode)) {
      this.unpublished.delete(key);
      this.cells.set(key, { op, t });
    } else {
      // No room for this value. It lives in this tab until the save; other tabs are told that
      // what they hold for the key is out of date, so that none of them saves an older value over it.
      this.unpublished.add(key);
      this.removeNative(nativeKey);
      if (this.writeNative(nativeKey, JSON.stringify([t]), 'quiet')) this.cells.set(key, { op: null, t });
      else this.cells.delete(key);
    }
    this.writeOwner();
  }

  /**
   * Record which values are in the file now: a mark per key for tabs that load or catch up
   * later, a note for the tabs that are open, and then the entries themselves are removed.
   * The note goes before the removals: a tab that finds an entry missing can tell it was saved.
   */
  private announceSaved(done: readonly [string, Op, number][]): void {
    if (!this.journal || done.length === 0) return;
    const at = this.now();
    for (const [key, op, t] of done) this.writeNative(this.prefix + 's:' + key, JSON.stringify([valueHash(op.v), t, at]), 'quiet');
    const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    this.noted(stamp);
    const note: Note = [this.rev, this.id ?? null, done.map(([key, op, t]) => [key, valueHash(op.v), t]), stamp];
    this.writeOwner();
    this.writeNative(this.prefix + 'n', JSON.stringify(note), 'quiet');
    for (const [key, , t] of done) {
      if (this.ops.has(key)) continue; // A newer change is pending: its entry stays.
      const nativeKey = this.prefix + 'o:' + key;
      const cell = parseCell(this.read(nativeKey));
      // Only the very entry that was saved. Another tab may have written since, even the same value again.
      if (cell !== null && cell.t === t) this.removeNative(nativeKey);
      if (cell === null || cell.t === t) this.cells.delete(key);
    }
  }

  private noted(stamp: string): void {
    this.notes.push(stamp);
    if (this.notes.length > 32) this.notes.shift();
  }

  private writeOwner(): void {
    if (this.ownerWritten || this.id === undefined) return;
    this.ownerWritten = this.writeNative(this.prefix + 'i', this.id, 'quiet');
  }

  private stopAdopting(): void {
    this.adopt = false;
    this.writeNative(this.prefix + 'a', '0', 'quiet');
  }

  private loadOps(): void {
    const owner = this.read(this.prefix + 'i');
    const { cells, marks } = this.scan();
    if (owner !== null && owner !== this.id) {
      // The file at this path was replaced by another document. Its drafts are set aside, not applied.
      const kept: Record<string, [string | null, string]> = {};
      for (const [key, cell] of cells) if (cell.op !== null) kept[key] = [cell.op.v, cell.op.h];
      if (Object.keys(kept).length > 0) this.writeNative(this.prefix + 'old', JSON.stringify({ i: owner, o: kept }), 'quiet');
      for (const key of cells.keys()) this.removeNative(this.prefix + 'o:' + key);
      for (const key of marks.keys()) this.removeNative(this.prefix + 's:' + key);
      this.removeNative(this.prefix + 'i');
      this.removeNative(this.prefix + 'n');
      return;
    }
    this.ownerWritten = owner !== null;
    // Nothing is removed here, not even entries the file already holds: another tab may be
    // in the middle of a save that changes the file. Tidying happens under the save lock.
    for (const [key, cell] of cells) this.take(key, cell);
    this.stale = false; // A page that has just loaded is as current as it can be.
    for (const [key, mark] of marks) {
      // A value this browser wrote itself is not a foreign change to the operations still pending.
      if (valueHash(this.file.get(key) ?? null) === mark.h) this.ours.set(key, mark.h);
    }
    const note = parseNote(this.read(this.prefix + 'n'));
    if (note !== null) this.noted(note[3]); // The file was read after that note was written.
  }

  /** The operation entries and the marks left by saves, as the browser's storage holds them now. */
  private scan(): { cells: Map<string, Cell>; marks: Map<string, Mark> } {
    const cells = new Map<string, Cell>();
    const marks = new Map<string, Mark>();
    const native = this.native;
    if (native === null) return { cells, marks };
    const o = this.prefix + 'o:';
    const s = this.prefix + 's:';
    try {
      for (let i = 0; i < native.length; i++) {
        const nativeKey = native.key(i);
        if (nativeKey === null) continue;
        if (nativeKey.startsWith(o)) {
          const cell = parseCell(native.getItem(nativeKey));
          if (cell !== null) cells.set(nativeKey.slice(o.length), cell);
        } else if (nativeKey.startsWith(s)) {
          const mark = parseMark(native.getItem(nativeKey));
          if (mark !== null) marks.set(nativeKey.slice(s.length), mark);
        }
      }
    } catch {
      // Storage is unavailable.
    }
    return { cells, marks };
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
      // Storage is unavailable; device-only keys live in memory.
    }
  }

  private read(nativeKey: string): string | null {
    try {
      return this.native === null ? null : this.native.getItem(nativeKey);
    } catch {
      return null;
    }
  }

  /** Write to the browser's storage and say whether it worked. */
  private writeNative(nativeKey: string, value: string, mode: WriteMode): boolean {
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

function sameCell(a: Cell | null, b: Cell | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.t !== b.t || a.op === null || b.op === null) return a.t === b.t && a.op === b.op;
  return a.op.v === b.op.v && a.op.h === b.op.h;
}

function parseCell(raw: string | null): Cell | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    if (parsed.length === 1 && typeof parsed[0] === 'number') return { op: null, t: parsed[0] };
    const [value, base, t] = parsed as unknown[];
    if (parsed.length !== 3 || (value !== null && typeof value !== 'string') || typeof base !== 'string' || typeof t !== 'number') return null;
    return { op: { v: value, h: base }, t };
  } catch {
    return null;
  }
}

function parseMark(raw: string | null): Mark | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [h, t, at] = parsed as unknown[];
    if (typeof h !== 'string' || typeof t !== 'number' || typeof at !== 'number') return null;
    return { h, t, at };
  } catch {
    return null;
  }
}

function parseNote(raw: string | null): Note | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [rev, id, pairs, stamp] = parsed as unknown[];
    if (typeof rev !== 'number' || (id !== null && typeof id !== 'string') || !Array.isArray(pairs) || typeof stamp !== 'string') return null;
    for (const pair of pairs) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || typeof pair[2] !== 'number') return null;
    }
    return [rev, id, pairs as [string, string, number][], stamp];
  } catch {
    return null;
  }
}
