/**
 * Node API: read and change the data stored in an HTML file, and add or
 * remove the runtime. All functions take and return source text.
 */
import { readFileSync } from 'node:fs';
import { BlockError, readSource, writeSource, type Block, type Conflict } from './core/block.ts';
import { inject as injectRuntime, runtimeVersion, strip, type InjectOptions, type InjectResult, type StripOptions, type StripResult } from './node/inject.ts';
import { VERSION } from './version.ts';

export { BlockError, VERSION, strip };
export type { Block, Conflict, InjectResult, StripOptions, StripResult };

let cachedRuntime: string | null = null;

/** The minified runtime that `add` inlines. */
export function runtimeSource(): string {
  if (cachedRuntime !== null) return cachedRuntime;
  for (const candidate of ['./filekept.min.js', '../dist/filekept.min.js']) {
    try {
      cachedRuntime = readFileSync(new URL(candidate, import.meta.url), 'utf8').trim();
      return cachedRuntime;
    } catch {
      // Try the next location.
    }
  }
  throw new Error('The filekept runtime is missing. Run "npm run build" first.');
}

/** Add the runtime to an HTML source (or update it). The runtime defaults to this package's build. */
export function inject(html: string, options: Partial<InjectOptions> = {}): InjectResult {
  return injectRuntime(html, { ...options, runtime: options.runtime ?? runtimeSource() });
}

/** The data stored in an HTML source. */
export function readData(html: string): Record<string, string> {
  return readSource(html).block.data;
}

/**
 * Set or remove keys in an HTML source and return the new source. A `null`
 * value removes the key. The revision is incremented so an open page notices.
 */
export function writeData(html: string, changes: Readonly<Record<string, string | null>>): string {
  const { block, location } = readSource(html);
  const data = block.data;
  let changed = false;
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) {
      if (key in data) {
        delete data[key];
        changed = true;
      }
    } else if (data[key] !== value) {
      data[key] = value;
      changed = true;
    }
  }
  if (!changed) return html;
  return writeSource(html, location, { ...block, rev: block.rev + 1, data });
}

export interface FileInfo {
  hasBlock: boolean;
  /** Version of the inlined runtime, or null when the runtime is absent. */
  runtime: string | null;
  id: string | null;
  rev: number;
  keys: { key: string; bytes: number }[];
  conflicts: Conflict[];
}

/** What a source holds, without changing it. */
export function info(html: string): FileInfo {
  const runtime = runtimeVersion(html);
  let block: Block;
  try {
    block = readSource(html).block;
  } catch (error) {
    if (error instanceof BlockError && error.code === 'no-block') {
      return { hasBlock: false, runtime, id: null, rev: 0, keys: [], conflicts: [] };
    }
    throw error;
  }
  const keys = Object.keys(block.data)
    .sort()
    .map((key) => ({ key, bytes: Buffer.byteLength(block.data[key] as string, 'utf8') }));
  return { hasBlock: true, runtime, id: block.id ?? null, rev: block.rev, keys, conflicts: block.conflicts ?? [] };
}
