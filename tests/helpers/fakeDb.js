// In-memory hierarchical fake of the Firebase Realtime Database wrapper.
// Keeps the Map-like `store` interface used by older test fixtures.
export function createFakeDb() {
  const store = new Map();
  const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const parts = path => String(path || '').split('/').filter(Boolean);

  function read(path) {
    const normalized = parts(path).join('/');
    if (store.has(normalized)) return clone(store.get(normalized));

    // Resolve a nested path from the nearest stored ancestor.
    const keys = parts(normalized);
    for (let i = keys.length - 1; i > 0; i--) {
      const ancestor = keys.slice(0, i).join('/');
      if (!store.has(ancestor)) continue;
      let value = clone(store.get(ancestor));
      for (const key of keys.slice(i)) value = value && typeof value === 'object' ? value[key] : undefined;
      return value === undefined ? null : clone(value);
    }

    // Reconstruct an object from descendants when only child paths are stored.
    const prefix = normalized ? `${normalized}/` : '';
    const out = {};
    let found = false;
    for (const [key, value] of store.entries()) {
      if (!key.startsWith(prefix)) continue;
      const suffix = key.slice(prefix.length).split('/');
      let node = out;
      for (const part of suffix.slice(0, -1)) node = node[part] ||= {};
      node[suffix.at(-1)] = clone(value);
      found = true;
    }
    return found ? out : null;
  }

  function write(path, value) {
    const normalized = parts(path).join('/');
    if (!normalized) throw new Error('Fake DB root replacement is not supported.');
    const keys = parts(normalized);

    // Update the nearest ancestor object when it is stored as a single value.
    for (let i = keys.length - 1; i > 0; i--) {
      const ancestor = keys.slice(0, i).join('/');
      if (!store.has(ancestor)) continue;
      const parent = clone(store.get(ancestor));
      let node = parent;
      for (const key of keys.slice(i, -1)) {
        if (!node[key] || typeof node[key] !== 'object') node[key] = {};
        node = node[key];
      }
      if (value === null) delete node[keys.at(-1)];
      else node[keys.at(-1)] = clone(value);
      store.set(ancestor, parent);
      return;
    }

    // A parent write replaces all previously stored descendants.
    for (const key of [...store.keys()]) {
      if (key.startsWith(`${normalized}/`)) store.delete(key);
    }
    if (value === null) store.delete(normalized);
    else store.set(normalized, clone(value));
  }

  const db = {
    store,
    async get(path) { return read(path); },
    async set(path, value) { write(path, value); },
    async remove(path) { write(path, null); },
    async update(values) { for (const [path, value] of Object.entries(values)) write(path, value); },
    async transaction(path, updater) {
      let guess = null;
      for (let attempt = 0; attempt < 25; attempt++) {
        const next = updater(clone(guess));
        if (next === undefined) return { committed: false, snapshot: { val: () => read(path) } };
        const serverValue = read(path);
        if (JSON.stringify(serverValue) === JSON.stringify(guess)) {
          write(path, next);
          return { committed: true, snapshot: { val: () => clone(next) } };
        }
        guess = clone(serverValue);
      }
      throw new Error('fakeDb: too many transaction retries');
    },
  };
  return db;
}
