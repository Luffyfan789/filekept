# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## 0.1.0 (unreleased)

First version.

### Added

- Runtime that replaces `window.localStorage` with an object backed by a JSON block inside the HTML file.
- Saving into the file in place through the File System Access API (Chrome and Edge on desktop), with a per-key merge, a read-back check after every write, and conflict records when two sides changed the same key.
- Draft journal in the browser's own storage, so nothing is lost before the file is linked or in browsers that cannot write files.
- Download of an updated copy, rebuilt from the file's real source.
- Rule that keeps keys and values that look like credentials on the device (`data-local`, `data-portable` to adjust).
- Status control with the current state, the next step, conflicts and device-only keys. `data-ui="none"` hides it.
- `window.filekept` API and `filekept` event.
- Command line: `add`, `remove`, `info`, `get`, `set`, `unset`.
- Node API: `inject`, `strip`, `readData`, `writeData`, `info`.
- Two example apps and an agent skill.

### Known limits

- Only `localStorage` is covered.
- Saving in place is not available in Firefox, Safari or mobile browsers.
- The native file picker step is not covered by automated tests.
