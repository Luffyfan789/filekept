/**
 * Merging pending local changes with the file's current contents.
 *
 * The page keeps two things: the data last read from the file, and a set of
 * pending operations made since. Each operation remembers a hash of the value
 * it was based on. That is enough for a three-way merge without storing a
 * copy of the base: comparing the file's current value with that hash tells
 * whether the other side changed the key too.
 */
import type { Conflict } from './block.ts';
import { valueHash } from './hash.ts';

export interface Op {
  /** The new value. `null` removes the key. */
  v: string | null;
  /** Hash of the value this operation was based on ('' when the key did not exist). */
  h: string;
}

export interface ReconcileResult {
  /** Operations that still need to be written. */
  ops: Map<string, Op>;
  /** Values from the file that lose to a local change. */
  conflicts: Conflict[];
}

/**
 * Compare pending operations with what a file holds now.
 *
 * - The file already has the operation's value: the operation is dropped.
 * - The file still has the value the operation was based on: nothing else changed it.
 * - The file's value was written by this same browser (`ours` holds its hash): the
 *   operation is a later change in the same stream of edits, not a competing one.
 * - Otherwise both sides changed the key: the operation is kept (applying it means
 *   our value wins) and the file's value is reported as a conflict.
 *
 * Operations are returned unchanged, so the same conflict is reported on
 * every pass until the operation is saved or its base is updated by a decision.
 */
export function reconcile(
  file: ReadonlyMap<string, string>,
  ops: ReadonlyMap<string, Op>,
  now: string,
  ours?: ReadonlyMap<string, string>,
): ReconcileResult {
  const next = new Map<string, Op>();
  const conflicts: Conflict[] = [];
  for (const [key, op] of ops) {
    const current = file.get(key) ?? null;
    if (current === op.v) continue; // Already in the file.
    next.set(key, op);
    const held = valueHash(current);
    if (held !== op.h && ours?.get(key) !== held) conflicts.push({ key, value: current, at: now });
  }
  return { ops: next, conflicts };
}

/** The data with the operations applied. */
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
