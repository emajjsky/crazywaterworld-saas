// 游戏信息展示用的状态缓存 + 观看 presence。
// 需求驱动：只在有 dashboard 请求时回源 worker，无后台空转查询；离开即冻结缓存。
// 全部位于网关层，fork 零改动（只读 fork 现成的 GET 状态 API）。

// 各状态 API 的缓存 TTL（毫秒）。重查询给更长 TTL，降低游戏服负载。
const STATE_TTL = {
  '/api/overview': 30000,
  '/api/heroes': 60000,
  '/api/fleets/formation': 45000,
  '/api/trials': 60000,
  '/api/guild': 120000,
  '/api/guild/tech': 120000,
  '/api/equipment': 90000,
  '/api/world': 60000,
  '/api/world/overview': 60000,
  '/api/resource-fields/overview': 60000,
  '/api/pirates/board': 90000,
  '/api/stages': 60000,
  '/api/activities': 120000,
  '/api/lineups': 90000,
};

const WATCHING_WINDOW = 60000;

export function createStateCache() {
  const cache = new Map(); // uid -> Map<path, { data, ts }>
  const presence = new Map(); // uid -> { lastSeen, queries }

  function bucket(uid) {
    let b = cache.get(uid);
    if (!b) { b = new Map(); cache.set(uid, b); }
    return b;
  }

  return {
    isStatePath: (pathname) => Object.hasOwn(STATE_TTL, pathname),
    ttlFor: (pathname) => STATE_TTL[pathname] ?? 30000,

    get(uid, pathname) {
      return cache.get(uid)?.get(pathname) ?? null;
    },
    isFresh(uid, pathname, now = Date.now()) {
      const entry = cache.get(uid)?.get(pathname);
      return Boolean(entry) && now - entry.ts < (STATE_TTL[pathname] ?? 30000);
    },
    set(uid, pathname, data, now = Date.now()) {
      bucket(uid).set(pathname, { data, ts: now });
    },

    // 每次 dashboard 请求都刷新 lastSeen（请求模式即观看信号）。
    touch(uid, now = Date.now()) {
      const p = presence.get(uid) ?? { lastSeen: 0, queries: 0 };
      p.lastSeen = now;
      presence.set(uid, p);
    },
    // 仅在实际回源 worker（缓存 miss）时计数，反映真实游戏服查询负载。
    countQuery(uid) {
      const p = presence.get(uid) ?? { lastSeen: Date.now(), queries: 0 };
      p.queries += 1;
      presence.set(uid, p);
    },
    stats(uid, now = Date.now()) {
      const p = presence.get(uid);
      if (!p) return { lastSeen: null, watching: false, queries: 0 };
      return { lastSeen: p.lastSeen, watching: now - p.lastSeen < WATCHING_WINDOW, queries: p.queries };
    },
    watchingCount(now = Date.now()) {
      let n = 0;
      for (const p of presence.values()) if (now - p.lastSeen < WATCHING_WINDOW) n += 1;
      return n;
    },
    clearUser(uid) {
      cache.delete(uid);
      presence.delete(uid);
    },
  };
}