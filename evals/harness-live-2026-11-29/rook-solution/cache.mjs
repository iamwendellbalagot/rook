const pending = new Map();

export function cachedLoad(key, loader) {
  if (!pending.has(key)) {
    const promise = Promise.resolve().then(loader);
    pending.set(key, promise);
    promise.catch(() => {
      if (pending.get(key) === promise) pending.delete(key);
    });
  }
  return pending.get(key);
}
