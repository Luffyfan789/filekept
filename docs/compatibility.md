# Compatibility with `localStorage`

The object filekept puts in place of `window.localStorage` is tested side by side with the browser's own Storage object: `test/browser/storage.test.ts` runs each case against `sessionStorage` (which filekept does not touch) and against the replacement, and compares the results. The cases cover the methods, property access, `delete`, `in`, enumeration, descriptors, string conversion of keys and values, argument errors, odd key names and a long random sequence of operations.

## What matches Chrome

- `getItem`, `setItem`, `removeItem`, `clear`, `key`, `length`, including conversions (`setItem('n', 42)` stores `"42"`) and `TypeError` on missing arguments.
- `localStorage.name`, `localStorage.name = value`, `delete localStorage.name`, `'name' in localStorage`.
- `Object.entries`, spread, `Object.assign`, `JSON.stringify(localStorage)`, `for...in`, `Object.getOwnPropertyNames`, `hasOwnProperty`, property descriptors.
- `localStorage instanceof Storage`, `Object.prototype.toString.call(localStorage)`.
- `Storage.prototype.getItem.call(localStorage, key)` and code that wraps the prototype methods.
- Keys named `__proto__`, `constructor`, `length`, `getItem` and the like: stored and retrieved through the methods, hidden behind the built-in member for property access, as in Chrome.
- Assigning to a built-in name (`localStorage.key = 'x'`) shadows the method and stores nothing, as in Chrome.
- `Object.preventExtensions`, `freeze` and `seal` throw.
- `storage` events in other tabs of the same file, with `key`, `oldValue`, `newValue`, `url` and `storageArea`.
- `QuotaExceededError` when a value cannot be kept.

## The known difference

For a stored key whose name is also a member of `Storage.prototype` or `Object.prototype` (`key`, `getItem`, `constructor`, `toString`, ...), Chrome is not consistent with itself: it lists the key in `Object.keys()` while reporting no own property for it and leaving it out of `Object.entries()`. A JavaScript Proxy cannot answer both ways. filekept follows the second group, so **`Object.keys(localStorage)` does not list such keys**. `getItem`, `key(i)`, `length`, `for...in` and `Object.getOwnPropertyNames` do.

If your app stores a key literally named `key` or `constructor` and enumerates storage with `Object.keys`, use `Object.getOwnPropertyNames` or a `key(i)` loop.

## Other things to know

- **Events in the same tab.** As with real storage, the tab that makes a change gets no `storage` event for it.
- **`event.isTrusted`** is `false` on the `storage` events filekept dispatches, because scripts cannot create trusted events.
- **`Storage.prototype` is patched.** Its methods have the same names and lengths but `toString()` no longer says `[native code]`. Calls on `sessionStorage` go straight to the browser's originals.
- **Capacity.** Before a file is linked, the limit is the browser's `localStorage` quota, because that is where drafts are kept. Once a file is linked, values larger than that quota are saved in the file.
- **Firefox and Safari** differ from Chrome on some of the edge cases above with their own Storage objects. The comparison tests run in Chrome only.
- **Other storage APIs.** `sessionStorage`, IndexedDB, cookies and the Cache API are not touched.
