# Contributing

Thanks for looking. This file explains how the code is laid out, how to run the tests, and what a change needs before it can be merged.

## Setup

You need Node.js 22.18 or newer for development (the tests run TypeScript directly) and Chrome or Chromium for the browser tests. The published package runs on Node.js 20 and newer.

```sh
npm install
npm test            # build, then every test
npm run typecheck
```

Useful while working:

```sh
npm run build                                  # dist/: runtime, CLI, Node API, type declarations
npm run test:unit                              # file format, merge rule, policy, inject, CLI
npm run test:browser                           # everything that needs a browser
node --test test/browser/saving.test.ts        # one file
npm run examples                               # regenerate examples/*.html after a runtime change
```

The browser tests look for Chrome in the usual places. Set `CHROME_PATH` if yours is elsewhere, and `FIREFOX_PATH` for the Firefox smoke test. Without Chrome the browser tests are skipped; set `FILEKEPT_REQUIRE_BROWSER=1` to make that a failure, as CI does.

## Layout

```
src/core/       file format, merge rule, credential policy. Pure functions, shared by browser and Node.
src/runtime/    the script inlined into HTML files
  main.ts       boot, linking, saving, download, events
  store.ts      in-memory state, drafts, exchange between tabs
  shim.ts       the object that stands in for localStorage
  files.ts      reading and writing through file handles
  ui.ts         the status control
src/node/       inserting and removing the runtime in an HTML source
src/index.ts    Node API
src/cli.ts      command line
test/unit, test/cli, test/browser
test/support/   a small DevTools-protocol client, a model of several tabs for the store tests, fixtures; no test dependencies
```

There are no runtime dependencies and three development dependencies (TypeScript, esbuild, Node types). Please keep it that way unless there is a strong reason.

## What a change needs

- A test that fails without it. For anything that touches the storage object, add a case to `test/browser/storage.test.ts`: those cases run against the browser's own `sessionStorage` and against filekept, and must give the same result.
- For anything that touches saving: a test in `test/browser/saving.test.ts` that reads the resulting file back.
- For anything that touches the store or what tabs tell each other: a scenario in `test/unit/store.test.ts`, which models several tabs, a disk and delayed events. Its random run must stay green; widen it while you work with `FILEKEPT_RANDOM_RUNS=200000 FILEKEPT_RANDOM_SEED=<any number>`.
- `npm test` and `npm run typecheck` pass.
- If user-visible behaviour changes, a line in `CHANGELOG.md` and an update to the relevant page in `docs/`.

Rules the project holds itself to:

- **Never write a file that was not read and understood first.** Unknown encoding, unreadable block, wrong file: refuse and say why.
- **Never rebuild the file from the DOM.** Only the data block is replaced, in the file's real source.
- **No silent loss.** If a value cannot be kept, the app gets an error, as it would from real storage.
- **No claim without a test or a stated caveat.** The README's support table says "not tested" where that is the case.

## Manual check

The native file picker and the browser's permission prompt cannot be driven by automation: Chrome's DevTools protocol has no way to answer them. The automated tests therefore hand the page a file handle from the origin private file system, which is the same interface. Before a release, and for any change to linking or saving, do this by hand in Chrome or Edge:

1. `npm run build && npm run examples`, then copy `examples/board.html` somewhere outside the repository and open the copy from disk.
2. Add a card. The control reads **Save into this file**. Click it, choose the same file, allow editing.
3. The control reads **Saved in file**. Run `node dist/cli.js get <the copy> board.cards`: the card is there.
4. Reload the page. If the control reads **Resume saving**, click it once. Add another card and check the file again.
5. Open the same file in a second tab, add a card there, and check that the first tab shows it and that the file has both.
6. With the page open, run `node dist/cli.js set <the copy> board.title "From the CLI"`, switch back to the tab: the title changes.
7. Choose a different HTML file in step 2: the control must refuse and say why, and that file must be unchanged.
8. Move the copy to another folder and open it: the cards are there.

Please say in your pull request that you did this, and on which browser and operating system.

## Reporting bugs

A small HTML file that shows the problem is worth more than a description. Say which browser and version, whether the file was opened from disk or from a server, and what the status control said.

## Conduct

By taking part you agree to the [code of conduct](CODE_OF_CONDUCT.md).
