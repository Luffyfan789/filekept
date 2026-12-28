# How it works

## Three places a value can be

| Where | What it holds | When it is used |
|---|---|---|
| **The file** | the data block: every portable key | read at page load; written on save |
| **Drafts** | changes not yet in the file, one entry per key | always, in the browser's real `localStorage` under `filekept:<hash of the file's path>:o:<key>` |
| **The device** | keys that must not travel (credentials, or keys you marked local) | always, under `filekept:<hash of the path>:k:<key>` |

What the app sees through `localStorage` is the file's data with the drafts applied on top, plus the device keys.

## Page load

1. The runtime is the first script in the document. It finds `<script type="application/json" id="filekept">` and parses it. If the block is damaged, the app still runs on an empty store, the status control says so, and filekept refuses to write to the file until the block is repaired. Drafts kept in the browser for the real data are not read and not touched while the block is damaged.
2. It loads the drafts and the device keys for this path. Drafts that belong to another document (the file at this path was replaced) are set aside, not applied.
3. It patches the Storage methods on `Storage.prototype` so that they act on the store when called on the new object and call the browser's originals otherwise, then defines `window.localStorage` to return the new object. `sessionStorage` is untouched.
4. If a file handle for this path was remembered from an earlier visit and the browser still grants write access, saving resumes by itself. If access has to be confirmed again, the control reads **Resume saving**.

## A write

`localStorage.setItem('todos', value)`:

1. If the key is device-only (see [security](security.md)), it is written to the device area and that is all.
2. Otherwise an operation is recorded: the new value, a hash of the value the app last saw for that key, and the time of the write.
3. The operation is written to the browser's storage as an entry of its own. If the browser refuses it (quota) and no file is linked, the operation is rolled back and the app gets the same `QuotaExceededError` real storage would throw. If a file is linked, the value stays in the memory of that tab until the save, because the file is where it is going anyway; other tabs are told that what they hold for the key is out of date.
4. If a file is linked, a save is scheduled 300 ms later.

Writing the value a key already has records nothing.

## A save

Saves run one at a time, across tabs, under a Web Lock.

1. Read the file from disk through the handle. Decode it as strict UTF-8; anything else is refused.
2. Parse the data block of what is on disk now. If it carries another document's identifier, stop.
3. Take in the drafts every tab has written to the browser's storage, so that what is written is the latest this browser holds.
4. **Reconcile** every pending operation against the file:
   - the file already has the value: drop the operation;
   - the file still has the value the operation was based on (hash matches): apply it;
   - the file's value was written by this browser itself (another tab saved it a moment ago): apply it, because two edits from the same browser are not a conflict;
   - otherwise both sides changed the key: apply ours, and record the file's value as a conflict.
5. If nothing is pending, stop here. Nothing is written.
6. Build the new block: disk data with the operations applied, revision plus one.
7. Replace the text between the block's tags in the source that was just read. Check that the result parses back to the same data.
8. Look at the file's modification time and size again. If another program wrote it in the meantime, start over from step 1 (three times at most).
9. Write it, read the file again, compare with what was meant to be written.
10. Tell the other tabs (next section), then remove the draft entries that were saved.

A save that fails (disk full, file locked) leaves the drafts where they are, shows the error in the status control and is tried again when the tab is looked at next or when something else changes.

The merge rule is one pure function, `reconcile`, in `src/core/reconcile.ts`. It is also what runs when a download is built.

## Other tabs and other programs

**Another tab on the same file** shares the drafts. Three kinds of entries in the browser's storage, all under the file's prefix, carry the exchange:

| Entry | Written | Says |
|---|---|---|
| `o:<key>` | when a page changes a key | the pending value, what it was based on, and when it was set |
| `s:<key>` | by a save, for each key it wrote | a hash of the value now in the file and when that value was set. Kept while a draft for the key is pending, and for a minute otherwise |
| `n` | by a save | the revision written and the same facts for all keys of that save, for the tabs that are open |

The browser's own `storage` event tells each tab that an entry changed. The runtime hides that event from the app and dispatches ordinary-looking `storage` events for the keys whose value changed, with `storageArea` set to the app's `localStorage`.

The rules behind it:

- A draft entry is written only when a page itself changes a key, with a time later than every write of that key the tab has seen. No tab rewrites an entry in reaction to another tab.
- A draft entry is removed only during a save, by the tab that has just seen its value in the file, and only if it is still the very entry that was saved. A newer one written meanwhile stays.
- So an entry that is gone means its value, or one set after it, is in the file. A tab then gives up its own draft for that key.
- Events can arrive late or not at all (a tab frozen in the background). A tab catches up from the entries themselves whenever it is looked at again and before every save.

**Another program** (the CLI, an editor, a sync tool) changes the file itself. When the tab gets focus, the runtime compares the file's modification time and size with what it last saw and, if they differ, runs the save procedure, which starts by reading and merging. If the app writes a key from what it read before such a change arrived, that is a conflict, not a silent overwrite; an app that reads the key again first does not get one.

### Limits of the exchange between tabs

These are tested behaviours, not accidents, and worth knowing:

- A tab sees another tab's change when the browser delivers the event, usually within milliseconds. A background tab can lag and catches up when you return to it.
- If two tabs set the same key in the same millisecond without having seen each other, which one ends up in the file is arbitrary. Both tabs then show that one.
- A tab that is not linked to the file cannot read it. It learns of saves from the other tabs, but a change made by another program reaches it only on reload. If it changes the same key before that, the save records a conflict.
- The read-then-remove of a draft entry is not atomic across browser processes. A draft removed by mistake in that window is put back by the tab that holds it, the next time it catches up.
- If the file at a path is replaced by a different filekept document while a tab still shows the old one, close the old tab. The new page sets the old drafts aside; the old tab does not know.

`test/unit/store.test.ts` models several tabs, a disk and delayed events, replays each of these cases, and runs a few thousand random interleavings on every test run (`FILEKEPT_RANDOM_RUNS` and `FILEKEPT_RANDOM_SEED` widen the search).

## Conflicts

A conflict is recorded when a key was changed here and outside this browser from the same starting point. Your value is what the app sees and what is saved; the other value is stored next to it in the block's `conflicts` list and shown in the status control with two buttons. Choosing "Use the other" writes that value; choosing "Keep mine" just drops the record. Nothing is discarded until you choose.

## Without saving in place

In Firefox and Safari, and on pages served from a website, the steps under "a save" never happen. The drafts are the store. **Download updated file** obtains the file's real source (by reading the page's own URL where the browser allows it, otherwise by asking you to pick the file), applies the same reconcile and splice, and hands you the result as a download. The live DOM is never serialized.

A page served from a website is never linked to a file, even in Chrome: on the next visit it would start from the site's copy again, not from the file on your disk. Pages served from this machine (`localhost`, `127.0.0.1`, `[::1]`) are the exception, because a local preview server serves the very file that is written.
