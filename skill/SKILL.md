---
name: filekept
description: Make a single-file HTML app keep its localStorage data inside the HTML file itself. Use after creating or editing any standalone .html app or tool that persists state with localStorage, or when the user wants an HTML file whose data travels with it, survives moving or sharing the file, or can be read and written from the shell.
---

# filekept

`filekept` replaces `window.localStorage` in one HTML file with storage backed by a JSON block inside that file. The app's code does not change.

## When to use it

- You wrote or edited a standalone HTML app that calls `localStorage`.
- The user wants the file to carry its data (send it, move it, commit it).
- You need to read or seed an HTML app's stored state from the command line.

Do not use it for apps whose state is in IndexedDB or on a server, or for pages that are part of a multi-file site with a build step.

## Steps

1. Write the app with `localStorage` as its only persistence. Do not write export or import features for the data.
2. Run:

   ```sh
   npx filekept add path/to/app.html
   ```

   It inserts two `<script>` elements at the top of `<head>`: a JSON data block (`id="filekept"`) and the runtime (`data-filekept`). It is idempotent; run it again after edits.
3. Tell the user what to expect: in Chrome or Edge, the control in the corner of the page says "Save into this file"; they click it and choose the same file once. In Firefox and Safari changes are kept in the browser and "Download updated file" produces the file with the data.

## Rules

- Never edit, reorder or reformat the two inserted elements. Your scripts go after them.
- Never edit the JSON block by hand. Use the commands below.
- If the app stores credentials under unusual key names, add `--local "name1 name2"` so they are not written into the file. Names containing `token`, `secret`, `password`, `apiKey` and similar are already kept out.

## Commands

```sh
npx filekept info app.html                 # version, revision, keys and sizes
npx filekept get app.html                  # all data as JSON
npx filekept get app.html todos            # one value
npx filekept set app.html todos '[]'       # write a value ("-" reads stdin)
npx filekept unset app.html todos
npx filekept add app.html --dry-run        # report only
npx filekept remove app.html               # take the runtime out, keep the data block
npx filekept remove app.html --purge       # take everything out
```

Exit code 2 means the file could not be handled (missing, not UTF-8, damaged block); the message says which.
