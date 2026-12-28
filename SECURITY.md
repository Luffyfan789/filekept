# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability"). The maintainers will acknowledge it as soon as they can.

Only the latest released version receives fixes.

## What filekept is trusted with

filekept runs inside your HTML file with the same privileges as the rest of the page, and, once you allow it, with write access to that one file. The relevant properties are:

- **It writes to one file, the one you chose.** Before linking, it checks that the chosen file has the page's file name, contains a filekept data block, and carries the same document identifier. Otherwise it refuses and writes nothing.
- **It replaces only the data block.** The rest of the file is copied through unchanged, and the result is read back and compared before the save counts as done.
- **Stored values cannot break out of the block.** Every `<` in the data is written as `\u003c`, so no stored string can close the script element or open another one. This is tested with hostile values.
- **It makes no network requests** and loads no code.
- **Credentials are kept out of the file by default.** See [docs/security.md](docs/security.md) for the exact rule and its limits. It is a heuristic: it lowers the chance of mailing an API key to someone inside an HTML file, it does not guarantee it.

## What it does not protect against

- Other scripts in the same page. They can read `localStorage` and can call `window.filekept`, as they could read real storage. Do not add filekept to a page that runs code you do not trust.
- Someone with access to the file. The data is stored as readable JSON. filekept does not encrypt anything.
- A file you were sent. An HTML file is a program. Opening one from an unknown source carries the same risk with or without filekept, and granting it write access lets it rewrite itself.
