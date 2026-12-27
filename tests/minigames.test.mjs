import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { handleArchive } from "../src/plugins/douyin/minigameArchive.ts";
import { RELEASE_PRESET_PLUGINS } from "../scripts/release-layout.mjs";

const root = "examples/plugins/douyin-minigames";
const read = name => readFileSync(join(root, name), "utf8");
const { games } = JSON.parse(read("games.json"));

test("catalog covers ten offline entries, exact resources and orientation", () => {
  assert.ok(RELEASE_PRESET_PLUGINS.includes("douyin-minigames"));
  assert.equal(new Set(games.map(g => g.id)).size, 10);
  for (const { id, title, files, orientation } of games) {
    const dir = "games/" + id;
    const html = read(dir + "/index.html");
    assert.ok(html.includes("<title>" + title + "</title>"));
    assert.ok(html.includes('openplay-orientation" content="' + orientation + '"'));
    assert.ok(html.indexOf("<script") === html.indexOf('<script src="../../dy-desktop-shim.js" data-game="' + id + '"'));
    assert.ok(html.includes('<script type="module" src="main.js"></script>'));
    const disk = readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
      .filter(f => f.isFile()).map(f => join(f.parentPath, f.name).replaceAll("\\", "/").split(dir + "/")[1]);
    assert.deepEqual(disk.sort(), files);
    assert.ok(!files.some(f => /sdk|\.zip$|\.map$|^qa\//.test(f)));
  }
});

function setup() {
  const saves = new Map();
  const storage = { getItem: k => saves.get(k) ?? null, setItem: (k, v) => saves.set(k, v) };
  const replies = [];
  const frame = { postMessage: reply => replies.push(reply) };
  const game = games[0].id;
  const data = { type: "maltese.archive", game, op: "save", id: 1, archive: '{"score":20}' };
  const send = (payload, target = game, extra = {}) => handleArchive(
    { data: payload, source: frame, origin: "null", ...extra }, frame, target, storage);
  return { saves, replies, data, send };
}

test("save and load follow dy semantics with separate host buckets", () => {
  const { replies, data, send } = setup();
  send(data);
  send({ ...data, op: "load", archive: null });
  send({ ...data, game: games[1].id, op: "load", archive: null }, games[1].id);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[1].archive, data.archive);
  assert.equal(replies[2].exist, false);
});

test("foreign windows, malformed payloads and prototype keys cannot access storage", () => {
  const { saves, replies, data, send } = setup();
  send(data, undefined, { source: {} });
  send(data, undefined, { origin: "https://example.invalid" });
  for (const bad of [{ game: games[1].id }, { op: "exec" }, { id: -1 }, { more: true },
    { archive: null }, { archive: "bad" }, { archive: JSON.stringify("界".repeat(22000)) },
    { archive: '{"a":{"__proto__":{}}}' }, { archive: '{"constructor":1}' }, { archive: '{"prototype":1}' }]) {
    send({ ...data, ...bad });
  }
  assert.equal(saves.size, 0);
  assert.deepEqual(replies, []);
});

test("desktop shim binds the entry id and accepts only matching parent responses", async () => {
  const messages = [];
  const events = new Map();
  const parent = { postMessage: payload => messages.push({ ...payload }) };
  class Media { set src(value) { this.value = value; } }
  const context = {
    document: {
      currentScript: { dataset: { game: games[8].id } },
      getElementById: () => ({ textContent: "{}" }),
      createElement: () => ({}), head: { append() {} },
    },
    parent, HTMLImageElement: Media, HTMLMediaElement: Media,
    addEventListener: (name, handler) => events.set(name, handler),
    setTimeout, clearTimeout,
  };
  context.window = context;
  vm.runInNewContext(read("dy-desktop-shim.js"), context);
  assert.equal(context.dy.publish, undefined);
  const promise = context.dy.saveArchive('{"x":1}');
  const [request] = messages;
  assert.deepEqual(request, {
    type: "maltese.archive", game: "ep09-openworld", op: "save", archive: '{"x":1}', id: 1,
  });
  const reply = { type: "maltese.result", game: request.game, id: request.id, ok: false };
  events.get("message")({ source: {}, data: reply });
  events.get("message")({ source: parent, data: { ...reply, game: games[0].id } });
  events.get("message")({ source: parent, data: { ...reply, ok: true } });
  assert.equal((await promise).ok, true);
});
