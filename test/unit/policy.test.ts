import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLocal, matchesPattern, nameLooksSecret, parsePatterns, valueLooksSecret } from '../../src/core/policy.ts';

test('key names that mean a credential are kept on the device', () => {
  for (const key of ['token', 'authToken', 'auth_token', 'access-token', 'OPENAI_API_KEY', 'openaiApiKey', 'apikey', 'api.key', 'password', 'userPassword', 'jwt', 'session_secret', 'privateKey', 'app:credentials', 'refreshTokens', 'oauth_state', 'bearer']) {
    assert.equal(nameLooksSecret(key), true, key);
  }
});

test('ordinary key names are not mistaken for credentials', () => {
  for (const key of ['todos', 'notes', 'theme', 'author', 'keyboardLayout', 'monkey', 'hotkeys', 'tokenizerSettings', 'passwordless', 'authors', 'secretary', 'key', 'primary_key', 'sort-key', 'items_per_page']) {
    assert.equal(nameLooksSecret(key), false, key);
  }
});

test('values in well-known credential formats are kept on the device', () => {
  const samples = [
    'sk-' + 'a1B2'.repeat(12),
    'sk-ant-' + 'a1B2'.repeat(12),
    'sk-proj-' + 'a1B2'.repeat(6) + '-' + 'c3D4'.repeat(8),
    'sk-or-v1-' + '0123456789abcdef'.repeat(4),
    'sk-' + 'a'.repeat(40),
    'ghp_' + 'a1B2c3D4'.repeat(5),
    'github_pat_' + '11ABCDEFG0'.repeat(4),
    'glpat-' + 'a1B2c3D4e5F6g7H8i9J0',
    'xoxb-' + '1234567890-1234567890-abcdefghijklmnopqrstuvwx',
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    'AIza' + 'SyA1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q',
    'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----',
    JSON.stringify({ provider: 'openai', apiKeyValue: 'sk-' + 'a1B2'.repeat(12) }),
  ];
  for (const value of samples) assert.equal(valueLooksSecret(value), true, value.slice(0, 16));
});

test('ordinary values are not mistaken for credentials', () => {
  for (const value of ['', 'hello', '[{"title":"buy milk","done":false}]', 'sk-short', 'ask-me-anything-about-this-long-sentence-here', '<div class="sk-spinner-wave-container-large">', 'see sk-learn-classification-tutorial-part-2-notes', 'https://example.sk/sk-clanok-o-niecom-dlhom-2026-12-28', 'https://example.com/a.b.c', '2026-01-01T00:00:00.000Z', 'eyJ', 'x'.repeat(5000)]) {
    assert.equal(valueLooksSecret(value), false, value.slice(0, 24));
  }
});

test('patterns: exact names and * wildcards', () => {
  assert.deepEqual(parsePatterns(' draft*  cache, ui.* '), ['draft*', 'cache', 'ui.*']);
  assert.deepEqual(parsePatterns(null), []);
  assert.equal(matchesPattern('draft-1', 'draft*'), true);
  assert.equal(matchesPattern('mydraft', 'draft*'), false);
  assert.equal(matchesPattern('cache', 'cache'), true);
  assert.equal(matchesPattern('cache2', 'cache'), false);
  assert.equal(matchesPattern('a.b(c)', 'a.b(c)'), true, 'regex characters are literal');
  assert.equal(matchesPattern('axb', 'a.b'), false);
  assert.equal(matchesPattern('anything', '*'), true);
  assert.equal(matchesPattern('user:42:prefs', 'user:*:prefs'), true);
});

test('explicit choices override the guesses, and portable wins', () => {
  assert.equal(isLocal('token', 'abc'), true);
  assert.equal(isLocal('token', 'abc', { local: [], portable: ['token'] }), false);
  assert.equal(isLocal('notes', 'hello', { local: ['notes'], portable: [] }), true);
  assert.equal(isLocal('notes', 'hello', { local: ['notes'], portable: ['n*'] }), false);
  assert.equal(isLocal('settings', 'sk-' + 'a1B2'.repeat(12)), true);
  assert.equal(isLocal('settings', null), false);
  assert.equal(isLocal('todos', '[]'), false);
});
