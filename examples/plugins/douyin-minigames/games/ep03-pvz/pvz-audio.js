// PVZ 离线音效与循环 BGM 播放器（全部播放包内已生成 MP3，不做任何运行时音频合成）
const SFX_NAMES = [
  'ui', 'bad', 'start', 'plant', 'produce', 'collect', 'shoot', 'ice',
  'hit', 'bite', 'kill', 'cart', 'shovel', 'roar', 'alarm', 'boss',
  'wave', 'win', 'lose'
];
const MIN_INTERVAL = {
  shoot: 70, hit: 60, bite: 110, collect: 45, produce: 70,
  kill: 50, ui: 50, bad: 90, plant: 50
};
const VOLUME_SCALE = {
  shoot: 0.38, hit: 0.4, bite: 0.45, produce: 0.5, collect: 0.65,
  ui: 0.6, bgm: 0.28
};

function getDy() {
  if (typeof window !== 'undefined' && window.dy) return window.dy;
  if (typeof globalThis !== 'undefined' && globalThis.dy) return globalThis.dy;
  return null;
}

function makeCtx(relPath) {
  const full = 'audio/' + relPath + '.mp3';
  const dy = getDy();
  if (dy && typeof dy.createInnerAudioContext === 'function') {
    try {
      const c = dy.createInnerAudioContext();
      c.src = full;
      return c;
    } catch (e) {}
  }
  if (typeof Audio !== 'undefined') {
    try { return new Audio(full); } catch (e) {}
  }
  return null;
}

export function createPvzAudio() {
  const pools = {};
  const lastPlay = {};
  const cursor = {};
  let bgm = null;
  let bgmWanted = false;
  let bgmPlaying = false;
  let unlocked = false;
  let suspended = false;

  const api = {
    muted: false,
    silent: false,
    init() { api.unlock(); },
    unlock() {
      unlocked = true;
      // 预热一个短音上下文，保证移动端第一次点按后音频通道可用
      if (!pools.ui) pools.ui = [makeCtx('ui')].filter(Boolean);
      api.applyGain();
    },
    applyGain() {
      if (bgm) {
        try {
          if (api.muted || api.silent || suspended || !bgmWanted) {
            if (typeof bgm.pause === 'function') bgm.pause();
            bgmPlaying = false;
          } else {
            bgm.volume = VOLUME_SCALE.bgm || 0.28;
            if (!bgmPlaying && unlocked && typeof bgm.play === 'function') {
              const p = bgm.play();
              if (p && typeof p.catch === 'function') p.catch(() => {});
              bgmPlaying = true;
            }
          }
        } catch (e) {}
      }
    },
    play(name) {
      if (!name || !SFX_NAMES.includes(name)) return;
      const now = Date.now();
      const gap = MIN_INTERVAL[name] || 40;
      if (lastPlay[name] && now - lastPlay[name] < gap) return;
      lastPlay[name] = now;
      if (api.muted || api.silent || suspended) return;
      if (!pools[name]) {
        pools[name] = [makeCtx(name), makeCtx(name)].filter(Boolean);
        cursor[name] = 0;
      }
      const list = pools[name];
      if (!list.length) return;
      const ctx = list[(cursor[name] || 0) % list.length];
      cursor[name] = (cursor[name] || 0) + 1;
      try {
        if (ctx.stop) ctx.stop();
        if (ctx.seek) { try { ctx.seek(0); } catch (e) {} }
        ctx.volume = VOLUME_SCALE[name] != null ? VOLUME_SCALE[name] : 0.85;
        const p = ctx.play && ctx.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) {}
    },
    startBgm() {
      bgmWanted = true;
      if (!bgm) {
        bgm = makeCtx('bgm');
        if (bgm) {
          try { bgm.loop = true; } catch (e) {}
        }
      }
      api.applyGain();
    },
    stopBgm() {
      bgmWanted = false;
      bgmPlaying = false;
      if (bgm && typeof bgm.pause === 'function') {
        try { bgm.pause(); } catch (e) {}
      }
    },
    onHide() {
      suspended = true;
      api.applyGain();
    },
    onShow() {
      suspended = false;
      api.applyGain();
    }
  };
  return api;
}

export const PvzSound = createPvzAudio();
