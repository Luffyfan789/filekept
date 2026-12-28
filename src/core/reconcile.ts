/**
 * Merging pending local changes with the file's current contents.
 *
 * The page keeps two things: the data last read from the file, and a set of
 * pending operations made since. Each operation remembers a hash of the value
 * it replaced. That is enough for a three-way merge without storing a copy of
 * the base: comparing the file's current value with that hash tells whether
 * the other side changed the key too.
 */
import type { Conflict } from './block.ts';
import { valueHash } from './hash.ts';

export interface Op {
  /** The new value. `null` removes the key. */
  v: string | null;
  /** Hash of the value this operation replaced ('' when the key did not exist). */
  h: string;
}

export interface ReconcileResult {
  /** Operations that still need to be written. */
  ops: Map<string, Op>;
  /** Values from the file that lost to a local change. */
  conflicts: Conflict[];
}

export function reconcile(file: ReadonlyMap<string, string>, ops: ReadonlyMap<string, Op>, now: string): ReconcileResult {
  const next = new Map<string, Op>();
  const conflicts: Conflict[] = [];
  for (const [key, op] of ops) {
    const current = file.get(key) ?? null;
    if (current === op.v) continue; // Already in the file.
    const currentHash = valueHash(current);
    if (currentHash === op.h) {
      next.set(key, op); // Only this side changed it.
      continue;
    }
    // Both sides changed it. The local value stays; the other one is recorded.
    conflicts.push({ key, value: current, at: now });
    next.set(key, { v: op.v, h: currentHash });
  }
  return { ops: next, conflicts };
}

/** The data the page sees: the file's data with pending operations applied. */
export function applyOps(file: ReadonlyMap<string, string>, ops: ReadonlyMap<string, Op>): Map<string, string> {
  const out = new Map(file);
  for (const [key, op] of ops) {
    if (op.v === null) out.delete(key);
    else out.set(key, op.v);
  }
  return out;
}

/** Merge conflict lists, keeping the most recent entry per key. */
export function mergeConflicts(existing: readonly Conflict[] | undefined, added: readonly Conflict[]): Conflict[] {
  const byKey = new Map<string, Conflict>();
  for (const conflict of existing ?? []) byKey.set(conflict.key, conflict);
  for (const conflict of added) byKey.set(conflict.key, conflict);
  return [...byKey.values()];
}

/** Keys whose value differs between two views, with both values. */
export function diffViews(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): { key: string; oldValue: string | null; newValue: string | null }[] {
  const changes: { key: string; oldValue: string | null; newValue: string | null }[] = [];
  for (const [key, value] of after) {
    const old = before.get(key) ?? null;
    if (old !== value) changes.push({ key, oldValue: old, newValue: value });
  }
  for (const [key, value] of before) {
    if (!after.has(key)) changes.push({ key, oldValue: value, newValue: null });
  }
  return changes;
}
