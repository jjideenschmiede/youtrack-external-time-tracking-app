import type {HostAPI} from '../../../@types/globals';

const PREFIX = 'ett:';
const MAX_AGE = 7 * 24 * 3600 * 1000;
const MAX_KEYS = 40;
const LOAD_TIMEOUT = 250;
const READ_TIMEOUT = 300;
const PINNED = ['status', 'clock', 'session', 'session-claim'].map(key => PREFIX + key);

interface Stored<T> {
  at: number;
  data: T;
}

type AppStorage = HostAPI['storage'];

let store: AppStorage | null = null;
const memory = new Map<string, Stored<unknown>>();
let pending: Promise<void> = Promise.resolve();

function pause(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

function parse(raw: string | null): Stored<unknown> | null {
  try {
    const stored = JSON.parse(raw ?? 'null') as Stored<unknown> | null;
    return stored && typeof stored.at === 'number' && Date.now() - stored.at <= MAX_AGE ? stored : null;
  } catch {
    return null;
  }
}

async function loadAll(storage: AppStorage): Promise<void> {
  const keys = (await storage.getKeys()).filter(key => key.startsWith(PREFIX));
  await Promise.all(keys.map(async key => {
    const stored = parse(await storage.getItem(key));
    if (!stored) {
      await storage.removeItem(key);
    } else if (!memory.has(key)) {
      memory.set(key, stored);
    }
  }));
}

export async function initCache(host: HostAPI): Promise<void> {
  store = host.storage ?? null;
  if (!store) {
    return;
  }
  await Promise.race([loadAll(store).catch(() => undefined), pause(LOAD_TIMEOUT)]);
}

export function readCached<T>(key: string): T | null {
  const stored = memory.get(PREFIX + key);
  return stored && Date.now() - stored.at <= MAX_AGE ? stored.data as T : null;
}

export async function readShared<T>(key: string): Promise<T | null> {
  if (store) {
    const name = PREFIX + key;
    try {
      const raw = await Promise.race([store.getItem(name), pause(READ_TIMEOUT).then(() => undefined)]);
      if (raw !== undefined) {
        const stored = parse(raw);
        if (stored) {
          memory.set(name, stored);
        } else {
          memory.delete(name);
        }
      }
    } catch {
      return readCached<T>(key);
    }
  }
  return readCached<T>(key);
}

function queue(run: (storage: AppStorage) => Promise<unknown>): void {
  const storage = store;
  if (!storage) {
    return;
  }
  pending = pending.then(() => run(storage)).then(() => undefined, () => undefined);
}

function oldestKeys(count: number): string[] {
  return Array.from(memory.entries())
    .filter(entry => !PINNED.includes(entry[0]))
    .sort((a, b) => a[1].at - b[1].at)
    .slice(0, Math.max(0, count))
    .map(entry => entry[0]);
}

async function persist(storage: AppStorage, key: string, value: string): Promise<void> {
  const surplus = oldestKeys(memory.size - MAX_KEYS).filter(name => name !== key);
  surplus.forEach(name => memory.delete(name));
  await Promise.all(surplus.map(name => storage.removeItem(name)));
  try {
    await storage.setItem(key, value);
  } catch {
    const dropped = oldestKeys(Math.ceil(memory.size / 2)).filter(name => name !== key);
    dropped.forEach(name => memory.delete(name));
    await Promise.all(dropped.map(name => storage.removeItem(name)));
    await storage.setItem(key, value);
  }
}

export function writeCached<T>(key: string, data: T): void {
  const stored = {at: Date.now(), data};
  memory.set(PREFIX + key, stored);
  queue(storage => persist(storage, PREFIX + key, JSON.stringify(stored)));
}

export function removeCached(key: string): void {
  memory.delete(PREFIX + key);
  queue(storage => storage.removeItem(PREFIX + key));
}

export function dropCached(prefix = ''): void {
  const wanted = PREFIX + prefix;
  Array.from(memory.keys()).filter(name => name.startsWith(wanted)).forEach(name => memory.delete(name));
  queue(async storage => {
    const all = await storage.getKeys();
    await Promise.all(all.filter(name => name.startsWith(wanted)).map(name => storage.removeItem(name)));
  });
}
