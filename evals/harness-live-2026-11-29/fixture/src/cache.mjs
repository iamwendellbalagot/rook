const pending = new Map();

export function cachedLoad(key, loader) {
  if (!pending.has(key)) {
    pending.set(key, Promise.resolve().then(loader));
  }
  return pending.get(key);
}
