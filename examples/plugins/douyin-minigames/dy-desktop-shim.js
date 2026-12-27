// Runs only in an opaque sandbox. The parent selects the storage bucket.
(() => {
  const game = document.currentScript.dataset.game;
  const files = JSON.parse(document.getElementById("resources").textContent);
  const urls = new Map();
  const imports = Object.create(null);
  const mime = { mp3: "audio/mpeg", png: "image/png", jpg: "image/jpeg", ttf: "font/ttf", json: "application/json" };
  for (const [name, value] of Object.entries(files)) {
    const ext = name.split(".").pop();
    if (ext === "js") {
      const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
      const source = new TextDecoder().decode(bytes).replace(
        /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.\.?\/[^"']+\.js)\2/g,
        (_, prefix, quote, path) => {
          const parts = name.split("/").slice(0, -1);
          for (const part of path.split("/")) {
            if (part === "..") parts.pop();
            else if (part !== ".") parts.push(part);
          }
          return prefix + quote + "game/" + parts.join("/") + quote;
        });
      imports["game/" + name] = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    } else if (Object.hasOwn(mime, ext)) {
      urls.set(name, "data:" + mime[ext] + ";base64," + value);
    }
  }
  if (imports["game/vendor/three/build/three.module.js"]) imports.three = imports["game/vendor/three/build/three.module.js"];
  const map = document.createElement("script");
  map.type = "importmap";
  map.textContent = JSON.stringify({ imports });
  document.head.append(map);

  const local = path => urls.get(String(path).replace(/^\.\//, "")) || "data:,";
  for (const proto of [HTMLImageElement.prototype, HTMLMediaElement.prototype]) {
    const src = Object.getOwnPropertyDescriptor(proto, "src");
    Object.defineProperty(proto, "src", { ...src, set(path) { src.set.call(this, local(path)); } });
  }
  const AudioElement = window.Audio;
  const players = new Set();
  addEventListener("pagehide", () => {
    for (const player of players) player.pause();
    for (const url of Object.values(imports)) URL.revokeObjectURL(url);
  });
  window.Audio = function (path) {
    const audio = new AudioElement();
    audio.addEventListener("play", () => players.add(audio));
    for (const event of ["ended", "pause"]) audio.addEventListener(event, () => players.delete(audio));
    if (path) audio.src = path;
    return audio;
  };
  const Face = window.FontFace;
  window.FontFace = function (family, src, options) {
    return new Face(family, src.replace(/url\(['"]?([^'")]+)['"]?\)/, (_, path) => "url(" + local(path) + ")"), options);
  };
  window.fetch = async path => {
    if (!urls.has(path) || !path.endsWith(".json")) throw Error("offline");
    return new Response(Uint8Array.from(atob(files[path]), c => c.charCodeAt(0)));
  };

  let seq = 0;
  const pending = new Map();
  function request(op, archive = null) {
    return new Promise(resolve => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false }); }, 5000);
      pending.set(id, result => { clearTimeout(timer); resolve(result); });
      parent.postMessage({ type: "maltese.archive", game, op, id, archive }, "*");
    });
  }
  addEventListener("message", event => {
    const data = event.data;
    if (event.source !== parent || data?.type !== "maltese.result" || data.game !== game) return;
    pending.get(data.id)?.(data);
    pending.delete(data.id);
  });
  const scene = "detail";
  const listeners = new Set();
  const notify = () => {
    for (const fn of listeners) fn({ scene, type: document.hidden ? "hide" : "show", visible: !document.hidden });
  };
  addEventListener("visibilitychange", notify);
  window.dy = Object.freeze(Object.assign(Object.create(null), {
    loadArchive: () => request("load"),
    saveArchive: text => request("save", text),
    deferFeedReady: () => () => {},
    refreshSafeArea: () => null,
    watchSafeArea: () => ({ supportsChanges: false, unsubscribe() {} }),
    onLifecycleChange(fn) { listeners.add(fn); notify(); return () => listeners.delete(fn); },
    enterDetail: async () => {
      notify();
      return { ok: true };
    },
    createInnerAudioContext() {
      const audio = new Audio();
      audio.stop = () => { audio.pause(); audio.currentTime = 0; };
      audio.seek = seconds => { audio.currentTime = seconds; };
      audio.onError = fn => audio.addEventListener("error", fn);
      audio.offError = fn => audio.removeEventListener("error", fn);
      audio.destroy = () => { audio.pause(); players.delete(audio); };
      return audio;
    },
    setPreferredFramesPerSecond() {},
  }));
})();
