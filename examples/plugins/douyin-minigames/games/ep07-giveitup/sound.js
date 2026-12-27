// 音频播放层：只播放包内预制的 44.1 kHz MP3 文件，运行时不实时合成任何声音。
// BGM 每关固定一首，严格从 0 秒播放（曲目自带 4 拍预备拍），与关卡节拍时间轴对齐。

const BGM_FILES = {
  ...Object.fromEntries([120,136,144,152,156,168,184].map(n=>['pulse'+n,'audio/pulse'+n+'.mp3'])),
  morning: 'audio/bgm_level1.mp3',
  coffee: 'audio/bgm_level2.mp3',
  weekend: 'audio/bgm_level3.mp3',
};

const SFX_FILES = {
  button: 'audio/button.mp3',
  tick: 'audio/tick.mp3',
  land: 'audio/land.mp3',
  jump: 'audio/jump.mp3',
  perfect: 'audio/perfect.mp3',
  good: 'audio/good.mp3',
  fail: 'audio/fail.mp3',
  clear: 'audio/clear.mp3',
};

const SFX_VOL = {
  button: 0.5,
  tick: 0.55,
  land: 0.5,
  jump: 0.42,
  perfect: 0.68,
  good: 0.55,
  fail: 0.8,
  clear: 0.85,
};

const BGM_VOL = 0.62;

let muted = false;
let bgmCache = {};
let sfxCache = {};
let currentBgm = null;
let currentBgmId = null;
let resumeAfterHide = false;

function makeAudio(src) {
  try {
    const a = new Audio(src);
    a.preload = 'auto';
    return a;
  } catch (e) {
    return null;
  }
}

function safePlay(a) {
  if (!a) return;
  try {
    const p = a.play();
    if (p && typeof p.catch === 'function') p.catch(function () {});
  } catch (e) {}
}

function getBgm(id) {
  if (!BGM_FILES[id]) return null;
  if (!bgmCache[id]) {
    const a = makeAudio(BGM_FILES[id]);
    if (!a) return null;
    a.loop = id.startsWith('pulse');
    bgmCache[id] = a;
  }
  return bgmCache[id];
}

function getSfx(name) {
  if (!SFX_FILES[name]) return null;
  if (!sfxCache[name]) sfxCache[name] = makeAudio(SFX_FILES[name]);
  return sfxCache[name];
}

export const Sound = {
  setMuted(m) {
    muted = !!m;
    if (currentBgm) {
      try { currentBgm.volume = muted ? 0 : BGM_VOL; } catch (e) {}
    }
  },

  isMuted() {
    return muted;
  },

  // 从头播放某关 BGM（点击「开始挑战 / 再来一次」时调用，属于用户手势内）
  playBgm(levelId, offset=0) {
    const next = getBgm(levelId);
    if (currentBgm && currentBgm !== next) {
      try { currentBgm.pause(); currentBgm.currentTime = 0; } catch (e) {}
    }
    if (!next) return;
    currentBgm = next;
    currentBgmId = levelId;
    resumeAfterHide = false;
    try {
      next.pause();
      next.currentTime = offset;
      next.volume = muted ? 0 : BGM_VOL;
      safePlay(next);
    } catch (e) {}
  },

  // autoResume=true 表示这次暂停由切后台引起，回前台会自动恢复；
  // 玩家手动暂停/离开详情时传 false，避免回前台时误恢复。
  pauseBgm(autoResume) {
    if (!currentBgm) {
      resumeAfterHide = false;
      return;
    }
    try {
      if (!currentBgm.paused) currentBgm.pause();
    } catch (e) {}
    resumeAfterHide = autoResume === true;
  },

  resumeBgm() {
    if (!currentBgm) return;
    try {
      currentBgm.volume = muted ? 0 : BGM_VOL;
      if (resumeAfterHide || currentBgm.paused) safePlay(currentBgm);
      resumeAfterHide = false;
    } catch (e) {}
  },

  stopBgm() {
    if (currentBgm) {
      try { currentBgm.pause(); currentBgm.currentTime = 0; } catch (e) {}
    }
    currentBgm = null;
    currentBgmId = null;
    resumeAfterHide = false;
  },

  currentTrack() {
    return currentBgmId;
  },

  // 切后台 / 回前台：只暂停和恢复当前 BGM，不重头播放
  onHide() {
    if (!currentBgm) return;
    try {
      if (!currentBgm.paused) {
        currentBgm.pause();
        resumeAfterHide = true;
      }
    } catch (e) {}
  },

  onShow() {
    if (!currentBgm) return;
    if (resumeAfterHide) {
      try {
        currentBgm.volume = muted ? 0 : BGM_VOL;
        safePlay(currentBgm);
      } catch (e) {}
      resumeAfterHide = false;
    }
  },

  playSfx(name, gain) {
    if (muted) return;
    const a = getSfx(name);
    if (!a) return;
    try {
      a.pause();
      a.currentTime = 0;
      a.volume = Math.max(0, Math.min(1, (SFX_VOL[name] == null ? 0.5 : SFX_VOL[name]) * (gain == null ? 1 : gain)));
      safePlay(a);
    } catch (e) {}
  },
};
