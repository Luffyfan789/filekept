import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hash, valueHash } from '../../src/core/hash.ts';
import { applyOps, diffViews, mergeConflicts, reconcile, type Op } from '../../src/core/reconcile.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const file = (data: Record<string, string>): Map<string, string> => new Map(Object.entries(data));
/** A pending change made when the file held `base` for that key. */
const op = (value: string | null, base: string | null): Op => ({ v: value, h: valueHash(base) });

test('a change to a key nobody else touched is kept', () => {
  const result = reconcile(file({ a: '1' }), new Map([['a', op('2', '1')]]), NOW);
  assert.deepEqual([...result.ops], [['a', op('2', '1')]]);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual([...applyOps(file({ a: '1' }), result.ops)], [['a', '2']]);
});

test('a change that is already in the file is dropped', () => {
  const result = reconcile(file({ a: '2' }), new Map([['a', op('2', '1')]]), NOW);
  assert.equal(result.ops.size, 0);
  assert.deepEqual(result.conflicts, []);
});

test('changes to different keys merge without conflict', () => {
  const disk = file({ a: '1', b: 'theirs' });
  const result = reconcile(disk, new Map([['a', op('mine', '1')]]), NOW);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(Object.fromEntries(applyOps(disk, result.ops)), { a: 'mine', b: 'theirs' });
});

test('when both sides changed a key, ours is kept and theirs is recorded', () => {
  const disk = file({ a: 'theirs' });
  const result = reconcile(disk, new Map([['a', op('mine', 'base')]]), NOW);
  assert.deepEqual(result.conflicts, [{ key: 'a', value: 'theirs', at: NOW }]);
  assert.deepEqual(Object.fromEntries(applyOps(disk, result.ops)), { a: 'mine' });
  // Operations are not rewritten: the conflict is reported until the change is saved or settled.
  assert.deepEqual(reconcile(disk, result.ops, NOW).conflicts, [{ key: 'a', value: 'theirs', at: NOW }]);
});

test('a value this browser wrote into the file itself is not a competing change', () => {
  const disk = file({ text: 'ab' });
  // "abc" was typed while "ab" was being saved: it is based on "a", and the file now holds "ab".
  const ops = new Map([['text', op('abc', 'a')]]);
  assert.equal(reconcile(disk, ops, NOW).conflicts.length, 1, 'without knowing who wrote "ab"');
  const result = reconcile(disk, ops, NOW, new Map([['text', valueHash('ab')]]));
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(Object.fromEntries(applyOps(disk, result.ops)), { text: 'abc' });
  // Once something else replaced what this browser wrote, it is a conflict again.
  assert.equal(reconcile(file({ text: 'other' }), ops, NOW, new Map([['text', valueHash('ab')]])).conflicts.length, 1);
});

test('deletions follow the same rules', () => {
  assert.equal(reconcile(file({}), new Map([['a', op(null, '1')]]), NOW).ops.size, 0, 'already deleted');
  const kept = reconcile(file({ a: '1' }), new Map([['a', op(null, '1')]]), NOW);
  assert.deepEqual([...applyOps(file({ a: '1' }), kept.ops)], []);
  const conflict = reconcile(file({ a: 'changed' }), new Map([['a', op(null, '1')]]), NOW);
  assert.deepEqual(conflict.conflicts, [{ key: 'a', value: 'changed', at: NOW }]);
  const revived = reconcile(file({}), new Map([['a', op('mine', 'old')]]), NOW);
  assert.deepEqual(revived.conflicts, [{ key: 'a', value: null, at: NOW }], 'they deleted what we edited');
});

test('a new key on both sides with different values is a conflict', () => {
  const result = reconcile(file({ a: 'theirs' }), new Map([['a', op('mine', null)]]), NOW);
  assert.deepEqual(result.conflicts, [{ key: 'a', value: 'theirs', at: NOW }]);
});

test('reconciling never loses a pending value (random check)', () => {
  let seed = 7;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const keys = ['a', 'b', 'c', 'd'];
  const value = (): string | null => (random(4) === 0 ? null : 'v' + random(3));
  for (let round = 0; round < 2000; round++) {
    const disk = new Map<string, string>();
    for (const key of keys) {
      const v = value();
      if (v !== null) disk.set(key, v);
    }
    const ops = new Map<string, Op>();
    for (const key of keys) if (random(2) === 0) ops.set(key, op(value(), value()));
    const result = reconcile(disk, ops, NOW);
    const view = applyOps(disk, result.ops);
    for (const [key, pending] of ops) assert.equal(view.get(key) ?? null, pending.v, 'our value wins for ' + key);
    for (const key of keys) if (!ops.has(key)) assert.equal(view.get(key), disk.get(key), 'untouched key ' + key);
    for (const conflict of result.conflicts) assert.equal(conflict.value, disk.get(conflict.key) ?? null);
    assert.deepEqual(reconcile(disk, result.ops, NOW), result, 'a second pass changes nothing');
  }
});

test('conflicts keep the latest entry per key', () => {
  const merged = mergeConflicts([{ key: 'a', value: '1', at: 'x' }, { key: 'b', value: '2', at: 'x' }], [{ key: 'a', value: '3', at: 'y' }]);
  assert.deepEqual(merged.find((conflict) => conflict.key === 'a'), { key: 'a', value: '3', at: 'y' });
  assert.equal(merged.length, 2);
  assert.deepEqual(mergeConflicts(undefined, []), []);
});

test('diffViews lists what changed between two views', () => {
  const changes = diffViews(file({ a: '1', b: '2', c: '3' }), file({ a: '1', b: 'x', d: '4' }));
  assert.deepEqual(changes.sort((x, y) => x.key.localeCompare(y.key)), [
    { key: 'b', oldValue: '2', newValue: 'x' },
    { key: 'c', oldValue: '3', newValue: null },
    { key: 'd', oldValue: null, newValue: '4' },
  ]);
});

test('hashes are stable, and a missing value differs from an empty one', () => {
  assert.equal(hash('hello'), hash('hello'));
  assert.notEqual(hash('hello'), hash('hellp'));
  assert.notEqual(valueHash(null), valueHash(''));
  assert.match(hash('x'), /^[0-9a-z]+$/);
});
