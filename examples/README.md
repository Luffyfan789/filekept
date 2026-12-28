# Examples

| File | What it is |
|---|---|
| `plain/board.html`, `plain/notes.html` | Two ordinary single-file apps. Their only storage is `window.localStorage`, and they know nothing about filekept. |
| `board.html`, `notes.html` | The same files after `filekept add`. Nothing else was changed. |

Open `board.html` in Chrome or Edge, add a card, click the control in the corner and choose the file. Then run `npx filekept get board.html board.cards` to see the data in the file.

The converted files are generated: `npm run examples` rebuilds them from `plain/` with the current runtime, and a test fails if they are out of date.
