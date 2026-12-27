import shared from "./shared.js";
const module = {exports:{}};
(function (tt, dy) {
if (!dy) throw new Error('[dy] 请通过互动内容入口加载此模块');
return function () {
var __douyinInteractBridgeEnv = {win:window, loadDetail:fn=>fn()};
(function (__douyinInteractBridgeWin, __douyinInteractBridgeLoadDetail) {
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// detail-CVQT64BY.js
var detail_CVQT64BY_exports = {};
__export(detail_CVQT64BY_exports, {
  createDetail: () => createDetail
});
module.exports = __toCommonJS(detail_CVQT64BY_exports);
var import_chunk_TKYWJPBU = shared;
function createDetail(profile) {
  (0, import_chunk_TKYWJPBU.preloadAlbum)();
  const s = profile.save;
  let g = new import_chunk_TKYWJPBU.Trail(s, profile.play, profile.mark), busy = false;
  const state = { home: true, panel: "", g, dressing: 0, note: 0, entry: 0, tab: 0, bagTab: "photos", game: -1, page: 0, selected: null, zoom: false, bound: null, animal: -1, from: "" };
  let drag = null, stick = null, vertical = null, elapsed = 0, loaded = false;
  function cancel() {
    g.tx = g.ty = g.vertical = 0;
    g.keys = {};
    vertical = drag = stick = null;
  }
  function modal(which, back = "", page = 0) {
    cancel();
    state.panel = which;
    state.from = back;
    state.page = page;
    state.zoom = false;
    state.bound = null;
    if (which) g.stop();
    if (which === "closet") state.dressing = s.lead;
    if (which === "journal") state.note = Math.max(0, s.chapters - 1);
    if (which === "diary") state.entry = Math.max(0, (0, import_chunk_TKYWJPBU.memories)(s).length - 1);
    if (which && which !== "moves") profile.play("page");
    if (which === "moves") state.tab = 0;
  }
  function bag(tab = "photos") {
    state.bagTab = tab;
    modal("backpack");
  }
  function openPrint(n) {
    state.selected = n;
    state.backPage = state.page;
    modal(state.bagTab === "keepsakes" ? "memoryCard" : "print", "backpack");
  }
  function fire(id) {
    if (!id || busy || g.door) return;
    if (id.startsWith("answer")) {
      g.choose(+id.slice(-1));
      cancel();
      return;
    }
    if (id === "next") {
      g.finish();
      cancel();
      return;
    }
    if (g.talk) return;
    if (!["act", "jump", "sprint", "wing", "stick"].includes(id)) profile.play("click");
    if (id === "pick0" || id === "pick1") {
      if (!state.home) return;
      state.home = false;
      loaded = profile.ready();
      g.begin(+id.slice(-1));
      cancel();
    } else if (id === "settings") modal("options");
    else if (id === "bag" || id === "frames") bag();
    else if (id === "music" || id === "effects") {
      s[id] = !s[id];
      profile.sound();
      profile.mark(id);
    } else if (id === "journal" || id === "diary" || id === "achieve" || id === "tips") modal(id, "options");
    else if (id === "personality" || id === "quiz") modal("mbti", id === "quiz" ? "" : "options");
    else if (id === "mbti0" || id === "mbti1") g.setMbtiAnswer(+id.at(-1));
    else if (id === "mbtiReset") g.resetMbti();
    else if (id === "toWear") modal("closet", "options", Math.floor((import_chunk_TKYWJPBU.mbtiOutfits[s.mbti].index - 1) / 6));
    else if (id.startsWith("bag")) bag(["photos", "keepsakes", "cards"][+id.at(-1)]);
    else if (id === "nextPage" || id === "prevPage") state.page += id === "nextPage" ? 1 : -1;
    else if (id === "routes") modal("routes", "map");
    else if (id.startsWith("routeTab")) state.page = +id.at(-1);
    else if (id.startsWith("goTo")) {
      const n = +id.slice(4), o = import_chunk_TKYWJPBU.placesToVisit[n], target = (0, import_chunk_TKYWJPBU.pointOf)(o);
      modal("");
      g.navigate(target);
      g.poi = { kind: ["region", "game", "animal"][Math.floor(n / 6)], i: n % 6, name: o.id === "home" ? "\u56DE\u5BB6" : o.name, target };
    } else if (id.startsWith("entry")) {
      const i = +id.slice(5);
      if (state.bagTab === "cards" && i >= s.chapters) return;
      openPrint(state.bagTab === "photos" ? s.photoShots.length - 1 - i : state.bagTab === "cards" ? -1 - i : i);
    } else if (id === "zoom") state.zoom = !state.zoom;
    else if (id.startsWith("frame")) {
      const n = +id.at(-1);
      if (g.setFrame(n, state.selected)) state.bound = n;
    } else if (id.startsWith("medal")) {
      const i = +id.slice(5);
      if ((0, import_chunk_TKYWJPBU.progress)(s)[i] >= import_chunk_TKYWJPBU.achievements[i][1]) {
        s.badge = i;
        profile.mark("badge");
        profile.play("bell");
      }
    } else if (id === "decorate") modal("interior");
    else if (id.startsWith("furn")) {
      if (g.setFurniture(+id.slice(4))) modal("");
    } else if (id === "layout") {
      s.home.swapped = !s.home.swapped;
      profile.mark("layout");
      modal("");
    } else if (id === "homeExit") {
      modal("");
      g.doorTo(false);
    } else if (id === "startGame") {
      const i = state.game;
      modal("");
      g.gameResult = null;
      const gm = import_chunk_TKYWJPBU.games[i], target = (0, import_chunk_TKYWJPBU.pointOf)(gm);
      if (!g.startGame(i)) {
        g.navigate(target);
        g.poi = { kind: "game", i, name: gm.name, target };
        g.retry = i;
      }
    } else if (id === "abandon") {
      g.finishGame(false);
      modal("result");
    } else if (id === "continue") {
      g.gameResult = null;
      modal("");
    } else if (id.startsWith("pet")) {
      modal("");
      g.petAnimal(state.animal);
      const pose = ["wave", "snack", "pat"][+id.at(-1)];
      g.animate(pose);
      if (pose === "snack") profile.play("crunch");
    } else if (id === "earlier" || id === "later") {
      state.entry = (0, import_chunk_TKYWJPBU.clamp)(state.entry + (id === "later" ? 1 : -1), 0, Math.max(0, (0, import_chunk_TKYWJPBU.memories)(s).length - 1));
      profile.play("page");
    } else if (id.startsWith("note")) {
      const n = Number(id.slice(4));
      if (n < s.chapters) {
        state.note = n;
        profile.play("page");
      }
    } else if (id === "wardrobe") modal("closet", "options");
    else if (id.startsWith("dress")) state.dressing = +id.at(-1);
    else if (id.startsWith("wear")) {
      const n = Number(id.slice(4));
      if (s.unlocked.includes(n)) {
        s.wear[state.dressing] = n;
        if (n >= 7) s.dressed = true;
        (0, import_chunk_TKYWJPBU.recalc)(s);
        profile.mark("wear");
        profile.play("switch");
      }
    } else if (id === "back") modal("options");
    else if (id === "close") {
      if (state.zoom) {
        state.zoom = false;
        return;
      }
      if (state.panel === "result") g.gameResult = null;
      if (state.from === "backpack") modal("backpack", "", state.backPage);
      else modal(state.from);
    } else if (id === "map" || id === "moves") modal(id);
    else if (id.startsWith("tab")) state.tab = Number(id.slice(-1));
    else if (id.startsWith("play")) {
      const n = Number(id.slice(4));
      modal("");
      g.perform(n);
    } else if (id.startsWith("visit")) {
      const n = Number(id.slice(5));
      modal("");
      g.navigate(import_chunk_TKYWJPBU.spots[n][0], n);
    } else if (id === "follow") {
      modal("");
      g.toggle();
    } else if (id.startsWith("warp")) {
      const n = Number(id.slice(4));
      modal("");
      g.poi = null;
      g.navigate(import_chunk_TKYWJPBU.anchors[n] || import_chunk_TKYWJPBU.wind);
    } else if (id === "return") {
      busy = true;
      cancel();
      state.saving = true;
      state.failed = false;
      profile.reopen().then((ok) => {
        if (ok) {
          state.panel = "";
          state.home = true;
          g = new import_chunk_TKYWJPBU.Trail(s, profile.play, profile.mark);
          state.g = g;
          loaded = false;
          elapsed = 0;
        } else state.failed = true;
        state.saving = busy = false;
      });
    } else if (id === "guide") g.navigate();
    else if (id === "act") {
      const kind = g.interact();
      if (kind === "map") modal("map");
      if (kind === "duo") {
        modal("moves");
        state.tab = 2;
      }
      if (kind === "game") {
        state.game = g.selection;
        modal("games");
      }
      if (kind === "animal") {
        state.animal = g.selection;
        modal("animal");
      }
      if (kind === "home") cancel();
      if (g.talk) cancel();
    } else if (id === "jump") g.jump();
    else if (id === "wing") g.launch();
    else if (id === "sprint") g.sprint();
  }
  function input(type, x, y, id, inside, layout) {
    if (type === "pointerup" || type === "pointercancel") {
      if ((stick == null ? void 0 : stick.id) === id) {
        stick = null;
        g.tx = g.ty = 0;
      }
      if (vertical === id) {
        vertical = null;
        g.vertical = 0;
      }
      if ((drag == null ? void 0 : drag.id) === id) drag = null;
      return;
    }
    if (type === "pointerdown") {
      if (!inside || g.door) return;
      if (state.zoom) {
        fire("zoom");
        return;
      }
      if (g.indoor && !state.panel) {
        const slot = g.frameRects.findIndex(([u, v, d]) => Math.abs(x / layout.w - u) < d && Math.abs(y / layout.h - v) < d * layout.w / layout.h * 0.64);
        if (slot >= 0) {
          if (s.frames[slot] != null) {
            state.selected = s.frames[slot];
            modal("print");
          } else bag(s.photoShots.length || !s.chapters ? "photos" : "cards");
          return;
        }
      }
      const hit = layout.hits.find((h) => Math.abs(h.x - x) <= h.w / 2 && Math.abs(h.y - y) <= h.h / 2);
      if ((hit == null ? void 0 : hit.id) === "up" || (hit == null ? void 0 : hit.id) === "down") {
        vertical = id;
        g.vertical = hit.id === "up" ? 1 : -1;
        g.lift = 0;
        g.stop();
        return;
      }
      if (hit && hit.id !== "stick") {
        fire(hit.id);
        return;
      }
      if (state.home || state.panel || g.talk) return;
      if ((hit == null ? void 0 : hit.id) === "stick" && !stick) stick = { id, x: hit.x, y: hit.y };
      else if (!hit && x > layout.w * 0.31 && !drag) drag = { id, x, y, engaged: false };
    }
    if ((stick == null ? void 0 : stick.id) === id) {
      const dx = x - stick.x, dy = y - stick.y, r = Math.hypot(dx, dy);
      const strength = Math.pow((0, import_chunk_TKYWJPBU.clamp)((r / (43 * layout.sc) - 0.107) / 0.893, 0, 1), 1.29);
      g.tx = strength * dx / Math.max(r, 0.01);
      g.ty = strength * dy / Math.max(r, 0.01);
    } else if ((drag == null ? void 0 : drag.id) === id) {
      const dx = x - drag.x, dy = y - drag.y;
      if (!drag.engaged && Math.hypot(dx, dy) < 4.6 * layout.sc) return;
      drag.engaged = true;
      g.turnWait = 2.4;
      g.want -= (0, import_chunk_TKYWJPBU.clamp)(dx / layout.h * 2.92, -0.55, 0.55);
      g.tilt = (0, import_chunk_TKYWJPBU.clamp)(g.tilt - dy / layout.h * 1.74, -0.16, 1.09);
      drag.x = x;
      drag.y = y;
    }
  }
  function key(e, down) {
    var _a;
    const code = e.code;
    if (code === "Tab" || code === "Space" || (code == null ? void 0 : code.startsWith("Arrow"))) (_a = e.preventDefault) == null ? void 0 : _a.call(e);
    g.keys[code] = down ? 1 : 0;
    if (!down || e.repeat) return;
    if (g.talk) {
      if (g.talk.reply >= 0) {
        if (["Enter", "Space", "KeyE", "Escape"].includes(code)) fire("next");
      } else if (code === "Digit1" || code === "Digit2") fire("answer" + (code === "Digit1" ? 0 : 1));
      return;
    }
    if (code === "Escape") return fire(state.panel ? "close" : g.game ? "abandon" : g.indoor ? "homeExit" : "settings");
    if (g.indoor || g.door || g.game && ["Tab", "KeyM", "KeyG", "KeyQ", "Space"].includes(code)) return;
    if (state.panel) return;
    if (state.home) {
      if (code === "Digit1" || code === "Digit2") fire(code === "Digit1" ? "pick0" : "pick1");
      else if (code === "Enter" || code === "Space") fire("pick" + s.lead);
      return;
    }
    fire({ Space: "jump", KeyE: "act", KeyM: "map", KeyQ: "wing", ShiftLeft: "sprint", Tab: "moves", KeyG: "guide" }[code]);
  }
  return {
    state,
    cancel,
    key,
    input,
    update(dt, t, world) {
      var _a;
      if (state.home) {
        world.showcase(t, 0, "home", 0, s.wear, s.lead);
        return;
      }
      if (!loaded && profile.ready()) {
        loaded = true;
        if (!g.talk && !g.steps && g.chapter > 0) g.begin(s.lead);
        else if (g.talk && g.talk.reply < 0 && !g.talk.side && g.chapter !== g.talk.index) {
          g.talk = null;
          g.placePal();
          g.say("\u5DF2\u63A5\u56DE\u4E91\u7AEF\u7684\u65C5\u7A0B");
        } else if (s.met && !g.palVisible) g.placePal();
      }
      if (g.door) g.travelDoor(dt);
      if (g.indoor) return;
      if (!state.panel && !g.door) {
        let remain = dt;
        while (remain > 1e-5) {
          const step = Math.min(1 / 45, remain);
          g.step(step);
          remain -= step;
        }
        if (g.gameResult) modal("result");
        if (g.retry != null && !g.guide) {
          const i = g.retry;
          g.retry = null;
          if (((_a = g.near()) == null ? void 0 : _a.kind) === "game") g.startGame(i);
        }
        elapsed += dt;
        if (elapsed > 12) {
          elapsed = 0;
          profile.mark();
        }
      }
      profile.fadeWind(g.flight, dt);
      world.explore(t, g);
    }
  };
}

}).call(this, __douyinInteractBridgeEnv.win, __douyinInteractBridgeEnv.loadDetail);

};
})(void 0, (typeof GameGlobal !== 'undefined' && GameGlobal || globalThis).dy).call(this);

export default module.exports;
