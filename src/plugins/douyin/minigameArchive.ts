function validArchive(text: unknown): text is string {
  if (typeof text !== "string" || text.length > 65536 || new TextEncoder().encode(text).length > 65536) return false;
  try {
    JSON.parse(text, (key, value) => {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw Error("unsafe key");
      return value;
    });
    return true;
  } catch {
    return false;
  }
}

export function handleArchive(event: MessageEvent, frame: Window | null, game: string, storage: Storage) {
  if (!frame || event.source !== frame || event.origin !== "null") return;
  const m = event.data;
  if (!m || Object.getPrototypeOf(m) !== Object.prototype ||
      Object.keys(m).sort().join(",") !== "archive,game,id,op,type" ||
      m.type !== "maltese.archive" || m.game !== game || !Number.isSafeInteger(m.id) || m.id <= 0 ||
      !(m.op === "load" ? m.archive === null : m.op === "save" && validArchive(m.archive))) return;
  const key = "maltese.douyin-minigames.archive." + game;
  const reply = { type: "maltese.result", game, id: m.id };
  try {
    if (m.op === "save") storage.setItem(key, m.archive);
    const archive = storage.getItem(key);
    if (archive !== null && !validArchive(archive)) throw Error("invalid archive");
    frame.postMessage({ ...reply, ok: true, exist: archive !== null, archive }, "*");
  } catch {
    frame.postMessage({ ...reply, ok: false, message: "storage unavailable" }, "*");
  }
}
