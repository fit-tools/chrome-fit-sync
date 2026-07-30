/**
 * A `chrome` global just real enough to test the storage layer against.
 *
 * `src/lib/storage.js` talks to `chrome.storage.local` directly, which is the right shape
 * for the extension — one indirection layer fewer between the code and the thing it is
 * reasoning about — but it means a test has to supply the API rather than a seam.
 *
 * Two properties matter for what is being tested. Reads and writes settle on a later
 * microtask, like the real API, so a read-modify-write really does have a window in which
 * another one can interleave; without that the serialization tests would pass against code
 * that has no serialization at all. And every value is deep-cloned on the way in and out,
 * so a test cannot accidentally prove that two callers share an object when the real
 * (structured-cloning) API would have given them separate ones.
 */
export function installChromeStub(initial = {}) {
  const store = new Map(Object.entries(structuredClone(initial)));

  const local = {
    async get(query) {
      await Promise.resolve();
      const keys =
        query === null || query === undefined
          ? [...store.keys()]
          : Array.isArray(query)
            ? query
            : [query];
      const out = {};
      for (const key of keys) {
        if (store.has(key)) out[key] = structuredClone(store.get(key));
      }
      return out;
    },
    async set(entries) {
      await Promise.resolve();
      for (const [key, value] of Object.entries(entries)) {
        store.set(key, structuredClone(value));
      }
    },
    async remove(keys) {
      await Promise.resolve();
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
    },
  };

  globalThis.chrome = {
    storage: { local, onChanged: { addListener() {}, removeListener() {} } },
  };

  return {
    /** Read straight out of the backing map, bypassing the async surface. */
    peek: (key) => (store.has(key) ? structuredClone(store.get(key)) : null),
    has: (key) => store.has(key),
    keys: () => [...store.keys()],
  };
}
