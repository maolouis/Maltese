// 预制 44.1 kHz MP3 播放器：优先 dy.createInnerAudioContext()，普通浏览器回退 new Audio()。
// 不使用任何 WebAudio 实时合成；第一次点按后再播声音；静音同时控制背景音乐与音效；切后台暂停、回前台按需恢复。

const SFX_FILES = {
  ui_move: 'audio/ui_move.mp3',
  ui_click: 'audio/ui_click.mp3',
  ui_start: 'audio/ui_start.mp3',
  jump: 'audio/jump.mp3',
  land: 'audio/land.mp3',
  slide: 'audio/slide.mp3',
  gear_up: 'audio/gear_up.mp3',
  gear_down: 'audio/gear_down.mp3',
  gear_null: 'audio/gear_null.mp3',
  pickup_burger: 'audio/pickup_burger.mp3',
  pickup_bone: 'audio/pickup_bone.mp3',
  bonus: 'audio/bonus.mp3',
  crash: 'audio/crash.mp3',
  record: 'audio/record.mp3',
  gameover: 'audio/gameover.mp3',
};

let changeHook = null;
const pools = {};
let bgmPlayer = null;
const bgmWanted = { playing: false };

function makeHandle(src, loop) {
  const dyObj = (typeof window !== 'undefined' && window.dy) ? window.dy : null;
  if (dyObj && typeof dyObj.createInnerAudioContext === 'function') {
    try {
      const c = dyObj.createInnerAudioContext();
      if (c) {
        c.src = src;
        c.loop = !!loop;
        c.autoplay = false;
        c.volume = 1;
        if (typeof c.onError === 'function') c.onError(function () {});
        return { c, kind: 'dy', src };
      }
    } catch (e) {}
  }
  try {
    const a = new Audio();
    a.src = src;
    a.loop = !!loop;
    a.preload = 'auto';
    a.volume = 1;
    return { c: a, kind: 'html', src };
  } catch (e) {
    return null;
  }
}

function safePlay(h) {
  if (!h) return;
  try {
    if (h.kind === 'dy') {
      try { h.c.stop(); } catch (e) {}
      const r = h.c.play();
      if (r && typeof r.catch === 'function') r.catch(function () {});
    } else {
      h.c.pause();
      try { if (typeof h.c.seek === 'function') h.c.seek(0); } catch (e) {}
      const r = h.c.play();
      if (r && typeof r.catch === 'function') r.catch(function () {});
    }
  } catch (e) {}
}

function safePause(h) {
  if (!h) return;
  try { h.c.pause(); } catch (e) {}
}

function bgmStart() {
  if (!bgmPlayer) bgmPlayer = makeHandle('audio/bgm.mp3', true);
  if (!bgmPlayer) return;
  try { bgmPlayer.c.loop = true; bgmPlayer.c.volume = 0.85; } catch (e) {}
  if (bgmPlayer.kind === 'dy') {
    try { bgmPlayer.c.play(); } catch (e) {}
  } else {
    try {
      const r = bgmPlayer.c.play();
      if (r && typeof r.catch === 'function') r.catch(function () {});
    } catch (e) {}
  }
}

export const Sound = {
  muted: false,
  userSet: false,
  unlocked: false,

  unlock: function () {
    this.unlocked = true;
  },

  notifyChange: function (fn) {
    changeHook = fn;
  },

  setMuted: function (m) {
    this.muted = !!m;
    this.userSet = true;
    if (this.muted) {
      safePause(bgmPlayer);
      for (const k in pools) {
        const arr = pools[k];
        for (let i = 0; i < arr.items.length; i++) safePause(arr.items[i]);
      }
    } else if (bgmWanted.playing && this.unlocked) {
      bgmStart();
    }
    if (changeHook) changeHook();
  },

  applyMuted: function (m) {
    this.muted = !!m;
    if (this.muted) {
      safePause(bgmPlayer);
      for (const k in pools) {
        const arr = pools[k];
        for (let i = 0; i < arr.items.length; i++) safePause(arr.items[i]);
      }
    } else if (bgmWanted.playing && this.unlocked) {
      bgmStart();
    }
  },

  playSfx: function (name, vol) {
    if (this.muted || !this.unlocked) return;
    const src = SFX_FILES[name];
    if (!src) return;
    if (!pools[name]) {
      pools[name] = { items: [makeHandle(src, false), makeHandle(src, false)], idx: 0 };
    }
    const p = pools[name];
    const h = p.items[p.idx % p.items.length];
    p.idx++;
    if (!h) return;
    try { h.c.volume = vol == null ? 1 : vol; } catch (e) {}
    safePlay(h);
  },

  uiMove: function () { this.playSfx('ui_move', 0.85); },
  uiClick: function () { this.playSfx('ui_click', 0.8); },
  uiStart: function () { this.playSfx('ui_start', 0.95); },
  jump: function () { this.playSfx('jump', 0.95); },
  land: function () { this.playSfx('land', 0.7); },
  slide: function () { this.playSfx('slide', 0.85); },
  gearUp: function () { this.playSfx('gear_up', 0.9); },
  gearDown: function () { this.playSfx('gear_down', 0.9); },
  gearNull: function () { this.playSfx('gear_null', 0.75); },
  pickup: function (kind, combo) {
    if (kind === 'burger') this.playSfx('pickup_burger', 0.95);
    else this.playSfx('pickup_bone', 0.95);
    if (combo && combo % 5 === 0) {
      const self = this;
      setTimeout(function () { self.playSfx('bonus', 0.9); }, 60);
    }
  },
  crash: function () { this.playSfx('crash', 1); },
  record: function () { this.playSfx('record', 0.95); },
  achieve: function () { this.playSfx('record', 0.9); },
  gameover: function () { this.playSfx('gameover', 0.95); },

  startBgm: function () {
    bgmWanted.playing = true;
    if (this.muted || !this.unlocked) return;
    bgmStart();
  },

  stopBgm: function () {
    bgmWanted.playing = false;
    safePause(bgmPlayer);
  },

  onHide: function () {
    safePause(bgmPlayer);
    for (const k in pools) {
      const arr = pools[k];
      for (let i = 0; i < arr.items.length; i++) safePause(arr.items[i]);
    }
  },

  onShow: function () {
    if (bgmWanted.playing && !this.muted && this.unlocked) {
      if (!bgmPlayer) bgmPlayer = makeHandle('audio/bgm.mp3', true);
      if (bgmPlayer) {
        try {
          if (bgmPlayer.kind === 'dy') bgmPlayer.c.play();
          else {
            const r = bgmPlayer.c.play();
            if (r && typeof r.catch === 'function') r.catch(function () {});
          }
        } catch (e) {}
      }
    }
  },
};
