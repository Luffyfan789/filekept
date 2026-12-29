<p align="center"><img src="assets/logo.svg" width="72" height="72" alt=""></p>

# filekept

**`localStorage` that lives inside your HTML file.**

One command turns a single-file HTML app that stores its data in `localStorage` into a file that carries its own data. The app's code does not change. Move the file, rename it, send it to someone, put it in git: the data goes with it.

```sh
npx filekept add app.html
```

![A kanban board in one HTML file. The status control in the corner reads "Saved in file".](assets/after.png)

## The problem

A single HTML file is a nice way to ship a small tool: no server, no install, double-click to run. Almost all of them keep their state in `localStorage`, and that state is not in the file. It sits in one browser profile on one machine, attached to the file's location:

- Send the file to a colleague and they get an empty app.
- Open it in another browser, or clear your browsing data, and your data is gone.
- In Chrome, every page opened from disk shares one `localStorage`, so two tools that both use the key `todos` overwrite each other.
- In Firefox, storage follows the file's path, so renaming or moving the file loses it.

filekept replaces `window.localStorage` with an object that reads and writes a JSON block inside the file itself.

## Try it

1. Download [`examples/board.html`](examples/board.html) and open it in Chrome or Edge.
2. Add a card. The control in the corner says **Save into this file**.
3. Click it and choose the same file once. The browser asks for permission to edit it.

![Before the file is chosen, the control explains where changes are kept and offers to choose the file.](assets/before.png)

From then on every change is written into the file. Close the tab, move the file to another folder or another computer, open it: the board is as you left it.

To convert your own app:

```sh
npx filekept add my-tool.html     # inline the runtime, about 13 kB gzipped
npx filekept info my-tool.html    # see what the file holds
```

In Firefox and Safari, which have no way for a page to write to a file, the app keeps working, changes are kept in the browser, and **Download updated file** gives you the file with its data inside. See [browser support](#browser-support).

## What you get

- **No code changes.** `getItem`, `setItem`, `removeItem`, `clear`, `key`, `length`, property access (`localStorage.theme = 'dark'`), `Object.keys`, `storage` events between tabs. The replacement is compared against Chrome's own Storage object, operation by operation, in the test suite. The one known difference is [documented](docs/compatibility.md).
- **Only the data block is rewritten.** Everything else in the file stays byte for byte as it was, including line endings and a byte order mark. The write is read back and checked.
- **Changes are merged, not overwritten.** Two tabs on the same file, or a script editing the file while it is open, do not clobber each other: the merge is per key. If both sides changed the same key, your value is kept and the other one is shown so you can pick.
- **Nothing is lost before you link the file.** Until the file is chosen, changes are kept as drafts in the browser and written out as soon as it is.
- **Credentials stay out of the file.** Keys and values that look like secrets (`api_key`, `token`, `sk-…`, JWTs, private keys) are kept on the device and never written into a file you might share. [The rule](docs/security.md) is adjustable per file.
- **Readable from scripts.** `filekept get app.html todos` prints a value; the same functions are available from Node.
- **No dependencies, no network.** The runtime is one inline script. It makes no requests.

## Using the data from outside the browser

```sh
filekept get board.html                       # all keys, as JSON
filekept get board.html board.cards           # one value
filekept set board.html theme dark
echo '[]' | filekept set board.html board.cards -
filekept unset board.html theme
filekept remove board.html                    # take filekept out, keep the data block
```

```js
import { readFileSync, writeFileSync } from 'node:fs';
import { inject, readData, writeData } from 'filekept';

const html = readFileSync('report.html', 'utf8');
const { html: withRuntime } = inject(html);            // same as "filekept add"
const cards = JSON.parse(readData(withRuntime)['board.cards'] ?? '[]');
writeFileSync('report.html', writeData(withRuntime, { generatedAt: new Date().toISOString() }));
```

If the file is open in a browser while a script changes it, the page picks the change up the next time it gets focus and merges it with its own.

Coding agents that generate single-file apps can use the same command; see [docs/agents.md](docs/agents.md).

## How it works

```
app.html
├─ <script type="application/json" id="filekept">   the data: { "v": 1, "rev": 7, "data": { … } }
├─ <script data-filekept="0.1.0">                   the runtime, inlined once
└─ your app, unchanged, calling localStorage
```

1. The runtime is the first script in the file. It parses the data block and replaces `window.localStorage` before your code runs.
2. Reads come from memory. Writes go to memory and, as drafts, to the browser's real storage: one entry per key, under a prefix derived from the file's path.
3. Once you have chosen the file (File System Access API), each change triggers a save: read the file from disk, merge per key, replace the contents of the data block, write, read back and compare.
4. Before that, or in browsers without that API, the drafts are the store and a download rebuilds the file from its real source, never from the live DOM.
5. Several tabs of the same file share the drafts, and whichever tab is linked saves for all of them.

More detail: [how it works](docs/how-it-works.md), [file format](docs/file-format.md).

## Browser support

| | Chrome, Edge (desktop) | Firefox | Safari, mobile browsers |
|---|---|---|---|
| App runs, reads the data in the file | yes | yes | expected, not tested |
| Changes kept across reloads | yes | yes | expected, not tested |
| Saves into the file in place | yes, after choosing the file once | no | no |
| Download a copy with the data inside | yes | yes | expected, not tested |

Tested with Chrome 159 (full suite) and Firefox (smoke test). Writing in place relies on the File System Access API's file pickers, which Firefox and Safari do not implement. Details and what "choosing the file once" means in practice: [docs/browser-support.md](docs/browser-support.md).

## Limits

- It covers `localStorage`. Apps that keep their state in IndexedDB, cookies or `sessionStorage` are not helped.
- Saving in place needs a Chromium desktop browser and one click per file. The browser may ask again on a later visit.
- Saving in place is for files opened from your disk (or served from `localhost`). A page served from a website keeps changes in the visitor's browser and offers a download.
- With several tabs open on one file, a tab that is not linked cannot see changes another program makes to the file until it is reloaded. The other limits of the exchange between tabs are listed in [how it works](docs/how-it-works.md#limits-of-the-exchange-between-tabs).
- Each save rewrites the whole file, because that is the only write the browser offers. This has not been measured on very large files.
- Two people who each edit their own copy end up with two files. There is no tool yet to merge separate copies.
- The native file picker cannot be driven by test automation. That step is tested with a stand-in file handle and by hand; see [CONTRIBUTING.md](CONTRIBUTING.md#manual-check).

## Prior art

Files that save themselves are an old idea, and worth knowing: [TiddlyWiki](https://tiddlywiki.com) has done it since 2004. [Bento](https://github.com/nyblnet/bento) builds self-saving documents on its own kernel. [naizo](https://github.com/nickosh/naizo) and [clayjs](https://github.com/hyperspacesystems/clayjs) are libraries for writing new apps whose state lives in the file. filekept takes a narrower route: it does not ask you to write your app differently. It makes the storage API your file already uses behave as if it had always been stored in the file.

## Contributing

Bug reports with a small HTML file that reproduces the problem are the most useful thing you can send. For code:

```sh
git clone https://github.com/mattpilleul/filekept.git && cd filekept
npm install
npm test          # builds, then unit, CLI and browser tests (needs Chrome; Firefox optional)
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout of the code and the manual check for the file picker.

## License

[MIT](LICENSE)
