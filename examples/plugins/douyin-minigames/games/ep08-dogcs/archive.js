// 个人云存档：dy.loadArchive / dy.saveArchive。先成功读档才允许写；合并取最大/并集；同类写至少间隔 3 秒
import { SKINS, defaultSkinFor, isSkinUnlocked, getSkin } from './skins.js';

const SAVE_GAP_MS = 3200;
const MAX_FIELDS = ['defuses','bones','heads','bestScore', 'bestKills', 'bestStreak'];

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function createArchive() {
  const state = {
    version: 2,defuses:0,bones:0,heads:0,
    bestScore: 0,
    bestKills: 0,
    totalKills: 0,
    wins: 0,
    bestStreak: 0,
    unlockedSkins: ['ct_default', 't_default'],
    selectedFaction: 'CT',
    selectedSkin: 'ct_default',
    selectedCT: 'ct_default',
    selectedT: 't_default',
    muted: false,
  };

  let canSave = false;       // 成功读档后才允许写云档
  let loadTried = false;
  let pending = false;
  let saving = false;
  let saveTimer = null;
  let lastSaveAt = 0;
  let loadPromise = null;
  let onHideFlush = false;
  const listeners = [];

  function emit() {
    for (const fn of listeners) {
      try { fn(state); } catch (e) { console.warn('[archive] listener', e); }
    }
  }

  function normalize(raw) {
    const out = {}; for(const k of MAX_FIELDS)out[k]=num(raw[k]);
    out.bestScore = num(raw.bestScore);
    out.bestKills = num(raw.bestKills);
    out.totalKills = num(raw.totalKills);
    out.wins = num(raw.wins);
    out.bestStreak = num(raw.bestStreak);
    const set = new Set(['ct_default', 't_default']);
    if (Array.isArray(raw.unlockedSkins)) {
      for (const id of raw.unlockedSkins) {
        if (SKINS.some((s) => s.id === id)) set.add(id);
      }
    }
    out.unlockedSkins = Array.from(set);
    const f = raw.selectedFaction === 'T' ? 'T' : 'CT';
    out.selectedFaction = f;
    const defCT = 'ct_default';
    const defT = 't_default';
    const validPick = (id, faction) => {
      if (typeof id !== 'string') return null;
      const sk = SKINS.find((s) => s.id === id);
      if (!sk) return null;
      if (sk.faction !== 'ANY' && sk.faction !== faction) return null;
      return sk.id;
    };
    const ct = validPick(raw.selectedCT, 'CT') || defCT;
    const tt = validPick(raw.selectedT, 'T') || defT;
    out.selectedCT = ct;
    out.selectedT = tt;
    let sel = validPick(raw.selectedSkin, f);
    if (!sel) sel = f === 'T' ? tt : ct;
    out.selectedSkin = sel;
    out.selectedFaction = f;
    out.muted = raw.muted === true;
    return out;
  }

  function mergeRemote(remote) {
    // 数值取最大
    for (const k of MAX_FIELDS) state[k] = Math.max(state[k], remote[k]);
    state.totalKills = Math.max(state.totalKills, remote.totalKills);
    state.wins = Math.max(state.wins, remote.wins);
    state.selectedFaction=remote.selectedFaction;
    for(const t of ['CT','T']){
      const sk=getSkin(remote['selected'+t]);
      state['selected'+t]=isSkinUnlocked(sk,state)?sk.id:defaultSkinFor(t);
    }
    state.selectedSkin=state['selected'+state.selectedFaction];
    state.muted=remote.muted;
    // 已解锁取并集
    const set = new Set([...state.unlockedSkins, ...remote.unlockedSkins]);
    for (const id of SKINS.map((s) => s.id)) {
      // 根据合并后的战绩再补齐（例如远端已达成但未写入 unlockedSkins）
      const sk = getSkin(id);
      if (sk.faction === 'ANY' && isSkinUnlocked(sk, state)) set.add(id);
    }
    state.unlockedSkins = SKINS.map((s) => s.id).filter((id) => set.has(id));
    emit();
  }

  function scheduleSave(delay) {
    if (!canSave) return;
    pending = true;
    if (saveTimer) return;
    const wait = Math.max(0, SAVE_GAP_MS - (Date.now() - lastSaveAt));
    const d = Math.max(wait, delay === undefined ? 260 : delay);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush();
    }, d);
  }

  async function flush() {
    if (!canSave || !pending || saving) return;
    if (Date.now() - lastSaveAt < SAVE_GAP_MS - 60) {
      scheduleSave();
      return;
    }
    saving = true;
    pending = false;
    const text = JSON.stringify(state);
    let res = null;
    try {
      res = await dy.saveArchive(text);
    } catch (e) {
      console.warn('[archive] saveArchive threw', e);
    }
    saving = false;
    if (res && res.ok) {
      lastSaveAt = Date.now();
      if (pending) scheduleSave(120);
    } else {
      pending = true;
      if (res) console.warn('[archive] save failed code=' + res.code + ' logid=' + (res.logid || '') + ' msg=' + (res.message || ''));
      // 失败保留待写，稍后重试
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      saveTimer = setTimeout(() => { saveTimer = null; flush(); }, 4000);
    }
  }

  async function load() {
    if (loadPromise) return loadPromise;
    loadTried = true;
    loadPromise = (async () => {
      let res = null;
      try {
        if (typeof dy !== 'undefined' && dy && typeof dy.loadArchive === 'function') {
          res = await dy.loadArchive();
        }
      } catch (e) {
        console.warn('[archive] loadArchive threw', e);
      }
      if (!res || !res.ok) {
        if (res) console.warn('[archive] load failed code=' + res.code + ' logid=' + (res.logid || ''));
        canSave = false;
        return false;
      }
      if (!res.exist) {
        // 首次游玩：可以写
        canSave = true;
        return true;
      }
      if (typeof res.archive !== 'string' || !res.archive) {
        canSave = false;
        return false;
      }
      let raw = null;
      try {
        raw = JSON.parse(res.archive);
      } catch (e) {
        console.warn('[archive] corrupt archive, keep memory only');
        canSave = false;
        return false;
      }
      if (!raw || typeof raw !== 'object') { canSave = false; return false; }
      const remote = normalize(raw);
      mergeRemote(remote);
      canSave = true;
      if (pending) scheduleSave();
      return true;
    })();
    const ok = await loadPromise;
    loadPromise = null;
    return ok;
  }

  function recheckUnlocked() {
    const unlocked = new Set(state.unlockedSkins);
    const fresh = [];
    for (const sk of SKINS) {
      if (!unlocked.has(sk.id) && isSkinUnlocked(sk, state)) {
        fresh.push(sk);
        unlocked.add(sk.id);
      }
    }
    if (fresh.length) {
      state.unlockedSkins = SKINS.map((s) => s.id).filter((id) => unlocked.has(id));
    }
    return fresh;
  }

  return {
    state,
    get canSave() { return canSave; },
    get loadTried() { return loadTried; },
    get pending() { return pending; },
    onChange(fn) { listeners.push(fn); },
    load,
    scheduleSave,
    flush,
    recheckUnlocked,

    addKills(n) {
      const k = Math.max(0, Math.floor(n || 0));
      if (!k) return [];
      state.totalKills += k;
      state.bestKills = Math.max(state.bestKills, 0);
      const fresh = recheckUnlocked();
      emit();
      scheduleSave();
      return fresh;
    },
    updateMax(patch) {
      let changed = false;
      for (const k of MAX_FIELDS) {
        if (patch[k] !== undefined && patch[k] > state[k]) { state[k] = Math.floor(patch[k]); changed = true; }
      }
      if (patch.bestScoreRun !== undefined && patch.bestScoreRun > state.bestScore) { state.bestScore = Math.floor(patch.bestScoreRun); changed = true; }
      if (patch.keepRunBest) {
        // 用于中途实时刷新本局最高分（不落盘，只更新界面）
        if (patch.keepRunBest.score > state.uiRunScore) state.uiRunScore = patch.keepRunBest.score;
      }
      const fresh = recheckUnlocked();
      if (changed || fresh.length) { emit(); scheduleSave(); }
      return fresh;
    },
    addWin(count) {
      state.wins += Math.max(1, Math.floor(count || 1));
      const fresh = recheckUnlocked();
      emit();
      scheduleSave();
      return fresh;
    },
    setBestStreak(v) {
      if (v > state.bestStreak) {
        state.bestStreak = Math.floor(v);
        const fresh = recheckUnlocked();
        emit();
        scheduleSave();
        return fresh;
      }
      return [];
    },
    setFaction(faction) {
      const f = faction === 'T' ? 'T' : 'CT';
      state.selectedFaction = f;
      state.selectedSkin = f === 'T' ? state.selectedT : state.selectedCT;
      emit();
      scheduleSave();
    },
    selectSkin(skinId) {
      const f = state.selectedFaction;
      const sk = SKINS.find((s) => s.id === skinId);
      if (!sk) return false;
      if (sk.faction !== 'ANY' && sk.faction !== f) return false;
      if (!isSkinUnlocked(sk, state)) return false;
      state.selectedSkin = sk.id;
      if (f === 'T') state.selectedT = sk.id; else state.selectedCT = sk.id;
      emit();
      scheduleSave();
      return true;
    },
    setMuted(m) {
      state.muted = !!m;
      emit();
      scheduleSave();
    },
    resetMemoryOnly() {
      state.defuses=state.bones=state.heads=0;state.bestScore = 0; state.bestKills = 0; state.totalKills = 0; state.wins = 0; state.bestStreak = 0;
      state.unlockedSkins = ['ct_default', 't_default'];
      state.selectedFaction = 'CT';
      state.selectedCT = 'ct_default'; state.selectedT = 't_default'; state.selectedSkin = 'ct_default';
      emit();
    },
    onHide() {
      if (canSave && pending) { onHideFlush = true; flush(); }
    },
    onShow() {
      onHideFlush = false;
      if (!canSave && loadTried) load();
    },
  };
}

export function defaultSkinForFaction(faction) {
  return defaultSkinFor(faction);
}
