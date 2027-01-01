const PREFIX = 'ett:';
const MAX_AGE = 7 * 24 * 3600 * 1000;

interface Stored<T> {
  at: number;
  data: T;
}

function owner(): string {
  return YTApp.me?.login ?? YTApp.me?.id ?? 'anonymous';
}

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function fullKey(key: string): string {
  return `${PREFIX}${owner()}:${key}`;
}

function ownKeys(store: Storage, all: boolean): string[] {
  const prefix = all ? PREFIX : `${PREFIX}${owner()}:`;
  const keys: string[] = [];
  for (let index = 0; index < store.length; index++) {
    const key = store.key(index);
    if (key && key.startsWith(prefix)) {
      keys.push(key);
    }
  }
  return keys;
}

export function readCached<T>(key: string, maxAge = MAX_AGE): T | null {
  const store = storage();
  if (!store) {
    return null;
  }
  try {
    const stored = JSON.parse(store.getItem(fullKey(key)) ?? 'null') as Stored<T> | null;
    return stored && Date.now() - stored.at <= maxAge ? stored.data : null;
  } catch {
    return null;
  }
}

export function writeCached<T>(key: string, data: T): void {
  const store = storage();
  if (!store) {
    return;
  }
  const value = JSON.stringify({at: Date.now(), data});
  try {
    store.setItem(fullKey(key), value);
  } catch {
    try {
      ownKeys(store, true).forEach(name => store.removeItem(name));
      store.setItem(fullKey(key), value);
    } catch {
      return;
    }
  }
}

export function dropCached(prefix = ''): void {
  const store = storage();
  if (!store) {
    return;
  }
  try {
    const wanted = fullKey(prefix);
    ownKeys(store, false).filter(name => name.startsWith(wanted)).forEach(name => store.removeItem(name));
  } catch {
    return;
  }
}

function sweep(): void {
  const store = storage();
  if (!store) {
    return;
  }
  try {
    const mine = `${PREFIX}${owner()}:`;
    ownKeys(store, true).forEach(name => {
      let stored: Stored<unknown> | null = null;
      try {
        stored = JSON.parse(store.getItem(name) ?? 'null') as Stored<unknown> | null;
      } catch {
        stored = null;
      }
      if (!name.startsWith(mine) || !stored || Date.now() - stored.at > MAX_AGE) {
        store.removeItem(name);
      }
    });
  } catch {
    return;
  }
}

sweep();
