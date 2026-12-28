# Reference

## Command line

```
filekept add <file...>               Add filekept to HTML files, or update it
filekept remove <file...>            Remove it (stored data stays unless --purge)
filekept info <file>                 Show what a file holds
filekept get <file> [key]            Print stored data (all of it as JSON, or one value)
filekept set <file> <key> <value>    Store a value ("-" reads the value from stdin)
filekept unset <file> <key>          Delete a key
```

Options for `add`:

| Option | Effect |
|---|---|
| `--local <patterns>` | Keys kept on the device, never in the file. Example: `--local "draft* cache"` |
| `--portable <patterns>` | Keys stored in the file even if they look like credentials |
| `--adopt` | On first open, bring in what the app already stored in that browser |
| `--ui none` | Hide the status control |
| `--position <corner>` | `bottom-right` (default), `bottom-left`, `top-right`, `top-left` |
| `--dry-run` | Report what would change without writing |

Other options: `--purge` (with `remove`), `--json` (with `info`), `--help`, `--version`.

Running `add` on a file that already has filekept updates the runtime to the installed version and keeps the data and the options. Files are replaced atomically (written to a temporary file, then renamed).

Exit codes: `0` success, `1` a requested key does not exist (or no command was given), `2` a usage error or a file that cannot be handled (missing, not UTF-8, damaged data block).

### Adopting existing data

If people already use your app and have data in their browser's `localStorage`, add filekept with `--adopt`. On the first open of the new file, a key the app reads that is not in the file is looked up in the browser's existing storage and copied in. Adoption stops once the file has been saved.

It is off by default because in Chrome every page opened from disk shares one `localStorage`: with adoption on, a fresh file can pick up a same-named key that belonged to a different local app.

## In the page: `window.filekept`

| Member | Type | Meaning |
|---|---|---|
| `version` | string | Runtime version |
| `state` | `'unlinked'`, `'linked'`, `'needs-permission'`, `'browser-only'`, `'error'` | Where changes are going |
| `dirty` | boolean | Changes exist that are not in the file |
| `saving` | boolean | A write is in progress |
| `fileName` | string | The page's file name |
| `rev` | number | Revision of the data block last read or written |
| `error` | string or null | The last problem, in plain words |
| `conflicts` | `{ key, value, at }[]` | Values that lost a merge and await a decision |
| `localKeys` | string[] | Keys kept on this device only |
| `link(handle?)` | Promise | Link the page to its file. Opens the file dialog unless a `FileSystemFileHandle` is given. Must be called from a user gesture. |
| `unlink()` | Promise | Stop saving into the file and forget the handle |
| `save()` | Promise | Write pending changes now. Rejects if the page is not linked. |
| `download()` | Promise | Download a copy of the file with the current data inside |
| `resolve(key, 'mine' or 'theirs')` | | Settle a conflict |

States: `unlinked` (the browser can write files, no file chosen yet), `linked`, `needs-permission` (a file was chosen on an earlier visit and the browser wants confirmation), `browser-only` (this browser cannot write files, or the page is served from a website), `error` (the data block is damaged; nothing will be written).

A `filekept` event is dispatched on `window` whenever any of this changes. Its `detail` is a snapshot of the fields above.

```js
// Your own save indicator, with the built-in control hidden (data-ui="none").
window.addEventListener('filekept', ({ detail }) => {
  indicator.textContent = detail.state === 'linked' && !detail.dirty ? 'Saved' : 'Not saved';
});
saveButton.onclick = () => (filekept.state === 'linked' ? filekept.save() : filekept.link());
```

Your app does not need any of this. It exists for apps that want their own interface for saving.

## Node

```ts
import { inject, strip, readData, writeData, info, runtimeSource, BlockError, VERSION } from 'filekept';
```

| Function | Returns |
|---|---|
| `inject(html, options?)` | `{ html, action: 'added' or 'updated' or 'unchanged', warnings: string[] }`. Options: `local`, `portable` (string arrays), `adopt` (boolean), `ui` (`'pill'` or `'none'`), `position`. |
| `strip(html, { purge? })` | `{ html, removedRuntime, removedBlock, keptKeys }` |
| `readData(html)` | The stored keys as an object **without a prototype**, so a key named `__proto__` is safe. Use `Object.keys` and `Object.hasOwn` on it. |
| `writeData(html, changes)` | New HTML. `changes` maps keys to strings, or to `null` to delete. Returns the same string when nothing changes; otherwise the revision goes up by one. |
| `info(html)` | `{ hasBlock, runtime, id, rev, keys: { key, bytes }[], conflicts }` |
| `runtimeSource()` | The minified runtime as a string |

All functions take and return strings; reading and writing files is up to you. They throw `BlockError` (with a `code`: `no-block`, `not-json-type`, `unterminated`, `bad-json`, `bad-shape`, `newer-format`) when a file's data block cannot be used.

The runtime alone is also exported as a file: `filekept/runtime` resolves to `dist/filekept.min.js`.
