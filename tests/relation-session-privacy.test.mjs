import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({ resolve(s, c, next) { return next(s.startsWith(".") && !/\.[a-z0-9]+$/i.test(s) ? `${s}.ts` : s, c); } });
const storage = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k,v) => m.set(k,String(v)), removeItem: k => m.delete(k), values: () => [...m.values()] }; };
test("session storage strips recovery and unknown fields, including legacy data", async () => {
  const localStorage = storage(), sessionStorage = storage();
  globalThis.window = { localStorage, sessionStorage };
  const { saveSession, loadSession, clearSession } = await import("../src/plugins/relation/api.ts");
  const key = "maltese-relation:session";
  const session = { account_id: "12345678-1234-1234-1234-123456789abc", display_name: "test", device_token: "a".repeat(64), refresh_token: "b".repeat(64), recovery_code: "secret", extra: "secret" };
  for (const action of ["register", "recover", "refresh"]) {
    saveSession(session);
    assert(!localStorage.getItem(key).includes("secret"), action);
    assert.deepEqual(sessionStorage.values(), []);
  }
  localStorage.setItem(key, JSON.stringify(session));
  assert.equal(loadSession().account_id, session.account_id);
  assert(!localStorage.getItem(key).includes("secret"));
  clearSession();
  assert.equal(localStorage.getItem(key), null);
});
