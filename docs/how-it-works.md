# How it works

## Three places a value can be

| Where | What it holds | When it is used |
|---|---|---|
| **The file** | the data block: every portable key | read at page load; written on save |
| **The journal** | changes not yet in the file, one entry per key | always, in the browser's real `localStorage` under `filekept:<hash of the file's path>:j` |
| **The device** | keys that must not travel (credentials, or keys you marked local) | always, under `filekept:<hash of the path>:k:<key>` |

What the app sees through `localStorage` is the file's data with the journal applied on top, plus the device keys.

## Page load

1. The runtime is the first script in the document. It finds `<script type="application/json" id="filekept">` and parses it. If the block is damaged, the app still runs on an empty store, the status control says so, and filekept refuses to write to the file until the block is repaired.
2. It loads the journal and the device keys for this path. A journal that belongs to another document (the file at this path was replaced) is set aside, not applied.
3. It patches the Storage methods on `Storage.prototype` so that they act on the store when called on the new object and call the browser's originals otherwise, then defines `window.localStorage` to return the new object. `sessionStorage` is untouched.
4. If a file handle for this path was remembered from an earlier visit and the browser still grants write access, saving resumes by itself. If access has to be confirmed again, the control reads **Resume saving**.

## A write

`localStorage.setItem('todos', value)`:

1. If the key is device-only (see [security](security.md)), it is written to the device area and that is all.
2. Otherwise an operation is recorded: the new value, and a hash of the value the file had for that key when the change was made.
3. The journal is rewritten in the browser's storage. If the browser refuses it (quota) and no file is linked, the operation is rolled back and the app gets the same `QuotaExceededError` real storage would throw. If a file is linked, the operation stays in memory until the save, because the file is where it is going anyway.
4. If a file is linked, a save is scheduled 300 ms later.

## A save

Saves run one at a time, across tabs, under a Web Lock.

1. Read the file from disk through the handle. Decode it as strict UTF-8; anything else is refused.
2. Parse the data block of what is on disk now. If it carries another document's identifier, stop.
3. **Reconcile** every pending operation against it:
   - the file already has the value: drop the operation;
   - the file still has the value the operation was based on (hash matches): keep it;
   - otherwise both sides changed the key: keep ours, and record the file's value as a conflict.
4. If nothing is pending, stop here. Nothing is written.
5. Build the new block: disk data with the operations applied, revision plus one.
6. Replace the text between the block's tags in the source that was just read. Check that the result parses back to the same data.
7. Write it, read the file again, compare with what was meant to be written.
8. Drop the saved operations from the journal and leave a short note there saying which revision was written and what changed, so other tabs can update without reading the file.

The merge rule is one pure function, `reconcile`, in `src/core/reconcile.ts`. It is also what runs when the journal is loaded and when a download is built.

## Other tabs and other programs

- **Another tab on the same file** shares the journal. The browser's own `storage` event tells each tab the journal changed; the runtime hides that event from the app and dispatches ordinary-looking `storage` events for the keys that changed, with `storageArea` set to the app's `localStorage`.
- **Another program** (the CLI, an editor, a sync tool) changes the file itself. When the tab gets focus, the runtime compares the file's modification time and size with what it last saw and, if they differ, runs the save procedure, which starts by reading and merging.

## Conflicts

A conflict is recorded when a key was changed here and elsewhere from the same starting point. Your value is what the app sees and what is saved; the other value is stored next to it in the block's `conflicts` list and shown in the status control with two buttons. Choosing "Use the other" writes that value; choosing "Keep mine" just drops the record. Nothing is discarded until you choose.

## Without the File System Access API

In Firefox, Safari and on hosted pages where the picker is unavailable, steps "a save" never happen. The journal is the store. **Download updated file** obtains the file's real source (by reading the page's own URL where the browser allows it, otherwise by asking you to pick the file), applies the same reconcile and splice, and hands you the result as a download. The live DOM is never serialized.
