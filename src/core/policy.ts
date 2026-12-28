/**
 * Which keys stay on this device.
 *
 * Data written into the file travels with the file. A credential should not.
 * Keys that look like credentials, by name or by value, are therefore kept in
 * the browser's own storage and never written to the file. This is a
 * heuristic, not a guarantee: `data-local` and `data-portable` override it.
 */

export interface Policy {
  /** Patterns (with `*` wildcards) for keys that must stay on the device. */
  local: readonly string[];
  /** Patterns for keys that must be stored in the file, whatever they look like. */
  portable: readonly string[];
}

export const DEFAULT_POLICY: Policy = { local: [], portable: [] };

const SECRET_WORDS = new Set([
  'secret', 'secrets', 'token', 'tokens', 'password', 'passwords', 'passwd', 'pwd', 'passphrase',
  'credential', 'credentials', 'apikey', 'apikeys', 'jwt', 'bearer', 'auth', 'oauth',
]);
const KEY_QUALIFIERS = new Set(['api', 'private', 'secret', 'access', 'signing', 'encryption']);

// Well-known credential formats. Matched anywhere in the value, because
// settings are often stored as one JSON string.
const SECRET_VALUES: readonly RegExp[] = [
  // OpenAI, Anthropic and similar API keys: somewhere after the prefix, an unbroken run of 20
  // characters or more. Hyphenated words that start with "sk-" (CSS classes, URL slugs) have none.
  /\bsk-(?:[A-Za-z0-9_]+-)*[A-Za-z0-9_]{20,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}\b/, // Google API key
  /\bhf_[A-Za-z0-9]{30,}/, // Hugging Face
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JSON Web Token
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Split a key into lower-case words: `openai_apiKey` gives `openai`, `api`, `key`. */
export function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase());
}

export function nameLooksSecret(key: string): boolean {
  const parts = words(key);
  for (let i = 0; i < parts.length; i++) {
    const word = parts[i] as string;
    if (SECRET_WORDS.has(word)) return true;
    if ((word === 'key' || word === 'keys') && i > 0 && KEY_QUALIFIERS.has(parts[i - 1] as string)) return true;
  }
  return false;
}

export function valueLooksSecret(value: string): boolean {
  return SECRET_VALUES.some((pattern) => pattern.test(value));
}

/** Parse a `data-local` or `data-portable` attribute: patterns separated by spaces or commas. */
export function parsePatterns(attribute: string | null | undefined): string[] {
  return (attribute ?? '').split(/[\s,]+/).filter((pattern) => pattern !== '');
}

export function matchesPattern(key: string, pattern: string): boolean {
  const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + source + '$').test(key);
}

/** Whether a key must be kept on the device instead of in the file. */
export function isLocal(key: string, value: string | null, policy: Policy = DEFAULT_POLICY): boolean {
  if (policy.portable.some((pattern) => matchesPattern(key, pattern))) return false;
  if (policy.local.some((pattern) => matchesPattern(key, pattern))) return true;
  if (nameLooksSecret(key)) return true;
  return value !== null && valueLooksSecret(value);
}
