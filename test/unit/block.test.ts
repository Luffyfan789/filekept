import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlockError, emptyBlock, locateBlock, parseBlock, readSource, record, serializeBlock, writeSource, type Block } from '../../src/core/block.ts';

const page = (inner: string, attributes = 'type="application/json" id="filekept"'): string =>
  `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<script ${attributes}>${inner}</script>\n<script>app()</script>\n</head>\n<body>hello</body>\n</html>\n`;

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof BlockError) return error.code;
    throw error;
  }
  return 'no error';
};

const block = (data: Record<string, string>, extra: Partial<Block> = {}): Block => ({ v: 1, rev: 0, data: Object.assign(record(), data), ...extra });

test('an empty or missing body is an empty block', () => {
  for (const text of ['', '  \n ', '{}']) {
    const parsed = parseBlock(text);
    assert.deepEqual([parsed.v, parsed.rev, Object.keys(parsed.data), parsed.id], [1, 0, [], undefined]);
  }
});

test('a block round-trips through serialize and parse', () => {
  const original = block({ b: '2', a: '1', 'weird key': 'x' }, { id: 'abc123def4', rev: 7, conflicts: [{ key: 'a', value: null, at: '2026-01-01T00:00:00.000Z' }] });
  const parsed = parseBlock(serializeBlock(original));
  assert.deepEqual({ ...parsed, data: { ...parsed.data } }, { ...original, data: { ...original.data } });
});

test('keys are written sorted, so the same data always gives the same bytes', () => {
  assert.equal(serializeBlock(block({ b: '2', a: '1' })), serializeBlock(block({ a: '1', b: '2' })));
  assert.ok(serializeBlock(block({ b: '2', a: '1' })).indexOf('"a"') < serializeBlock(block({ b: '2', a: '1' })).indexOf('"b"'));
});

test('nothing in a value can end the script element or open a comment', () => {
  const hostile = '</script><script>alert(1)</script><!-- <![CDATA[ </SCRIPT >';
  const text = serializeBlock(block({ [hostile]: hostile }));
  assert.equal(text.includes('<'), false);
  const parsed = parseBlock(text);
  assert.equal(parsed.data[hostile], hostile);
  // And inside a real document, the block still ends where it should.
  const source = writeSource(page('{}'), locateBlock(page('{}')), block({ k: hostile }));
  assert.equal(readSource(source).block.data.k, hostile);
  assert.ok(source.endsWith('<script>app()</script>\n</head>\n<body>hello</body>\n</html>\n'));
});

test('awkward strings survive: empty, unicode, lone surrogates, control characters', () => {
  const values = ['', ' ', '\u0000', '\u2028\u2029', '\ud800', 'caf\u00e9 \ud83d\ude00', '\\"\\n', 'line\nbreak\r\n', 'x'.repeat(50_000)];
  const data = Object.fromEntries(values.map((value, index) => ['k' + index, value]));
  const parsed = parseBlock(serializeBlock(block(data)));
  for (const [key, value] of Object.entries(data)) assert.equal(parsed.data[key], value, key);
});

test('with ascii output the text has no character above 0x7f', () => {
  const text = serializeBlock(block({ 'cl\u00e9': 'caf\u00e9 \ud83d\ude00 \u2028' }), { ascii: true });
  assert.equal(/[^\x00-\x7f]/.test(text), false);
  assert.equal(parseBlock(text).data['cl\u00e9'], 'caf\u00e9 \ud83d\ude00 \u2028');
});

test('keys that collide with Object.prototype are ordinary keys', () => {
  const data = { __proto__: 'p', constructor: 'c', toString: 't', hasOwnProperty: 'h' };
  const input = record();
  for (const [key, value] of Object.entries(data)) input[key] = value;
  input['__proto__'] = 'p';
  const parsed = parseBlock(serializeBlock({ v: 1, rev: 0, data: input }));
  assert.deepEqual(Object.keys(parsed.data).sort(), ['__proto__', 'constructor', 'hasOwnProperty', 'toString']);
  assert.equal(parsed.data['__proto__'], 'p');
  assert.equal(Object.getPrototypeOf(parsed.data), null);
});

test('damaged blocks are reported, each with its own code', () => {
  assert.equal(code(() => parseBlock('{"v":1,"rev":0,"data":{oops}}')), 'bad-json');
  assert.equal(code(() => parseBlock('[1,2]')), 'bad-shape');
  assert.equal(code(() => parseBlock('{"v":1,"rev":0,"data":{"a":1}}')), 'bad-shape');
  assert.equal(code(() => parseBlock('{"v":1,"rev":-1,"data":{}}')), 'bad-shape');
  assert.equal(code(() => parseBlock('{"v":1,"rev":1.5,"data":{}}')), 'bad-shape');
  assert.equal(code(() => parseBlock('{"v":1,"rev":0,"data":[]}')), 'bad-shape');
  assert.equal(code(() => parseBlock('{"v":2,"rev":0,"data":{}}')), 'newer-format');
});

test('the block is found whatever the attribute order or quoting', () => {
  for (const attributes of ['type="application/json" id="filekept"', 'id="filekept" type="application/json"', "id='filekept' type='application/json'", 'id=filekept type=application/json', 'ID="filekept" TYPE="application/json" data-x="1"']) {
    assert.deepEqual({ ...readSource(page('{"v":1,"rev":3,"data":{"a":"1"}}', attributes)).block.data }, { a: '1' }, attributes);
  }
});

test('other scripts are not mistaken for the block', () => {
  assert.equal(code(() => locateBlock('<script id="filekept-other" type="application/json">{}</script>')), 'no-block');
  assert.equal(code(() => locateBlock('<script data-id="filekept">x</script>')), 'no-block');
  assert.equal(code(() => locateBlock('<p>no script here</p>')), 'no-block');
  assert.equal(code(() => locateBlock('<script id="filekept">not json</script>')), 'not-json-type');
  assert.equal(code(() => locateBlock('<script type="application/json" id="filekept">{}')), 'unterminated');
});

test('writing changes only the inside of the block', () => {
  const source = page('\n{"v":1,"rev":1,"data":{"a":"1"}}\n');
  const { location } = readSource(source);
  const next = writeSource(source, location, block({ a: '2', b: '3' }, { rev: 2, id: 'abcdefghij' }));
  const after = readSource(next);
  assert.equal(next.slice(0, after.location.start), source.slice(0, location.start));
  assert.equal(next.slice(after.location.end), source.slice(location.end));
  assert.deepEqual({ ...after.block.data }, { a: '2', b: '3' });
  assert.equal(after.block.rev, 2);
});

test('writing keeps the line endings of the file', () => {
  const source = page('{}').replace(/\n/g, '\r\n');
  const next = writeSource(source, locateBlock(source), block({ a: '1', b: '2' }));
  assert.equal(/[^\r]\n/.test(next), false);
  assert.equal(readSource(next).block.data.b, '2');
});

test('writing the same block twice gives the same text', () => {
  const source = page('{}');
  const once = writeSource(source, locateBlock(source), block({ a: '1' }, { rev: 1 }));
  const twice = writeSource(once, locateBlock(once), block({ a: '1' }, { rev: 1 }));
  assert.equal(twice, once);
});

test('an empty block is what a fresh file carries', () => {
  assert.deepEqual({ ...emptyBlock(), data: {} }, { v: 1, rev: 0, data: {} });
});
