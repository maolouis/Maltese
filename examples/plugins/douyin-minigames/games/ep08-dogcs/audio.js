// 离线预制 44.1 kHz MP3 播放器（严禁运行时 WebAudio 合成）。
// - 每条音效轨使用固定大小实例池（3 槽位），触发时轮转并 seek(0) 复播，绝不每次 new Audio()
// - 首次用户点按后解锁；静音同时控制 BGM 与音效；切后台暂停、回前台恢复
const SFX = {
  shoot_bubble: { src: 'audio/shoot_bubble.mp3', size: 3, volume: 0.62 },
  hit_pop: { src: 'audio/hit_pop.mp3', size: 3, volume: 0.8 },
  headshot_ding: { src: 'audio/headshot_ding.mp3', size: 2, volume: 0.85 },
  reload_click: { src: 'audio/reload_click.mp3', size: 2, volume: 0.8 },
  jump: { src: 'audio/jump.mp3', size: 2, volume: 0.7 },
  round_win: { src: 'audio/round_win.mp3', size: 1, volume: 0.9 },
  round_lose: { src: 'audio/round_lose.mp3', size: 1, volume: 0.9 },
  ui_tap: { src: 'audio/ui_tap.mp3', size: 3, volume: 0.72 },
};

function makeHandle(src, loop, volume) {
  try {
    if (typeof dy !== 'undefined' && dy && typeof dy.createInnerAudioContext === 'function') {
      const c = dy.createInnerAudioContext();
      if (c) {
        c.src = src;
        c.loop = !!loop;
        c.autoplay = false;
        c.volume = volume;
        if (typeof c.onError === 'function') c.onError(function () {});
        return { c: c, kind: 'dy' };
      }
    }
  } catch (e) {}
  try {
    const a = new Audio();
    a.src = src;
    a.loop = !!loop;
    a.preload = 'auto';
    a.volume = volume;
    return { c: a, kind: 'html' };
  } catch (e) {
    return null;
  }
}

function restart(h) {
  if (!h) return;
  try {
    if (h.kind === 'dy') {
      try { h.c.stop(); } catch (e) {}
      const r = h.c.play();
      if (r && typeof r.catch === 'function') r.catch(function () {});
    } else {
      h.c.pause();
      try { h.c.currentTime = 0; } catch (e) {}
      const r = h.c.play();
      if (r && typeof r.catch === 'function') r.catch(function () {});
    }
  } catch (e) {}
}

function pauseHandle(h) {
  if (!h) return;
  try { h.c.pause(); } catch (e) {}
}

const pools = {};
let bgm = null;
let bgmStarted = false;

export const Sound = {
  muted: false,
  unlocked: false,
  bgmWanted: false,

  init: function (muted) {
    this.muted = !!muted;
    if (bgm) return;
    for (const name in SFX) {
      const def = SFX[name];
      const items = [];
      for (let i = 0; i < def.size; i++) items.push(makeHandle(def.src, false, def.volume));
      pools[name] = { items: items, idx: 0, volume: def.volume };
    }
    bgm = makeHandle('audio/bgm.mp3', true, 0.5);
  },

  // 首次用户手势后调用，允许播放声音
  unlock: function () {
    if (this.unlocked) return;
    this.unlocked = true;
    if (this.bgmWanted && !this.muted) this._playBgm();
  },

  setMuted: function (m) {
    this.muted = !!m;
    if (this.muted) {
      pauseHandle(bgm);
      for (const name in pools) {
        const arr = pools[name].items;
        for (let i = 0; i < arr.length; i++) pauseHandle(arr[i]);
      }
    } else if (this.bgmWanted && this.unlocked) {
      this._playBgm();
    }
  },

  _playBgm: function () {
    if (!bgm) return;
    try {
      bgm.c.loop = true;
      bgm.c.volume = 0.5;
      if (bgm.kind === 'dy') {
        bgm.c.play();
      } else {
        const r = bgm.c.play();
        if (r && typeof r.catch === 'function') r.catch(function () {});
      }
    } catch (e) {}
  },

  play: function (name) {
    if (this.muted || !this.unlocked) return;
    const p = pools[name];
    if (!p) return;
    const h = p.items[p.idx % p.items.length];
    p.idx = (p.idx + 1) % 997;
    if (!h) return;
    try { h.c.volume = p.volume; } catch (e) {}
    restart(h);
  },

  startBgm: function () {
    this.bgmWanted = true;
    bgmStarted = true;
    if (this.muted || !this.unlocked) return;
    // 已在播时不重复从头播放，仅在暂停状态下恢复
    this._playBgm();
  },

  stopBgm: function () {
    this.bgmWanted = false;
    pauseHandle(bgm);
  },

  // 切后台：暂停全部声音，不销毁
  onHide: function () {
    pauseHandle(bgm);
    for (const name in pools) {
      const arr = pools[name].items;
      for (let i = 0; i < arr.length; i++) pauseHandle(arr[i]);
    }
  },

  // 回前台：恢复 BGM（若应当播放且未静音）
  onShow: function () {
    if (this.bgmWanted && bgmStarted && !this.muted && this.unlocked) this._playBgm();
  },
};
