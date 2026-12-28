# File format

A filekept file is an ordinary HTML file with two extra elements at the start of `<head>` (after a `<meta charset>` if there is one before the first script):

```html
<script type="application/json" id="filekept">
{
 "v": 1,
 "id": "k3v9x2m4q7",
 "rev": 7,
 "data": {
  "board.cards": "[{\"id\":\"a1\",\"text\":\"Write the changelog\",\"column\":\"todo\"}]",
  "board.title": "Release 0.1"
 }
}
</script>
<script data-filekept="0.1.0">/* the runtime, one line */</script>
```

## The data block

| Field | Type | Meaning |
|---|---|---|
| `v` | number | Format version. This document describes version 1. A reader that sees a higher number must refuse to write. |
| `id` | string, optional | Identifies the document. Assigned at the first save from a browser. Used to refuse linking a page to a file that holds a different document. |
| `rev` | integer, 0 or more | Incremented by one at every write. |
| `data` | object | The stored keys. Every value is a string, exactly as given to `setItem`. |
| `conflicts` | array, optional | `{ "key", "value", "at" }` records: for `key`, the value that lost a merge (`null` if the other side deleted it) and when (ISO 8601). |

An empty element, or `{}`, is a valid empty block.

## Serialization

Writers must produce exactly this, so that the same data always gives the same bytes and diffs stay small:

- `JSON.stringify` with an indent of one space;
- object keys of `data` sorted by code unit;
- every `<` written as `\u003c` (nothing in the data can end the script element or start a comment);
- when the document is not UTF-8, every character above U+007F written as a `\u` escape;
- one line break after the opening tag and one before the closing tag, in the file's own line-ending style (`\r\n` if the file uses it).

## The runtime element

`<script data-filekept="VERSION">` holds the runtime inline. Its attributes configure it:

| Attribute | Meaning |
|---|---|
| `data-local="draft* cache"` | Keys that stay on the device. Space or comma separated, `*` matches any run of characters. |
| `data-portable="token"` | Keys stored in the file even though they look like credentials. Wins over `data-local`. |
| `data-adopt` | On the first open of a file that has never been saved, a key the app reads that is missing from the file is looked up in the browser's existing `localStorage` and brought in. |
| `data-ui="none"` | Do not show the status control. |
| `data-position` | `bottom-right` (default), `bottom-left`, `top-right`, `top-left`. |

The data block must come before the runtime element, and both before any script that uses `localStorage`.

## Encoding

filekept reads and writes UTF-8 only. A file in another encoding is refused by the CLI and by the runtime's save, with a message, and left as it was.
