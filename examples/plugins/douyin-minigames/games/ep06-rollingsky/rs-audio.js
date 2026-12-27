// 滚动的小狗 · 音频播放器
// 全部声音都是工程 audio/ 目录下的离线预制 MP3（44.1kHz），运行期只负责播放、切歌与静音，不做任何实时合成。
const SFX_NAMES = ['gem', 'pad', 'hit', 'fall', 'win', 'ui', 'unlock', 'crumble', 'hop'];
const MIN_INTERVAL = { gem: 40, pad: 90, hit: 130, fall: 150, win: 220, ui: 60, unlock: 160, crumble: 100, hop: 70 };
const SFX_VOLUME = { gem: 0.72, pad: 0.82, hit: 0.86, fall: 0.8, win: 0.82, ui: 0.6, unlock: 0.78, crumble: 0.62, hop: 0.5 };
const BGM_KEYS = ['bgm_sky', 'bgm_sunset', 'bgm_cyber','bgm_bach','bgm_fate'];
const BGM_VOLUME = 0.55;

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

export function createRsAudio() {
  const pools = {};
  const lastPlay = {};
  const cursor = {};
  const bgms = {};
  const bgmPlaying = {};
  let bgmWanted = '';
  let bgmPaused = false;
  let unlocked = false;
  let suspended = false;

  function pauseCtx(c) {
    try { if (typeof c.pause === 'function') c.pause(); } catch (e) {}
  }
  function playCtx(c) {
    try {
      const p = c.play && c.play();
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) {}
  }

  const api = {
    muted: false,
    silent: false,
    unlock() {
      if (unlocked) return;
      unlocked = true;
      if (!pools.ui) pools.ui = [makeCtx('sfx_ui')].filter(Boolean);
      api.applyGain();
    },
    applyGain() {
      for (let i = 0; i < BGM_KEYS.length; i++) {
        const key = BGM_KEYS[i];
        const c = bgms[key];
        if (!c) continue;
        const want = bgmWanted === key && !api.silent && !suspended && !bgmPaused && unlocked;
        if (want) {
          if (!bgmPlaying[key]) {
            try { c.volume = api.muted ? 0 : BGM_VOLUME; } catch (e) {}
            playCtx(c);
            bgmPlaying[key] = true;
          } else {
            try { c.volume = api.muted ? 0 : BGM_VOLUME; } catch (e) {}
          }
        } else if (bgmPlaying[key]) {
          pauseCtx(c);
          bgmPlaying[key] = false;
        }
      }
    },
    play(name) {
      if (!name || SFX_NAMES.indexOf(name) < 0) return;
      const now = Date.now();
      const gap = MIN_INTERVAL[name] || 40;
      if (lastPlay[name] && now - lastPlay[name] < gap) return;
      lastPlay[name] = now;
      if (api.muted || api.silent || suspended) return;
      if (!pools[name]) {
        pools[name] = [makeCtx('sfx_' + name), makeCtx('sfx_' + name)].filter(Boolean);
        cursor[name] = 0;
      }
      const list = pools[name];
      if (!list.length) return;
      const ctx = list[(cursor[name] || 0) % list.length];
      cursor[name] = (cursor[name] || 0) + 1;
      try {
        if (ctx.stop) ctx.stop();
        if (ctx.seek) { try { ctx.seek(0); } catch (e) {} }
        ctx.volume = SFX_VOLUME[name] != null ? SFX_VOLUME[name] : 0.8;
        playCtx(ctx);
      } catch (e) {}
    },
    // 切到某一首 BGM（不存在则保持静音）；restart=true 时从头播放
    syncStep(run, dt) {
      const c = bgms[bgmWanted];
      if (!c || !bgmPlaying[bgmWanted] || run.state !== 'running') return dt;
      const pos = c.currentTime;
      if (!(pos > 0) || pos === run.lastClock) return dt;
      run.lastClock = pos;
      const delta = pos - run.trackT;
      if (Math.abs(delta) > 0.42) {
        try { if (c.seek) c.seek(run.trackT); } catch (e) {}
        return dt;
      }
      return dt + Math.max(-dt*.15,Math.min(dt*.15,(delta-dt)*.2));
    },
    playBgm(key, restart, startAt) {
      if (BGM_KEYS.indexOf(key) < 0) return;
      if (bgmWanted === key && !restart) {
        bgmPaused = false;
        api.applyGain();
        return;
      }
      const prev = bgmWanted;
      bgmWanted = key;
      bgmPaused = false;
      if (prev && prev !== key) {
        const old = bgms[prev];
        if (old) {
          pauseCtx(old);
          bgmPlaying[prev] = false;
          try { if (old.seek) old.seek(0); } catch (e) {}
        }
      }
      if (!bgms[key]) {
        const c = makeCtx(key);
        if (c) {
          try { c.loop = true; } catch (e) {}
          bgms[key] = c;
        }
      }
      const cur = bgms[key];
      if (cur && restart) {
        try { if (cur.seek) cur.seek(startAt || 0); } catch (e) {}
        bgmPlaying[key] = false;
      }
      api.applyGain();
    },
    stopBgm() {
      bgmWanted = '';
      bgmPaused = false;
      for (let i = 0; i < BGM_KEYS.length; i++) {
        const key = BGM_KEYS[i];
        if (bgmPlaying[key] && bgms[key]) {
          pauseCtx(bgms[key]);
          bgmPlaying[key] = false;
        }
        if (bgms[key]) { try { if (bgms[key].seek) bgms[key].seek(0); } catch (e) {} }
      }
    },
    pauseBgm() {
      bgmPaused = true;
      api.applyGain();
    },
    resumeBgm() {
      bgmPaused = false;
      api.applyGain();
    },
    setMuted(muted) {
      api.muted = !!muted;
      api.applyGain();
    },
    onHide() {
      suspended = true;
      api.applyGain();
    },
    onShow() {
      suspended = false;
      api.applyGain();
    },
  };
  return api;
}

export const audio = createRsAudio();
