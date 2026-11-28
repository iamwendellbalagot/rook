const pending = new Map();

export function cachedLoad(key, loader) {
  if (!pending.has(key)) {
    const promise = Promise.resolve()
      .then(loader)
      .catch((error) => {
        if (pending.get(key) === promise) {
          pending.delete(key);
        }
        throw error;
      });
    pending.set(key, promise);
  }
  return pending.get(key);
}
