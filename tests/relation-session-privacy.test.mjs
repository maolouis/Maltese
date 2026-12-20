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

test("damaged sessions are removed and invalid optional fields are stripped", async () => {
  const localStorage = storage(), sessionStorage = storage();
  globalThis.window = { localStorage, sessionStorage };
  const { loadSession } = await import("../src/plugins/relation/api.ts");
  const key = "maltese-relation:session";
  for (const raw of ['', '{"recovery_code":"secret",', 'null', '{"account_id":3,"recovery_code":"secret"}']) {
    localStorage.setItem(key, raw);
    assert.equal(loadSession(), null);
    assert.equal(localStorage.getItem(key), null);
  }
  localStorage.setItem(key, JSON.stringify({account_id:"12345678-1234-1234-1234-123456789abc", device_token:"a".repeat(64), refresh_token:"b".repeat(64), device_id:"invalid", recovery_code:"secret"}));
  assert.equal(loadSession().device_id, undefined);
  assert(!localStorage.getItem(key).includes("secret"));
});

test("actual register, recover and refresh responses cross the storage boundary", async () => {
  const localStorage = storage(), sessionStorage = storage();
  globalThis.window = { localStorage, sessionStorage };
  globalThis.isTauri = false;
  const { RelationApi, saveSession } = await import("../src/plugins/relation/api.ts");
  const account_id = "12345678-1234-1234-1234-123456789abc";
  const paths = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    paths.push(new URL(url).pathname);
    return new Response(JSON.stringify({account_id, device_id:account_id, device_token:"a".repeat(64), refresh_token:"b".repeat(64), recovery_code:"secret"}), {status:200});
  };
  try {
    const api = new RelationApi("https://example.test", null, saveSession);
    const registered = await api.register({display_name:"test", device_name:"test", password:"test"});
    saveSession(registered);
    const recovered = await api.recover({account_id, device_name:"test", password:"test", recovery_code:"secret"});
    saveSession(recovered);
    api.session = recovered;
    await api.refresh();
    assert.deepEqual(paths, ["/v2/auth/register", "/v2/auth/recover", "/v1/auth/refresh"]);
    for (const value of [...localStorage.values(), ...sessionStorage.values()]) assert(!value.includes("secret") && !value.includes("recovery_code"));
  } finally { globalThis.fetch = oldFetch; }
});

test("window hiding, blur and page exit clear recovery state and detach listeners", async () => {
  const { watchRecoveryVisibility } = await import("../src/plugins/relation/recoveryVisibility.ts");
  const win = new EventTarget(), doc = new EventTarget();
  doc.visibilityState = "visible";
  let pending = "secret";
  const stop = watchRecoveryVisibility(win, doc, () => { pending = null; });
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(pending, "secret");
  for (const kind of ["maltese-plugin-hide", "blur", "pagehide"]) {
    pending = "secret"; win.dispatchEvent(new Event(kind)); assert.equal(pending, null, kind);
  }
  pending = "secret"; doc.visibilityState = "hidden"; doc.dispatchEvent(new Event("visibilitychange")); assert.equal(pending, null);
  stop(); pending = "secret"; win.dispatchEvent(new Event("maltese-plugin-hide")); doc.dispatchEvent(new Event("visibilitychange")); assert.equal(pending, "secret");
});

test("late account responses cannot restore a recovery code after hiding or logout", async () => {
  const { recoveryRequestIsCurrent, watchRecoveryVisibility } = await import("../src/plugins/relation/recoveryVisibility.ts");
  const win = new EventTarget(), doc = new EventTarget(), epoch = { current: 0 };
  doc.visibilityState = "visible";
  let pending = null;
  const clear = () => { epoch.current++; pending = null; };
  const stop = watchRecoveryVisibility(win, doc, clear);
  for (const event of ["maltese-plugin-hide", "blur", "pagehide"]) {
    const started = epoch.current;
    win.dispatchEvent(new Event(event));
    if (recoveryRequestIsCurrent(epoch, started, doc.visibilityState)) pending = "secret";
    assert.equal(pending, null, event);
  }
  const started = epoch.current; clear();
  assert.equal(recoveryRequestIsCurrent(epoch, started, "visible"), false);
  assert.equal(recoveryRequestIsCurrent(epoch, epoch.current, "hidden"), false);
  assert.equal(recoveryRequestIsCurrent(epoch, epoch.current, "visible"), true);
  stop();
});

test("legacy session is removed when sanitizing write exceeds quota", async () => {
  const key = "maltese-relation:session";
  let raw = JSON.stringify({account_id:"12345678-1234-1234-1234-123456789abc", display_name:"test", device_token:"a".repeat(64), refresh_token:"b".repeat(64), recovery_code:"secret"});
  globalThis.window = { localStorage: { getItem: () => raw, setItem: () => { throw new Error("quota"); }, removeItem: k => { assert.equal(k, key); raw = null; } } };
  const { loadSession } = await import("../src/plugins/relation/api.ts");
  assert.equal(loadSession(), null);
  assert.equal(raw, null);
});
