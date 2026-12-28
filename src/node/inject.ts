/**
 * Adding the runtime to an HTML file, updating it and removing it.
 * Works on source text so that nothing else in the file changes.
 */
import { BLOCK_ID, BlockError, detectNewline, emptyBlock, locateBlock, readSource, serializeBlock } from '../core/block.ts';
import { VERSION } from '../version.ts';

export interface InjectOptions {
  /** The minified runtime source to inline. */
  runtime: string;
  /** Keys (patterns with `*`) that must stay on the device. */
  local?: readonly string[];
  /** Keys that must be stored in the file even if they look like credentials. */
  portable?: readonly string[];
  /** Bring in keys the browser already holds, the first time the app reads them. */
  adopt?: boolean;
  /** `none` hides the status control. */
  ui?: 'pill' | 'none';
  position?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
}

export interface InjectResult {
  html: string;
  action: 'added' | 'updated' | 'unchanged';
  /** Things the user should know, for example an unusual document layout. */
  warnings: string[];
}

const RUNTIME_TAG = new RegExp('<' + 'script\\b(?=[^>]*\\sdata-filekept\\b)([^>]*)>[\\s\\S]*?<' + '/script\\s*>', 'i');
const SCAN = /<!--[\s\S]*?-->|<(!doctype|html|head|meta|script)\b[^>]*>/gi;

function attribute(name: string, value: string): string {
  return ` ${name}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
}

function readAttribute(tagAttributes: string, name: string): string | null {
  const match = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i').exec(tagAttributes);
  if (!match) return null;
  return (match[1] ?? match[2] ?? '').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

function runtimeTag(options: InjectOptions, previousAttributes: string | null): string {
  if (/<\/script/i.test(options.runtime) || options.runtime.includes('<!--')) {
    throw new Error('The runtime source cannot be inlined safely (it contains a script end tag or a comment opener).');
  }
  const keep = (name: string): string | null => (previousAttributes === null ? null : readAttribute(previousAttributes, name));
  const local = options.local !== undefined ? options.local.join(' ') : keep('data-local');
  const portable = options.portable !== undefined ? options.portable.join(' ') : keep('data-portable');
  const adopt = options.adopt !== undefined ? options.adopt : keep('data-adopt') !== null;
  const ui = options.ui !== undefined ? options.ui : keep('data-ui');
  const position = options.position !== undefined ? options.position : keep('data-position');
  let attributes = attribute('data-filekept', VERSION);
  if (local !== null && local !== '') attributes += attribute('data-local', local);
  if (portable !== null && portable !== '') attributes += attribute('data-portable', portable);
  if (adopt) attributes += attribute('data-adopt', 'first-open');
  if (ui !== null && ui !== 'pill' && ui !== '') attributes += attribute('data-ui', ui);
  if (position !== null && position !== 'bottom-right' && position !== '') attributes += attribute('data-position', position);
  return '<' + 'script' + attributes + '>' + options.runtime + '<' + '/script>';
}

function blockTag(newline: string): string {
  return '<' + `script type="application/json" id="${BLOCK_ID}">` + newline + serializeBlock(emptyBlock(), { newline }) + newline + '<' + '/script>';
}

interface Layout {
  /** Where to insert when nothing of ours is in the file yet. */
  index: number;
  /** True when a charset declaration comes after the insertion point. */
  charsetAfter: boolean;
}

function findLayout(source: string): Layout {
  let afterDoctype = -1;
  let afterHtml = -1;
  let afterHead = -1;
  let afterCharset = -1;
  let firstScript = -1;
  let lateCharset = false;
  SCAN.lastIndex = 0;
  for (let match = SCAN.exec(source); match !== null; match = SCAN.exec(source)) {
    const tag = match[1]?.toLowerCase();
    if (tag === undefined) continue; // a comment
    const end = match.index + match[0].length;
    if (tag === 'script') {
      if (firstScript < 0) firstScript = match.index;
    } else if (tag === 'meta') {
      if (!/charset/i.test(match[0])) continue;
      if (firstScript < 0 && afterCharset < 0) afterCharset = end;
      else if (firstScript >= 0) lateCharset = true;
    } else if (firstScript < 0) {
      if (tag === '!doctype' && afterDoctype < 0) afterDoctype = end;
      else if (tag === 'html' && afterHtml < 0) afterHtml = end;
      else if (tag === 'head' && afterHead < 0) afterHead = end;
    }
  }
  const index = afterCharset >= 0 ? afterCharset : afterHead >= 0 ? afterHead : afterHtml >= 0 ? afterHtml : afterDoctype >= 0 ? afterDoctype : 0;
  return { index, charsetAfter: afterCharset < 0 && lateCharset };
}

function tryLocate(source: string): ReturnType<typeof locateBlock> | null {
  try {
    return locateBlock(source);
  } catch (error) {
    if (error instanceof BlockError && error.code === 'no-block') return null;
    throw error;
  }
}

/** Add the runtime to an HTML source, or bring an existing one up to date. Idempotent. */
export function inject(source: string, options: InjectOptions): InjectResult {
  const newline = detectNewline(source);
  const warnings: string[] = [];
  const existing = RUNTIME_TAG.exec(source);
  const block = tryLocate(source);

  if (existing) {
    const tag = runtimeTag(options, existing[1] ?? '');
    let next = source.slice(0, existing.index) + tag + source.slice(existing.index + existing[0].length);
    if (block === null) {
      next = next.slice(0, existing.index) + blockTag(newline) + newline + next.slice(existing.index);
      warnings.push('The data block was missing and has been recreated empty.');
    } else if (block.tagStart > existing.index) {
      throw new Error('The filekept data block comes after the filekept script. It must come before it; move it or run "filekept remove" then "filekept add".');
    } else {
      readSource(source); // Fail loudly on a damaged block instead of updating around it.
    }
    return { html: next, action: next === source ? 'unchanged' : 'updated', warnings };
  }

  if (block !== null) {
    // A block without a runtime (hand-written, or left by "remove"): add the runtime right after it.
    readSource(source);
    const tag = runtimeTag(options, null);
    return { html: source.slice(0, block.tagEnd) + newline + tag + source.slice(block.tagEnd), action: 'added', warnings };
  }

  const layout = findLayout(source);
  if (layout.charsetAfter) {
    warnings.push('A <meta charset> appears after the first script. Move it to the top of <head> so the browser still sees it early.');
  }
  const before = source.slice(0, layout.index);
  const after = source.slice(layout.index);
  const lead = before === '' || before.endsWith('\n') ? '' : newline;
  const trail = after.startsWith('\n') || after.startsWith('\r\n') ? '' : newline;
  const html = before + lead + blockTag(newline) + newline + runtimeTag(options, null) + trail + after;
  return { html, action: 'added', warnings };
}

export interface StripOptions {
  /** Also delete the data block, with whatever it holds. */
  purge?: boolean;
}

export interface StripResult {
  html: string;
  removedRuntime: boolean;
  removedBlock: boolean;
  /** Number of keys left in the file's data block. */
  keptKeys: number;
}

function cut(source: string, start: number, end: number): string {
  // Take one line break with the element so no blank line is left behind.
  let stop = end;
  if (source.startsWith('\r\n', stop)) stop += 2;
  else if (source.startsWith('\n', stop)) stop += 1;
  return source.slice(0, start) + source.slice(stop);
}

/** Remove the runtime. The data block is kept when it holds data, unless `purge` is set. */
export function strip(source: string, options: StripOptions = {}): StripResult {
  let html = source;
  let removedRuntime = false;
  const existing = RUNTIME_TAG.exec(html);
  if (existing) {
    html = cut(html, existing.index, existing.index + existing[0].length);
    removedRuntime = true;
  }
  const block = tryLocate(html);
  let removedBlock = false;
  let keptKeys = 0;
  if (block !== null) {
    let keys = 0;
    try {
      keys = Object.keys(readSource(html).block.data).length;
    } catch {
      keys = 1; // Unreadable: treat it as holding something worth keeping.
    }
    if (keys === 0 || options.purge === true) {
      html = cut(html, block.tagStart, block.tagEnd);
      removedBlock = true;
    } else {
      keptKeys = keys;
    }
  }
  return { html, removedRuntime, removedBlock, keptKeys };
}

/** The version of the runtime inlined in a source, or null when there is none. */
export function runtimeVersion(source: string): string | null {
  const existing = RUNTIME_TAG.exec(source);
  if (!existing) return null;
  return readAttribute(existing[1] ?? '', 'data-filekept') ?? '';
}
