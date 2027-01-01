import type {HostAPI} from '../../../@types/globals';

const PREFIX = 'ett:';
const MAX_AGE = 7 * 24 * 3600 * 1000;
const MAX_KEYS = 40;
const LOAD_TIMEOUT = 250;

interface Stored<T> {
  at: number;
  data: T;
}

type AppStorage = HostAPI['storage'];

let store: AppStorage | null = null;
const memory = new Map<string, Stored<unknown>>();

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
    if (stored) {
      memory.set(key, stored);
    } else {
      await storage.removeItem(key);
    }
  }));
}

export async function initCache(host: HostAPI): Promise<void> {
  store = host.storage ?? null;
  if (!store) {
    return;
  }
  const timeout = new Promise<void>(resolve => window.setTimeout(resolve, LOAD_TIMEOUT));
  await Promise.race([loadAll(store).catch(() => undefined), timeout]);
}

export function readCached<T>(key: string): T | null {
  const stored = memory.get(PREFIX + key);
  return stored && Date.now() - stored.at <= MAX_AGE ? stored.data as T : null;
}

export async function readShared<T>(key: string): Promise<T | null> {
  if (store) {
    try {
      const stored = parse(await store.getItem(PREFIX + key));
      if (stored) {
        memory.set(PREFIX + key, stored);
      } else {
        memory.delete(PREFIX + key);
      }
    } catch {
      return readCached<T>(key);
    }
  }
  return readCached<T>(key);
}

function oldestKeys(count: number): string[] {
  return Array.from(memory.entries())
    .sort((a, b) => a[1].at - b[1].at)
    .slice(0, Math.max(0, count))
    .map(entry => entry[0]);
}

async function persist(key: string, value: string): Promise<void> {
  if (!store) {
    return;
  }
  const storage = store;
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
  persist(PREFIX + key, JSON.stringify(stored)).catch(() => undefined);
}

export function dropCached(prefix = ''): void {
  const wanted = PREFIX + prefix;
  const keys = Array.from(memory.keys()).filter(name => name.startsWith(wanted));
  keys.forEach(name => memory.delete(name));
  const storage = store;
  if (!storage) {
    return;
  }
  storage.getKeys()
    .then(all => Promise.all(all.filter(name => name.startsWith(wanted)).map(name => storage.removeItem(name))))
    .catch(() => undefined);
}
