/**
 * The object that takes the place of `window.localStorage`. It reads and
 * writes a {@link Store} and follows Chrome's Storage behaviour closely enough
 * to be tested side by side with the browser's own `sessionStorage`.
 *
 * The Storage methods themselves are patched on `Storage.prototype`: called on
 * our object they use the store, called on anything else they run the
 * browser's original. This keeps `Storage.prototype.getItem.call(localStorage,
 * key)` working, and code that wraps the prototype methods keeps seeing every
 * call.
 */
import type { NativeArea, Store } from './store.ts';

const proto = Storage.prototype;
const METHODS = ['getItem', 'setItem', 'removeItem', 'clear', 'key'] as const;
type Method = (typeof METHODS)[number];
type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

// Captured when the script starts, before the page can replace them.
const original = Object.fromEntries(METHODS.map((name) => [name, proto[name] as AnyFunction])) as Record<Method, AnyFunction>;
const originalLength = Object.getOwnPropertyDescriptor(proto, 'length')?.get as ((this: unknown) => number) | undefined;

/** The browser's real storage, reached through the original methods whatever the page does to the prototype later. */
export function nativeArea(real: Storage): NativeArea {
  return {
    get length() {
      return originalLength ? originalLength.call(real) : 0;
    },
    key: (index) => original.key.call(real, index) as string | null,
    getItem: (key) => original.getItem.call(real, key) as string | null,
    setItem: (key, value) => void original.setItem.call(real, key, value),
    removeItem: (key) => void original.removeItem.call(real, key),
  };
}

function required(name: string, wanted: number, given: number): void {
  if (given < wanted) {
    throw new TypeError(`Failed to execute '${name}' on 'Storage': ${wanted} argument${wanted > 1 ? 's' : ''} required, but only ${given} present.`);
  }
}

// String conversion as Web IDL does it: a symbol is a TypeError.
const text = (value: unknown): string => '' + (value as string);

export function createStorage(store: Store): Storage {
  const ours = new WeakSet<object>();
  const mine = (value: unknown): boolean => typeof value === 'object' && value !== null && ours.has(value);

  const implementations: Record<Method, (args: unknown[]) => unknown> = {
    getItem(args) {
      required('getItem', 1, args.length);
      return store.get(text(args[0]));
    },
    setItem(args) {
      required('setItem', 2, args.length);
      store.set(text(args[0]), text(args[1]));
      return undefined;
    },
    removeItem(args) {
      required('removeItem', 1, args.length);
      store.remove(text(args[0]));
      return undefined;
    },
    clear() {
      store.clear();
      return undefined;
    },
    key(args) {
      required('key', 1, args.length);
      return store.keys()[(args[0] as number) >>> 0] ?? null;
    },
  };

  for (const name of METHODS) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (descriptor === undefined) continue;
    const native = original[name];
    const implementation = implementations[name];
    // An object literal method gets the right `name` and has no `prototype`, like the original.
    const replacement = {
      [name](this: unknown, ...args: unknown[]): unknown {
        return mine(this) ? implementation(args) : native.apply(this, args);
      },
    }[name] as AnyFunction;
    Object.defineProperty(replacement, 'length', { value: native.length, configurable: true });
    Object.defineProperty(proto, name, { ...descriptor, value: replacement });
  }
  const length = Object.getOwnPropertyDescriptor(proto, 'length');
  if (length !== undefined && originalLength !== undefined) {
    Object.defineProperty(proto, 'length', {
      ...length,
      get(this: unknown): number {
        return mine(this) ? store.keys().length : originalLength.call(this);
      },
    });
  }

  // A real Storage prototype, so `instanceof Storage` and `toString()` hold.
  // Properties set on the target itself are what Chrome calls expandos:
  // ordinary properties that are not stored (symbols, and names that collide
  // with something on the prototype chain).
  const target = Object.create(proto) as Storage;
  const own = (property: string | symbol): boolean => Object.prototype.hasOwnProperty.call(target, property);
  const inherited = (property: string | symbol): boolean => property in proto;

  const proxy: Storage = new Proxy(target, {
    get(_, property, receiver) {
      if (typeof property === 'symbol' || own(property) || inherited(property)) return Reflect.get(target, property, receiver);
      return store.get(property) ?? undefined;
    },
    set(_, property, value, receiver) {
      if (typeof property === 'symbol' || own(property) || inherited(property)) return Reflect.set(target, property, value, receiver === proxy ? target : receiver);
      store.set(property, text(value));
      return true;
    },
    has(_, property) {
      return own(property) || inherited(property) || (typeof property === 'string' && store.has(property));
    },
    deleteProperty(_, property) {
      if (own(property)) return Reflect.deleteProperty(target, property);
      if (typeof property === 'string' && !inherited(property) && store.has(property)) store.remove(property);
      return true;
    },
    ownKeys() {
      // Every stored key is listed, as in Chrome, including names that also exist on the prototype.
      return [...store.keys().filter((key) => !own(key)), ...Reflect.ownKeys(target)];
    },
    getOwnPropertyDescriptor(_, property) {
      if (own(property)) return Reflect.getOwnPropertyDescriptor(target, property);
      // A stored key hidden by a prototype member is not an own property in Chrome either.
      if (typeof property !== 'string' || inherited(property) || !store.has(property)) return undefined;
      return { value: store.get(property), writable: true, enumerable: true, configurable: true };
    },
    defineProperty(_, property, descriptor) {
      if (typeof property === 'symbol' || own(property) || inherited(property)) return Reflect.defineProperty(target, property, descriptor);
      if (!('value' in descriptor)) return false;
      store.set(property, text(descriptor.value));
      return true;
    },
    preventExtensions() {
      return false; // Object.preventExtensions(localStorage) throws in browsers too.
    },
  });
  ours.add(proxy);
  return proxy;
}
