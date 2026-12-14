/**
 * Sub-millisecond in-isolate RAM cache with bounded capacity.
 *
 * On Cloudflare `*.workers.dev`, `caches.default` is a no-op; on custom zones
 * Cache API still costs a few milliseconds + JSON.parse. Keeping hot parsed
 * snapshots in RAM cuts routing overhead from ~600-1700ms (D1) to <1ms while
 * remaining isolated per test fixture via WeakMap keying.
 */
interface Entry {
  value: unknown;
  expiresAt: number;
}

const MAX_ENTRIES = 512;
const STORES = new WeakMap<object, Map<string, Entry>>();
const DEFAULT_STORE = new Map<string, Entry>();

function storeFor(scope?: object | null): Map<string, Entry> {
  const cachesDefault = (globalThis as { caches?: { default?: object } }).caches
    ?.default;
  const anchor = cachesDefault ?? scope;
  if (!anchor) return DEFAULT_STORE;
  let map = STORES.get(anchor);
  if (!map) {
    map = new Map<string, Entry>();
    STORES.set(anchor, map);
  }
  return map;
}

export function hotGet<T>(key: string, scope?: object | null): T | undefined {
  const map = storeFor(scope);
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    map.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function hotSet(
  key: string,
  value: unknown,
  ttlMs: number,
  scope?: object | null,
): void {
  if (ttlMs <= 0) return;
  const map = storeFor(scope);
  if (map.size >= MAX_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function hotDelete(key: string, scope?: object | null): void {
  storeFor(scope).delete(key);
}
