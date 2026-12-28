/** Reading and writing the linked file, and remembering its handle between visits. */

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class NotUtf8Error extends Error {}

export function decode(bytes: ArrayBuffer): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new NotUtf8Error('This file is not UTF-8. filekept only writes UTF-8 files.');
  }
}

export interface FileText {
  text: string;
  lastModified: number;
  size: number;
}

export async function readFile(handle: FileSystemFileHandle): Promise<FileText> {
  const file = await handle.getFile();
  return { text: decode(await file.arrayBuffer()), lastModified: file.lastModified, size: file.size };
}

export async function writeFile(handle: FileSystemFileHandle, text: string): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

const DATABASE = 'filekept';
const TABLE = 'handles';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(TABLE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, action: (table: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = action(database.transaction(TABLE, mode).objectStore(TABLE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    database.close();
  }
}

/** The handle remembered for a page path, if any. Never throws. */
export async function recallHandle(path: string): Promise<FileSystemFileHandle | null> {
  try {
    const handle = await run<unknown>('readonly', (table) => table.get(path));
    return handle instanceof FileSystemFileHandle ? handle : null;
  } catch {
    return null;
  }
}

export async function rememberHandle(path: string, handle: FileSystemFileHandle): Promise<void> {
  try {
    await run('readwrite', (table) => table.put(handle, path));
  } catch {
    // The link then lasts for this visit only.
  }
}

export async function forgetHandle(path: string): Promise<void> {
  try {
    await run('readwrite', (table) => table.delete(path));
  } catch {
    // Nothing to forget.
  }
}
