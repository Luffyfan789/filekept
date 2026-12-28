/**
 * A model of one browser with several tabs open on the same file, for testing
 * the store without a browser: a shared storage area whose change events are
 * queued per tab and delivered when the test says so, and a "disk" holding the
 * file's data block. That makes every interleaving of tabs reproducible.
 */
import type { Block } from '../../src/core/block.ts';
import { Store, type Change, type NativeArea } from '../../src/runtime/store.ts';

interface StorageEventLike {
  key: string | null;
  newValue: string | null;
}

export interface PendingSave {
  tab: Tab;
  block: Block;
  written: ReturnType<Store['compose']>['written'];
}

const clone = (block: Block): Block => JSON.parse(JSON.stringify(block)) as Block;

export class Machine {
  /** The browser's real localStorage for this origin. */
  readonly items = new Map<string, string>();
  readonly tabs: Tab[] = [];
  /** The data block of the file on disk. */
  disk: Block;
  /** Largest total size the storage accepts, in characters. */
  quota = Infinity;
  /** A clock that moves with every look at it, so that every write has its own time. */
  clock = 1000;
  readonly path: string;

  constructor(data: Record<string, string> = {}, block: Partial<Block> = {}, path = '/home/me/app.html') {
    this.disk = { v: 1, rev: 0, data: { ...data }, ...block };
    this.path = path;
  }

  /** Open the file in a new tab. A linked tab can read and write the file. */
  open(options: { linked?: boolean; local?: string[]; adopt?: boolean; journal?: boolean } = {}): Tab {
    const tab = new Tab(this, options);
    this.tabs.push(tab);
    return tab;
  }

  /** Change the file from outside the browser, as an editor or another device would. */
  edit(key: string, value: string | null, bumpRev = true): void {
    if (value === null) delete this.disk.data[key];
    else this.disk.data[key] = value;
    if (bumpRev) this.disk.rev += 1;
  }

  /** Deliver every queued storage event, until no tab has any left. */
  settle(): void {
    for (let round = 0; round < 100; round++) {
      let delivered = false;
      for (const tab of this.tabs) delivered = tab.deliver() > 0 || delivered;
      if (!delivered) return;
    }
    throw new Error('storage events never settle: tabs keep writing in reaction to each other');
  }

  /** Entries of the storage area whose key contains `part`. */
  entries(part: string): [string, string][] {
    return [...this.items].filter(([key]) => key.includes(part));
  }

  area(owner: Tab): NativeArea {
    const machine = this;
    const notify = (key: string, newValue: string | null): void => {
      for (const tab of machine.tabs) if (tab !== owner && !tab.closed) tab.queue.push({ key, newValue });
    };
    return {
      get length() {
        return machine.items.size;
      },
      key: (index) => [...machine.items.keys()][index] ?? null,
      getItem: (key) => machine.items.get(key) ?? null,
      setItem(key, value) {
        const old = machine.items.get(key);
        if (old === value) return;
        let size = key.length + value.length;
        for (const [k, v] of machine.items) if (k !== key) size += k.length + v.length;
        if (size > machine.quota) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        machine.items.set(key, value);
        notify(key, value);
      },
      removeItem(key) {
        if (machine.items.delete(key)) notify(key, null);
      },
    };
  }
}

export class Tab {
  store: Store;
  readonly queue: StorageEventLike[] = [];
  /** Changes the page was told about through `storage` events. */
  readonly seen: Change[] = [];
  /** How many times the store reported a change made by this tab's own page. */
  writes = 0;
  closed = false;
  linked: boolean;
  private readonly machine: Machine;
  private readonly options: { local?: string[]; adopt?: boolean; journal?: boolean };

  constructor(machine: Machine, options: { linked?: boolean; local?: string[]; adopt?: boolean; journal?: boolean }) {
    this.machine = machine;
    this.options = options;
    this.linked = options.linked ?? false;
    this.store = this.load();
  }

  private load(): Store {
    const store = new Store(clone(this.machine.disk), {
      native: this.machine.area(this),
      path: this.machine.path,
      policy: { local: this.options.local ?? [], portable: [] },
      adopt: this.options.adopt ?? false,
      ...(this.options.journal === undefined ? {} : { journal: this.options.journal }),
      onWrite: () => {
        this.writes += 1;
      },
      now: () => (this.machine.clock += 1),
    });
    store.durable = this.linked;
    return store;
  }

  /** Reload the page: it reads the file as it is now and keeps nothing in memory. */
  reload(): void {
    this.queue.length = 0;
    this.seen.length = 0;
    this.store = this.load();
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
  }

  // What the page does

  get(key: string): string | null {
    return this.store.get(key);
  }

  set(key: string, value: string): void {
    this.store.set(key, value);
  }

  remove(key: string): void {
    this.store.remove(key);
  }

  /** The portable data as the page sees it. */
  view(): Record<string, string> {
    return Object.fromEntries([...this.store.view()].sort(([a], [b]) => a.localeCompare(b)));
  }

  // What the browser and the runtime do

  /** Deliver queued storage events, all of them or the first `count`. Returns how many. */
  deliver(count = Infinity): number {
    let delivered = 0;
    while (this.queue.length > 0 && delivered < count) {
      const event = this.queue.shift() as StorageEventLike;
      this.seen.push(...this.store.onNativeChange(event.key, event.newValue));
      delivered += 1;
    }
    return delivered;
  }

  /** The tab is looked at again. */
  focus(): void {
    this.seen.push(...this.store.resync());
  }

  /** What a tab that cannot read the file does once after loading, when no save is running. */
  tidy(): void {
    this.seen.push(...this.store.tidy());
  }

  /** Read the file and merge. If something has to be written, returns the save to finish. */
  begin(): PendingSave | null {
    if (!this.linked) throw new Error('only a linked tab can read the file');
    this.seen.push(...this.store.resync());
    const disk = clone(this.machine.disk);
    this.seen.push(...this.store.absorb(disk));
    if (!this.store.dirty) return null;
    const { block, written } = this.store.compose(disk, disk.id ?? this.store.id ?? 'doc-1');
    return { tab: this, block, written };
  }

  /** The write reached the disk. */
  finish(save: PendingSave): void {
    this.machine.disk = clone(save.block);
    this.store.commit(save.block, save.written);
  }

  /** Read, merge and write in one go. Returns whether the file was written. */
  save(): boolean {
    const pending = this.begin();
    if (pending === null) return false;
    this.finish(pending);
    return true;
  }
}

/** The sorted data of a block. */
export function dataOf(block: Block): Record<string, string> {
  return Object.fromEntries(Object.entries(block.data).sort(([a], [b]) => a.localeCompare(b)));
}
