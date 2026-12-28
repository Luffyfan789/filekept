/**
 * The data block: a JSON script element inside the HTML file.
 *
 *   <script type="application/json" id="filekept">{ "v": 1, "rev": 3, "data": { ... } }</script>
 *
 * Everything here works on source text and is pure, so the browser runtime,
 * the CLI and the tests share one implementation.
 */

export const BLOCK_ID = 'filekept';
export const FORMAT_VERSION = 1;

/** A value that lost a merge. It is kept in the file so nothing is dropped silently. */
export interface Conflict {
  key: string;
  /** The other side's value. `null` means the other side removed the key. */
  value: string | null;
  /** ISO 8601 time the conflict was detected. */
  at: string;
}

export interface Block {
  v: typeof FORMAT_VERSION;
  /** Random identifier assigned on first save. Used to refuse linking the wrong file. */
  id?: string;
  /** Incremented on every write. */
  rev: number;
  data: Record<string, string>;
  conflicts?: Conflict[];
}

export type BlockErrorCode = 'no-block' | 'not-json-type' | 'unterminated' | 'bad-json' | 'bad-shape' | 'newer-format';

export class BlockError extends Error {
  readonly code: BlockErrorCode;
  constructor(code: BlockErrorCode, message: string) {
    super(message);
    this.name = 'BlockError';
    this.code = code;
  }
}

/** Where the block's JSON text sits in a source string: `source.slice(start, end)`. */
export interface BlockLocation {
  /** Index of the `<` of the opening tag. */
  tagStart: number;
  /** Index just after the `>` of the opening tag. */
  start: number;
  /** Index of the `<` of the closing tag. */
  end: number;
  /** Index just after the `>` of the closing tag. */
  tagEnd: number;
}

// The id is matched as an attribute of a script start tag. Built from pieces so
// that this module's own compiled text never contains something the pattern matches.
const OPEN_TAG = new RegExp('<' + 'script\\b(?=[^>]*\\sid\\s*=\\s*(?:"' + BLOCK_ID + '"|\'' + BLOCK_ID + '\'|' + BLOCK_ID + '(?=[\\s>])))[^>]*>', 'i');
const CLOSE_TAG = new RegExp('<' + '/script\\s*>', 'i');
const JSON_TYPE = /\stype\s*=\s*["']?application\/json["']?/i;

/** A record with no prototype, so a storage key such as "__proto__" is an ordinary key. */
export function record(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

export function emptyBlock(): Block {
  return { v: FORMAT_VERSION, rev: 0, data: record() };
}

/** Locate the block in HTML source. Throws {@link BlockError} when there is none. */
export function locateBlock(source: string): BlockLocation {
  const open = OPEN_TAG.exec(source);
  if (!open) throw new BlockError('no-block', 'No filekept data block found in this file.');
  if (!JSON_TYPE.test(open[0])) {
    throw new BlockError('not-json-type', 'The element with id "filekept" is not a JSON script (type="application/json").');
  }
  const start = open.index + open[0].length;
  const close = CLOSE_TAG.exec(source.slice(start));
  if (!close) throw new BlockError('unterminated', 'The filekept data block is never closed.');
  const end = start + close.index;
  return { tagStart: open.index, start, end, tagEnd: end + close[0].length };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse the JSON text of a block. An empty block (`{}` or whitespace) is valid. */
export function parseBlock(text: string): Block {
  const trimmed = text.trim();
  if (trimmed === '') return emptyBlock();
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    throw new BlockError('bad-json', `The filekept data block is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(raw)) throw new BlockError('bad-shape', 'The filekept data block must be a JSON object.');
  if (raw.v !== undefined && raw.v !== FORMAT_VERSION) {
    if (typeof raw.v === 'number' && raw.v > FORMAT_VERSION) {
      throw new BlockError('newer-format', `This file uses data format ${raw.v}; this version of filekept reads format ${FORMAT_VERSION}. Update filekept.`);
    }
    throw new BlockError('bad-shape', 'The filekept data block has an unknown "v" value.');
  }
  const data = record();
  if (raw.data !== undefined) {
    if (!isRecord(raw.data)) throw new BlockError('bad-shape', 'The "data" field of the filekept data block must be an object.');
    for (const [key, value] of Object.entries(raw.data)) {
      if (typeof value !== 'string') {
        throw new BlockError('bad-shape', `The value of "${key}" must be a string, as in localStorage.`);
      }
      data[key] = value;
    }
  }
  const block: Block = { v: FORMAT_VERSION, rev: 0, data };
  if (raw.rev !== undefined) {
    if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev) || raw.rev < 0) {
      throw new BlockError('bad-shape', 'The "rev" field of the filekept data block must be a non-negative integer.');
    }
    block.rev = raw.rev;
  }
  if (typeof raw.id === 'string' && raw.id !== '') block.id = raw.id;
  if (Array.isArray(raw.conflicts)) {
    const conflicts: Conflict[] = [];
    for (const item of raw.conflicts) {
      if (isRecord(item) && typeof item.key === 'string' && (typeof item.value === 'string' || item.value === null)) {
        conflicts.push({ key: item.key, value: item.value, at: typeof item.at === 'string' ? item.at : '' });
      }
    }
    if (conflicts.length > 0) block.conflicts = conflicts;
  }
  return block;
}

export interface SerializeOptions {
  /** Escape every non-ASCII character. Needed when the document is not UTF-8. */
  ascii?: boolean;
  /** Line ending to use. Defaults to `\n`. */
  newline?: string;
}

/**
 * Serialize a block as JSON that is safe inside a script element: one storage
 * key per line and in sorted order (so diffs stay small), with every `<`
 * escaped so the text can never close its own element or open a comment.
 */
export function serializeBlock(block: Block, options: SerializeOptions = {}): string {
  const data = record();
  for (const key of Object.keys(block.data).sort()) data[key] = block.data[key] as string;
  const ordered: Record<string, unknown> = { v: FORMAT_VERSION };
  if (block.id !== undefined) ordered.id = block.id;
  ordered.rev = block.rev;
  ordered.data = data;
  if (block.conflicts !== undefined && block.conflicts.length > 0) ordered.conflicts = block.conflicts;
  let json = JSON.stringify(ordered, null, 1).replace(/</g, '\\u003c');
  if (options.ascii === true) {
    json = json.replace(/[\u0080-\uffff]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  }
  const newline = options.newline ?? '\n';
  return newline === '\n' ? json : json.replace(/\n/g, newline);
}

/** The line ending a source text uses. */
export function detectNewline(source: string): string {
  return source.includes('\r\n') ? '\r\n' : '\n';
}

export interface ReadResult {
  block: Block;
  location: BlockLocation;
}

/** Locate and parse the block of an HTML source. */
export function readSource(source: string): ReadResult {
  const location = locateBlock(source);
  return { block: parseBlock(source.slice(location.start, location.end)), location };
}

/**
 * Return `source` with the block's content replaced. Only the characters
 * between the block's tags change; the result is verified by reading it back.
 */
export function writeSource(source: string, location: BlockLocation, block: Block, options: SerializeOptions = {}): string {
  const newline = options.newline ?? detectNewline(source);
  const json = serializeBlock(block, { ...options, newline });
  const next = source.slice(0, location.start) + newline + json + newline + source.slice(location.end);
  const check = readSource(next);
  if (check.location.tagStart !== location.tagStart || JSON.stringify(check.block.data) !== JSON.stringify(sorted(block.data))) {
    throw new BlockError('bad-shape', 'Internal check failed: the rewritten file does not read back as written. Nothing was saved.');
  }
  return next;
}

function sorted(data: Record<string, string>): Record<string, string> {
  const out = record();
  for (const key of Object.keys(data).sort()) out[key] = data[key] as string;
  return out;
}

/** A short random identifier for a file. */
export function newId(): string {
  const bytes = new Uint8Array(9);
  globalThis.crypto.getRandomValues(bytes);
  let id = '';
  for (const byte of bytes) id += byte.toString(36).padStart(2, '0');
  return id;
}
