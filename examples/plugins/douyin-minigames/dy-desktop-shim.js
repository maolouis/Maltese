(function installDesktopDyShim(global) {
  const gameId = String(global.__MALTESE_GAME_ID || "unknown").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "unknown";
  const key = `maltese.douyin-minigames.archive.${gameId}`;
  const read = () => { try { return JSON.parse(global.localStorage.getItem(key) || "null"); } catch { return null; } };
  const write = value => { try { global.localStorage.setItem(key, JSON.stringify(value ?? null)); return true; } catch { return false; } };
  const safe = Object.freeze({ loadArchive: async () => read(), saveArchive: async value => write(value), getDeviceInfo: async () => ({ platform: "desktop" }) });
  global.dy = Object.freeze(Object.assign(Object.create(null), safe));
})(window);
