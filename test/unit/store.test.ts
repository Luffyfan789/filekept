/**
 * The store with several tabs, saves in progress and changes made outside the
 * browser. Every scenario here is a way data was, or could be, lost.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Machine, dataOf, type PendingSave, type Tab } from '../support/tabs.ts';

/** Deliver every event, then let linked tabs save until nothing is pending. */
function quiesce(machine: Machine): void {
  machine.settle();
  for (let round = 0; round < 20; round++) {
    let wrote = false;
    for (const tab of machine.tabs) {
      if (tab.closed || !tab.linked) continue;
      wrote = tab.save() || wrote;
      machine.settle();
    }
    if (!wrote && machine.tabs.every((tab) => tab.closed || !tab.linked || !tab.store.dirty)) return;
  }
  throw new Error('saving never settles');
}

// Saves in progress

test('a change made in another tab while a save commits is not dropped', () => {
  const machine = new Machine();
  const a = machine.open({ linked: true });
  const b = machine.open();
  b.set('x', '1');
  machine.settle();
  const save = a.begin() as PendingSave;
  b.set('y', '2'); // While the file is being written.
  a.finish(save);
  machine.settle();
  assert.deepEqual(b.view(), { x: '1', y: '2' }, 'the tab that made the change still shows it');
  assert.equal(b.store.ops.has('y'), true, 'and still holds it as pending');
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { x: '1', y: '2' });
  assert.equal(b.store.dirty, false);
});

test('a change made while the saving tab has not yet heard of it survives the commit', () => {
  const machine = new Machine();
  const a = machine.open({ linked: true });
  const b = machine.open();
  b.set('x', '1');
  machine.settle();
  const save = a.begin() as PendingSave;
  b.set('x', '2'); // Its event is still on the way when the save commits.
  a.finish(save);
  assert.deepEqual(machine.entries(':o:x').map(([, value]) => JSON.parse(value)[0]), ['2'], 'the newer entry is left alone');
  machine.settle();
  assert.equal(b.get('x'), '2');
  assert.equal(a.get('x'), '2');
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { x: '2' });
  assert.equal(machine.disk.conflicts, undefined, 'two edits from the same browser are not a conflict');
});

test('setting a key back to its old value while the new one is being written is saved too', () => {
  const machine = new Machine({ k: 'old' });
  const a = machine.open({ linked: true });
  a.set('k', 'new');
  const save = a.begin() as PendingSave;
  a.set('k', 'old');
  a.finish(save);
  assert.equal(machine.disk.data.k, 'new');
  assert.equal(a.get('k'), 'old');
  assert.equal(a.store.dirty, true, 'the way back is still to be written');
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { k: 'old' });
  assert.equal(machine.disk.conflicts, undefined);
});

test('removing a key while it is being added, and clearing during a save, reach the file', () => {
  const machine = new Machine({ keep: '1' });
  const a = machine.open({ linked: true });
  a.set('fresh', 'v');
  let save = a.begin() as PendingSave;
  a.remove('fresh');
  a.finish(save);
  assert.equal(machine.disk.data.fresh, 'v');
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { keep: '1' });

  a.set('more', 'v');
  save = a.begin() as PendingSave;
  a.store.clear();
  a.finish(save);
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), {});
});

test('another tab going back to the old value during a save is saved too', () => {
  const machine = new Machine({ k: 'old' });
  const a = machine.open({ linked: true });
  const b = machine.open();
  b.set('k', 'new');
  machine.settle();
  const save = a.begin() as PendingSave;
  b.set('k', 'old');
  machine.settle();
  a.finish(save);
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { k: 'old' });
  assert.equal(b.get('k'), 'old');
  assert.equal(a.get('k'), 'old');
});

test('a reload between two saves of the same key does not invent a conflict', () => {
  const machine = new Machine({ text: 'a' });
  const a = machine.open({ linked: true });
  a.set('text', 'ab');
  const save = a.begin() as PendingSave;
  a.set('text', 'abc');
  a.finish(save);
  a.reload(); // The tab is closed before the second save. The entry still names the first base.
  assert.equal(a.get('text'), 'abc');
  assert.deepEqual(a.store.conflicts, []);
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { text: 'abc' });
  assert.equal(machine.disk.conflicts, undefined);
});

test('the marks a save leaves are removed once they can no longer matter', () => {
  const machine = new Machine({ k: '0', other: '0' });
  const a = machine.open({ linked: true });
  a.set('k', '1');
  a.set('other', '1');
  a.save();
  assert.equal(machine.entries(':s:').length, 2, 'one mark per key written');
  a.set('k', '2'); // Pending again: the mark for this key has to stay.
  machine.clock += 120_000;
  machine.edit('unrelated', 'x');
  const save = a.begin() as PendingSave;
  assert.deepEqual(machine.entries(':s:').map(([key]) => key.slice(key.indexOf(':s:') + 3)), ['k']);
  a.finish(save);
  machine.clock += 120_000;
  machine.edit('k', 'replaced elsewhere');
  a.save();
  assert.deepEqual(machine.entries(':s:'), []);
});

// Notes between tabs

test('an unlinked tab keeps its saved change when other tabs write notes after the save', () => {
  const machine = new Machine();
  const a = machine.open({ linked: true });
  const b = machine.open({ linked: true });
  const c = machine.open();
  c.set('k', 'v');
  machine.settle();
  assert.equal(a.save(), true);
  b.save(); // Reads the file, finds its copy of the change already there.
  machine.settle();
  assert.equal(c.get('k'), 'v', 'the tab that made the change still shows it');
  assert.equal(c.store.dirty, false);
  assert.equal(c.store.file.get('k'), 'v');
  assert.deepEqual(machine.entries(':o:'), []);
});

test('tabs learn of a save in any order of events', () => {
  for (const order of ['events-first', 'focus-first'] as const) {
    const machine = new Machine({ k: '0' });
    const a = machine.open({ linked: true });
    const b = machine.open();
    b.set('k', '1');
    machine.settle();
    a.save();
    if (order === 'focus-first') b.focus(); // Looked at before the events arrive.
    machine.settle();
    b.focus();
    assert.equal(b.get('k'), '1', order);
    assert.equal(b.store.dirty, false, order);
    assert.equal(b.store.rev, machine.disk.rev, order);
  }
});

test('a tab that missed several saves does not bring an old value back', () => {
  const machine = new Machine({ k: '0' });
  const a = machine.open({ linked: true });
  const b = machine.open();
  b.set('k', '1');
  machine.settle();
  b.queue.length = 0;
  // From here the second tab is frozen: it receives nothing.
  a.set('k', '2');
  a.save();
  a.set('other', 'x');
  a.save();
  b.queue.length = 0;
  b.focus(); // Back, with events lost.
  assert.equal(b.store.ops.has('k'), false, 'its old operation is not held as pending');
  assert.equal(b.store.stale, true);
  assert.deepEqual(machine.entries(':o:'), [], 'and is not written back for others to save');
  quiesce(machine);
  assert.equal(machine.disk.data.k, '2');
});

// Changes made outside the browser

test('a draft and a change made elsewhere to the same key is a conflict that survives reloads', () => {
  const machine = new Machine({ k: 'base', other: '1' });
  const a = machine.open();
  a.set('k', 'mine');
  machine.edit('k', 'theirs');
  for (let visit = 1; visit <= 3; visit++) {
    a.reload();
    assert.equal(a.get('k'), 'mine', 'visit ' + visit);
    assert.deepEqual(
      a.store.conflicts.map(({ key, value }) => ({ key, value })),
      [{ key: 'k', value: 'theirs' }],
      'visit ' + visit,
    );
  }
  a.linked = true;
  a.reload();
  quiesce(machine);
  assert.equal(machine.disk.data.k, 'mine');
  assert.deepEqual(machine.disk.conflicts?.map(({ key, value }) => ({ key, value })), [{ key: 'k', value: 'theirs' }], 'the other value is kept in the file');
});

test('writing a whole value from what the app read before the file changed is a conflict, not a silent overwrite', () => {
  const machine = new Machine({ todos: '["one"]' });
  const a = machine.open({ linked: true });
  assert.equal(a.get('todos'), '["one"]'); // The app reads at start and keeps the list in memory.
  machine.edit('todos', '["one","two","three"]'); // Edited on another device.
  assert.equal(a.save(), false, 'nothing to write: the tab only takes the change in');
  assert.deepEqual(a.seen, [{ key: 'todos', oldValue: '["one"]', newValue: '["one","two","three"]' }]);
  a.set('todos', '["one","four"]'); // The app writes its list without reading again.
  assert.deepEqual(
    a.store.conflicts.map(({ key, value }) => ({ key, value })),
    [{ key: 'todos', value: '["one","two","three"]' }],
  );
  quiesce(machine);
  assert.equal(machine.disk.data.todos, '["one","four"]');
  assert.equal(machine.disk.conflicts?.[0]?.value, '["one","two","three"]', 'the three todos are still in the file');
});

test('an app that reads again before writing does not get a conflict', () => {
  const machine = new Machine({ count: '1' });
  const a = machine.open({ linked: true });
  a.get('count');
  machine.edit('count', '5');
  a.save();
  a.set('count', String(Number(a.get('count')) + 1));
  assert.deepEqual(a.store.conflicts, []);
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { count: '6' });
  assert.equal(machine.disk.conflicts, undefined);
});

test('changes to different keys from inside and outside the browser merge', () => {
  const machine = new Machine({ a: '1', b: '1' });
  const tab = machine.open({ linked: true });
  tab.set('a', '2');
  machine.edit('b', '2');
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { a: '2', b: '2' });
  assert.equal(machine.disk.conflicts, undefined);
  assert.equal(tab.get('b'), '2');
});

test('an unlinked tab that never saw an outside change cannot silently replace it', () => {
  const machine = new Machine({ k: 'base' });
  const a = machine.open({ linked: true });
  const b = machine.open();
  machine.edit('k', 'theirs');
  a.save(); // The linked tab takes the change in. The other tab cannot read the file.
  machine.settle();
  b.set('k', 'mine');
  quiesce(machine);
  assert.equal(machine.disk.data.k, 'mine');
  assert.deepEqual(machine.disk.conflicts?.map(({ key, value }) => ({ key, value })), [{ key: 'k', value: 'theirs' }]);
});

// Settling conflicts

function conflicted(): Machine {
  return new Machine(
    { k1: 'mine1', k2: 'mine2' },
    { rev: 4, id: 'doc-1', conflicts: [{ key: 'k1', value: 'theirs1', at: '2026-01-01T00:00:00.000Z' }, { key: 'k2', value: 'theirs2', at: '2026-01-01T00:00:00.000Z' }] },
  );
}

test('a settled conflict is not written back by another tab', () => {
  const machine = conflicted();
  const a = machine.open({ linked: true });
  const b = machine.open({ linked: true });
  a.store.resolve('k1', 'mine');
  a.store.resolve('k2', 'theirs');
  quiesce(machine);
  assert.equal(machine.disk.conflicts, undefined);
  assert.deepEqual(dataOf(machine.disk), { k1: 'mine1', k2: 'theirs2' });
  b.set('unrelated', '1'); // This tab still has the old list in memory.
  quiesce(machine);
  assert.equal(machine.disk.conflicts, undefined);
  assert.deepEqual(b.store.conflicts, []);
});

test('a conflict settled while a save is running is written by the next save', () => {
  const machine = conflicted();
  const a = machine.open({ linked: true });
  a.store.resolve('k1', 'mine');
  const save = a.begin() as PendingSave;
  a.store.resolve('k2', 'mine');
  a.finish(save);
  assert.deepEqual(machine.disk.conflicts?.map((conflict) => conflict.key), ['k2']);
  assert.equal(a.store.dirty, true);
  quiesce(machine);
  assert.equal(machine.disk.conflicts, undefined);
});

test('taking the other value tells the page, and a download honours the choice', () => {
  const machine = conflicted();
  const a = machine.open();
  const changes = a.store.resolve('k1', 'theirs');
  assert.deepEqual(changes, [{ key: 'k1', oldValue: 'mine1', newValue: 'theirs1' }]);
  const copy = a.store.preview(machine.disk, 'doc-1');
  assert.equal(copy.data.k1, 'theirs1');
  assert.deepEqual(copy.conflicts?.map((conflict) => conflict.key), ['k2']);
  assert.deepEqual(a.store.conflicts.map((conflict) => conflict.key), ['k2'], 'building a copy changes nothing');
});

test('an unsaved conflict can be settled either way before saving', () => {
  for (const choice of ['mine', 'theirs'] as const) {
    const machine = new Machine({ k: 'base' });
    const a = machine.open();
    a.set('k', 'mine');
    machine.edit('k', 'theirs');
    a.linked = true;
    a.reload();
    assert.equal(a.store.conflicts.length, 1, choice);
    a.store.resolve('k', choice);
    assert.deepEqual(a.store.conflicts, [], choice);
    quiesce(machine);
    assert.equal(machine.disk.data.k, choice, choice);
    assert.equal(machine.disk.conflicts, undefined, choice);
  }
});

// The browser's storage

test('writing the value a key already has records nothing', () => {
  const machine = new Machine({ k: 'v' });
  const a = machine.open({ linked: true });
  a.set('k', 'v');
  a.remove('absent');
  assert.equal(a.writes, 0);
  assert.equal(a.store.dirty, false);
  assert.deepEqual(machine.entries(':o:'), []);
  a.set('k', 'w');
  a.set('k', 'w');
  assert.equal(a.writes, 1);
});

test('when the browser is full and no file is linked, the write fails as it would in real storage', () => {
  const machine = new Machine({ k: 'v' });
  const a = machine.open();
  a.set('small', '1');
  machine.quota = 600;
  assert.throws(() => a.set('k', 'x'.repeat(2000)), { name: 'QuotaExceededError' });
  assert.equal(a.get('k'), 'v', 'the key keeps its value');
  assert.equal(a.get('small'), '1');
  assert.throws(() => a.set('small', 'y'.repeat(2000)), { name: 'QuotaExceededError' });
  assert.equal(a.get('small'), '1', 'an earlier draft is not replaced by the failed one');
});

test('a value too large for the browser is saved from the tab that holds it, and no other tab saves an older one over it', () => {
  const machine = new Machine({ doc: 'v0' });
  const a = machine.open({ linked: true });
  const b = machine.open({ linked: true });
  a.set('doc', 'v1');
  machine.settle();
  assert.equal(b.get('doc'), 'v1');
  machine.quota = 600;
  const big = 'x'.repeat(2000);
  a.set('doc', big); // Does not fit in the browser's storage. The linked file will receive it.
  assert.equal(a.get('doc'), big);
  machine.settle();
  assert.equal(b.store.ops.has('doc'), false, 'the other tab no longer holds the older value as pending');
  assert.equal(b.save(), false, 'so it has nothing to write');
  assert.equal(machine.disk.data.doc, 'v0');
  assert.equal(a.save(), true);
  machine.settle();
  assert.equal(machine.disk.data.doc, big);
  quiesce(machine);
  assert.equal(machine.disk.data.doc, big);
  assert.equal(b.get('doc'), big);
});

test('drafts made for another document at the same path are set aside, not applied', () => {
  const machine = new Machine({ k: 'v' }, { id: 'doc-A', rev: 3 });
  const a = machine.open();
  a.set('k', 'draft for A');
  machine.disk = { v: 1, id: 'doc-B', rev: 1, data: { k: 'B' } }; // Another file was moved to this path.
  a.reload();
  assert.equal(a.get('k'), 'B');
  assert.equal(a.store.dirty, false);
  assert.deepEqual(machine.entries(':o:'), []);
  const [aside] = machine.entries(':old');
  assert.ok(aside, 'the drafts are kept, out of the way');
  assert.deepEqual(JSON.parse(aside[1]), { i: 'doc-A', o: { k: ['draft for A', a.store.prefix && JSON.parse(aside[1]).o.k[1]] } });
});

test('a page whose data block is damaged does not touch the drafts kept for the real data', () => {
  const machine = new Machine({ k: 'v' }, { id: 'doc-A', rev: 3 });
  const a = machine.open();
  a.set('k', 'draft');
  a.set('gone', 'x');
  const before = JSON.stringify([...machine.items]);
  // The same file, opened once while its block cannot be read: the runtime starts from nothing.
  machine.disk = { v: 1, rev: 0, data: {} };
  const broken = machine.open({ journal: false, adopt: true });
  broken.set('k', 'written while broken');
  broken.store.clear();
  broken.focus();
  assert.equal(JSON.stringify([...machine.items]), before);
  machine.disk = { v: 1, id: 'doc-A', rev: 3, data: { k: 'v' } }; // Repaired.
  a.reload();
  assert.deepEqual(a.view(), { gone: 'x', k: 'draft' });
});

test('device-only keys stay in the browser and are shared between tabs', () => {
  const machine = new Machine({ title: 't' });
  const a = machine.open({ linked: true, local: ['session.*'] });
  const b = machine.open({ local: ['session.*'] });
  a.set('session.user', 'ada');
  a.set('api_token', 'abc');
  machine.settle();
  assert.equal(b.get('session.user'), 'ada');
  assert.equal(b.get('api_token'), 'abc');
  assert.equal(a.store.dirty, false);
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { title: 't' });
  a.reload();
  assert.equal(a.get('api_token'), 'abc');
});

test('storage cleared by another page is written back by a tab that still has the changes', () => {
  const machine = new Machine({ k: 'v' });
  const a = machine.open({ local: ['mine'] });
  a.set('k', 'draft');
  a.set('mine', 'here');
  machine.items.clear();
  a.queue.push({ key: null, newValue: null });
  a.deliver();
  a.reload();
  assert.equal(a.get('k'), 'draft');
  assert.equal(a.get('mine'), 'here');
});

// Many interleavings

// Tabs that are behind

test('a tab that is behind writes over a value this browser saved without it becoming a conflict', () => {
  const machine = new Machine();
  const saver = machine.open({ linked: true });
  const writer = machine.open();
  const behind = machine.open();
  writer.set('c', '1');
  saver.save();
  writer.set('other', 'x');
  saver.save(); // The note about `c` is replaced by this one.
  saver.reload();
  behind.set('c', '2'); // It has heard of nothing: for this tab the key was never there.
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { c: '2', other: 'x' });
  assert.equal(machine.disk.conflicts, undefined, 'both values came from this browser');
});

test('removing a key in a tab that has not heard it was added still removes it', () => {
  const machine = new Machine();
  const saver = machine.open({ linked: true });
  const writer = machine.open();
  const behind = machine.open();
  writer.set('c', '1');
  saver.save();
  writer.set('other', 'x');
  saver.save();
  behind.remove('c'); // Nothing to remove as far as this tab knows.
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { other: 'x' });
  assert.equal(machine.disk.conflicts, undefined);
});

test('a tab that was away does not put back a draft that later, saved changes replaced', () => {
  const machine = new Machine({ a: '0' });
  const saver = machine.open({ linked: true });
  const away = machine.open();
  const other = machine.open();
  away.set('a', 'old draft');
  other.set('a', 'newer');
  other.remove('a');
  saver.save();
  other.set('unrelated', 'x');
  saver.save();
  away.remove('nothing'); // A write that changes nothing makes the tab look at the latest note only.
  away.focus();
  assert.deepEqual(machine.entries(':o:a'), [], 'the old draft is not put back');
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { unrelated: 'x' });
  assert.equal(away.get('a'), null);
  assert.equal(away.store.dirty, false);
});

test('a tab that was away for long does not put back a draft that was saved meanwhile', () => {
  // Two ways of coming back: the page writes before anything else and so looks at the latest
  // note itself, or the tab lost the events of the earlier saves and receives the latest only.
  for (const lostEvents of [false, true]) {
    const machine = new Machine({ a: '0' });
    const saver = machine.open({ linked: true });
    const away = machine.open();
    const other = machine.open();
    away.set('a', 'draft');
    saver.save();
    other.set('a', 'newer');
    saver.save();
    machine.clock += 120_000; // Long enough for the marks of those saves to be cleared away.
    if (lostEvents) away.queue.length = 0;
    other.set('unrelated', 'x');
    saver.save();
    assert.deepEqual(machine.entries(':s:a'), [], 'the mark is gone');
    if (lostEvents) away.deliver();
    else away.remove('nothing');
    away.focus();
    assert.deepEqual(machine.entries(':o:a'), [], 'the draft is not put back');
    quiesce(machine);
    assert.equal(machine.disk.data.a, 'newer');
  }
});

test('a tab that was away does not put back a draft that another tab took back', () => {
  const machine = new Machine({ a: '0' });
  const saver = machine.open({ linked: true });
  const away = machine.open();
  away.set('a', 'draft');
  saver.focus();
  saver.set('a', '0'); // Taken back. The file holds this already: it is announced, and nothing is written.
  saver.save();
  assert.equal(machine.disk.rev, 0);
  away.queue.length = 0; // Frozen in the background, the tab lost these events.
  machine.clock += 120_000;
  saver.set('unrelated', 'x');
  saver.save();
  away.remove('nothing'); // Its page writes first, which looks at the latest note only.
  away.focus();
  assert.deepEqual(machine.entries(':o:a'), [], 'the draft is not put back');
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), { a: '0', unrelated: 'x' });
});

test('two tabs writing the same key at the same instant end on one value', () => {
  const machine = new Machine({ k: '0' });
  const linked = machine.open({ linked: true });
  const a = machine.open();
  const b = machine.open();
  a.set('k', 'from a');
  machine.clock -= 1; // The same millisecond, and neither has heard of the other.
  b.set('k', 'from b');
  quiesce(machine);
  assert.equal(a.get('k'), b.get('k'));
  assert.equal(machine.disk.data.k, a.get('k'));
  assert.equal(linked.get('k'), a.get('k'));
  assert.equal(machine.disk.conflicts, undefined);
});

test('a draft entry that vanishes without a save is put back by the tab that holds it', () => {
  const machine = new Machine({ k: '0' });
  const tab = machine.open();
  tab.set('k', '1');
  for (const [nativeKey] of machine.entries(':o:k')) machine.items.delete(nativeKey);
  tab.focus();
  assert.equal(machine.entries(':o:k').length, 1);
  tab.reload();
  assert.equal(tab.get('k'), '1');
});

test('a second linked tab that missed the note still knows which values this browser saved', () => {
  const machine = new Machine();
  const first = machine.open({ linked: true });
  const second = machine.open({ linked: true });
  const writer = machine.open();
  const behind = machine.open();
  writer.set('c', '1');
  first.save();
  writer.set('other', 'x');
  first.save(); // The note about `c` is replaced by this one.
  behind.set('c', '2');
  second.save(); // It has received none of the events.
  assert.deepEqual(dataOf(machine.disk), { c: '2', other: 'x' });
  assert.equal(machine.disk.conflicts, undefined);
});

test('a draft that an outside change already made true is cleared in one pass', () => {
  const machine = new Machine({ b: '0' });
  const linked = machine.open({ linked: true });
  const other = machine.open();
  linked.set('b', '1');
  linked.save();
  linked.remove('b');
  machine.edit('b', null); // Another program removed it as well.
  linked.save(); // Nothing to write: the draft is dropped, and the other tabs are told.
  machine.settle();
  assert.deepEqual(machine.entries(':o:'), []);
  assert.equal(other.get('b'), null);
  assert.equal(other.store.dirty, false);
});

test('a key set and set back while a save is running leaves no entry behind', () => {
  const machine = new Machine({ a: '0' });
  const tab = machine.open({ linked: true });
  tab.remove('a');
  const save = tab.begin() as PendingSave;
  tab.set('a', 'again');
  tab.remove('a'); // The value being written, but a later change with an entry of its own.
  tab.finish(save);
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), {});
  assert.deepEqual(machine.entries(':o:'), []);
  assert.equal(tab.store.dirty, false);
});

test('the same change made in two tabs is saved once and leaves nothing behind', () => {
  const machine = new Machine({ b: '0' });
  const a = machine.open({ linked: true });
  const b = machine.open();
  a.remove('b');
  b.remove('b'); // Before hearing of the first one.
  quiesce(machine);
  assert.deepEqual(dataOf(machine.disk), {});
  assert.deepEqual(machine.entries(':o:'), []);
  machine.edit('b', 'set elsewhere');
  b.reload();
  a.save();
  assert.equal(b.get('b'), 'set elsewhere', 'no leftover removal is applied to the new value');
  assert.deepEqual(dataOf(machine.disk), { b: 'set elsewhere' });
  assert.equal(machine.disk.conflicts, undefined);
});

test('hearing of an earlier save after a later one still settles the change it covered', () => {
  const machine = new Machine({ other: '0' });
  const saver = machine.open({ linked: true });
  const tab = machine.open();
  tab.set('c', 'draft');
  saver.focus();
  saver.remove('c'); // The file never had the key: this is announced, not written.
  saver.set('other', '1');
  saver.save();
  tab.remove('nothing'); // Looks at the latest note, before the events about the earlier one arrive.
  machine.settle();
  assert.equal(tab.get('c'), null);
  assert.equal(tab.store.dirty, false);
  tab.focus();
  assert.deepEqual(machine.entries(':o:'), [], 'and the draft is not put back');
});

interface KeyState {
  /** Value of the latest write made through a tab. */
  user?: string | null;
  /** Value of the latest change made outside the browser. */
  outside?: string | null;
  /** 'must': the user's value has to be the final one. 'maybe': an outside change came after it was in the file. */
  mode: 'none' | 'must' | 'maybe';
  /** Whether an outside change ever touched the key. */
  edited: boolean;
}

test('no write is lost and no conflict is invented, whatever the order of events (random runs)', () => {
  // FILEKEPT_RANDOM_SEED and FILEKEPT_RANDOM_RUNS widen the search when working on the store.
  let seed = Number(process.env.FILEKEPT_RANDOM_SEED ?? 20261228);
  const runs = Number(process.env.FILEKEPT_RANDOM_RUNS ?? 3000);
  const random = (n: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const keys = ['a', 'b', 'c'];
  for (let run = 0; run < runs; run++) {
    const trace: string[] = [];
    const machine = new Machine({ a: 'a0', b: 'b0' });
    const tabs: Tab[] = [machine.open({ linked: true }), machine.open({ linked: random(2) === 0 }), machine.open()];
    const state = new Map<string, KeyState>(keys.map((key) => [key, { mode: 'none', edited: false }]));
    let pending: PendingSave | null = null;
    let counter = 0;
    const fail = (message: string): never => {
      throw new Error(`run ${run}: ${message}\n${trace.join('\n')}`);
    };
    const steps = 10 + random(50);
    for (let step = 0; step < steps; step++) {
      const tab = tabs[random(tabs.length)] as Tab;
      const index = tabs.indexOf(tab);
      const key = keys[random(keys.length)] as string;
      const entry = state.get(key) as KeyState;
      switch (random(10)) {
        case 0:
        case 1:
        case 2: {
          const value = random(5) === 0 ? null : `${key}${++counter}`;
          trace.push(`tab${index} ${value === null ? 'remove' : 'set'} ${key} ${value ?? ''}`);
          if (value === null) tab.remove(key);
          else tab.set(key, value);
          if (tab.get(key) !== value) fail(`tab${index} does not read back its own write of ${key}`);
          const inFile = (machine.disk.data[key] ?? null) === value;
          if (tab.store.ops.get(key)?.v === value) {
            entry.user = value;
            entry.mode = inFile ? 'maybe' : 'must';
          } else if (!inFile && !entry.edited) {
            // Writing the value a tab already shows records nothing. That is only right when the
            // file holds that value, or holds an outside change this tab has not seen.
            fail(`tab${index} did not record its write of ${key}`);
          }
          break;
        }
        case 3:
        case 4:
          trace.push(`tab${index} receives ${Math.min(tab.queue.length, 2)} event(s)`);
          tab.deliver(1 + random(2));
          break;
        case 5:
          trace.push(`tab${index} receives all events`);
          tab.deliver();
          break;
        case 6:
          if (pending === null && tab.linked) {
            trace.push(`tab${index} starts a save`);
            pending = tab.begin();
          }
          break;
        case 7:
          if (pending !== null) {
            trace.push(`tab${tabs.indexOf(pending.tab)} finishes its save`);
            pending.tab.finish(pending);
            pending = null;
          }
          break;
        case 8:
          if (pending === null && random(3) === 0) {
            // A change from outside the browser. The runtime looks at the file again just before it
            // writes, so a change that lands during a write is not modelled here.
            const value = random(4) === 0 ? null : `${key}-outside${++counter}`;
            trace.push(`outside: ${key} = ${value ?? '(removed)'}`);
            const inFile = (machine.disk.data[key] ?? null) === (entry.user ?? null);
            machine.edit(key, value, random(2) === 0);
            entry.outside = value;
            entry.edited = true;
            if (entry.mode !== 'none' && inFile) entry.mode = 'maybe';
          } else if (pending?.tab !== tab) {
            trace.push(`tab${index} reloads`);
            tab.reload();
          } else if (!tab.linked) {
            trace.push(`tab${index} tidies`);
            tab.tidy();
          }
          break;
        default:
          trace.push(`tab${index} is looked at`);
          tab.focus();
      }
    }
    if (pending !== null) pending.tab.finish(pending);
    trace.push('everything settles');
    try {
      quiesce(machine);
    } catch (error) {
      fail((error as Error).message);
    }
    for (const key of keys) {
      const entry = state.get(key) as KeyState;
      const final = machine.disk.data[key] ?? null;
      const initial = key === 'c' ? null : `${key}0`;
      const user = entry.user ?? null;
      const outside = entry.edited ? (entry.outside ?? null) : initial;
      if (entry.mode === 'must' && final !== user) fail(`${key}: the file holds ${final}, the last write was ${user}`);
      if (entry.mode === 'maybe' && final !== user && final !== outside) fail(`${key}: the file holds ${final}, expected ${user} or ${outside}`);
      if (entry.mode === 'none' && final !== outside) fail(`${key}: the file holds ${final}, nobody wrote it here, expected ${outside}`);
    }
    for (const conflict of machine.disk.conflicts ?? []) {
      if (!(state.get(conflict.key) as KeyState).edited) fail(`a conflict was recorded for ${conflict.key}, which only this browser changed`);
    }
    for (const [index, tab] of tabs.entries()) {
      if (tab.store.dirty) fail(`tab${index} still has something pending`);
      if (tab.linked && JSON.stringify(tab.view()) !== JSON.stringify(dataOf(machine.disk))) fail(`tab${index} shows ${JSON.stringify(tab.view())}, the file holds ${JSON.stringify(dataOf(machine.disk))}`);
    }
    const settled = JSON.stringify(dataOf(machine.disk));
    for (const [index, tab] of tabs.entries()) {
      tab.reload();
      if (JSON.stringify(tab.view()) !== settled) fail(`after a reload tab${index} shows ${JSON.stringify(tab.view())}, the file holds ${settled}`);
    }
    // What every page does after loading: a linked one reads the file, another one tidies.
    for (const tab of tabs) {
      if (tab.linked) tab.save();
      else tab.tidy();
      machine.settle();
    }
    if (JSON.stringify(dataOf(machine.disk)) !== settled) fail(`reloading changed the file from ${settled} to ${JSON.stringify(dataOf(machine.disk))}`);
    const left = machine.entries(':o:');
    if (left.length > 0) fail(`entries left in the browser's storage: ${JSON.stringify(left)}`);
  }
});
