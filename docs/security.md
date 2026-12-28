# What stays out of the file

A file you can send to someone should not carry your API key. Single-file apps often keep credentials in `localStorage`, next to their data, so filekept sorts keys into two groups:

- **portable**: stored in the file;
- **device-only**: kept in this browser, under this file's path, exactly as `localStorage` kept them before. Never written into the file.

The status control lists the device-only keys, so you can see what did not travel.

## The default rule

A key is device-only if **its name** contains one of these words (names are split on punctuation and on camelCase boundaries, and compared without case):

`secret`, `secrets`, `token`, `tokens`, `password`, `passwords`, `passwd`, `pwd`, `passphrase`, `credential`, `credentials`, `apikey`, `apikeys`, `jwt`, `bearer`, `auth`, `oauth`

or the word `key` or `keys` directly after `api`, `private`, `secret`, `access`, `signing` or `encryption` (so `openaiApiKey` and `private_key`, but not `keyboard`, `hotkeys` or `primary_key`).

A key is also device-only if **its value** contains something in a well-known credential format, anywhere in the string (settings are often one JSON blob):

- `sk-` followed, possibly after hyphenated parts, by an unbroken run of 20 or more letters, digits or underscores (OpenAI, Anthropic and similar). Hyphenated words that merely start with `sk-`, such as a CSS class or a URL slug, are not taken for keys
- GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`)
- GitLab personal access tokens (`glpat-`)
- Slack tokens (`xoxb-`, `xoxp-`, ...)
- AWS access key ids (`AKIA…`)
- Google API keys (`AIza…`)
- Hugging Face tokens (`hf_`)
- JSON Web Tokens
- PEM private keys

The classification is made when the value is written. A portable key whose new value looks like a credential becomes device-only and is removed from the file at the next save.

## Adjusting it

```sh
filekept add app.html --local "draft* cache"      # also keep these on the device
filekept add app.html --portable "token"          # this "token" is not a secret, store it
```

These set `data-local` and `data-portable` on the runtime's script element. Patterns are exact names, with `*` for any run of characters. `data-portable` wins over everything else.

## Limits of the rule

It is a heuristic. A credential under an unremarkable name and in an unknown format (`localStorage.setItem('k', 'hunter2')`) will be stored in the file. If your app handles secrets, set `data-local` explicitly for those keys, and look at `filekept info app.html` before you share a file: it lists every key in it.

Nothing in the file is encrypted. Anyone who has the file can read its data.
