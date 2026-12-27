// EP07《永不言弃·小狗版》共用美术：配色、小狗皮肤绘制、几何背景、爪印/小花/图标。
// 小鸡毛与小白使用老板素材库 GIF 离线抽帧后的 PNG 条带；其余解锁皮肤保留原创矢量造型。
// DPR2 下保持清晰；每帧不创建渐变对象。

export const FONT_FALLBACK = 'GameFont, "Noto Sans SC", sans-serif';
let CURRENT_FONT = FONT_FALLBACK;
export function setActiveFont(family) {
  CURRENT_FONT = family || FONT_FALLBACK;
}

const PET_SPRITE_FILES = {
  jimao: {
    idle: 'assets/pets/jimao_idle.png',
    jump: 'assets/pets/jimao_jump.png',
    fail: 'assets/pets/jimao_fail.png',
  },
  xiaobai: {
    idle: 'assets/pets/xiaobai_idle.png',
    jump: 'assets/pets/xiaobai_jump.png',
    fail: 'assets/pets/xiaobai_fail.png',
  },
};
const PET_SPRITES = {};
const PET_FRAME_SIZE = 160;
const PET_FRAME_COUNT = 8;

export function preloadPetSprites(onEach) {
  if (typeof Image === 'undefined') return;
  Object.keys(PET_SPRITE_FILES).forEach(function (skinId) {
    const states = PET_SPRITE_FILES[skinId];
    Object.keys(states).forEach(function (state) {
      const key = skinId + ':' + state;
      if (PET_SPRITES[key]) return;
      const image = new Image();
      PET_SPRITES[key] = { image: image, ready: false, failed: false };
      image.onload = function () {
        PET_SPRITES[key].ready = true;
        if (typeof onEach === 'function') onEach();
      };
      image.onerror = function () {
        PET_SPRITES[key].failed = true;
      };
      image.src = states[state];
    });
  });
}

// Face anchors in the original 160px frames, before the body transform.
const PET_FACES = {
  jimao: {idle:[69,57,.13],jump:[77,68,-.49],fail:[69,72,.04]},
  xiaobai: {idle:[85,66,0],jump:[89,51,-.21],fail:[86,73,0]}
};
function drawExpression(ctx, skin, state, mood, pulse) {
  const [x,y,angle]=PET_FACES[skin][state];
  const ink='#251716', excited=mood==='star', surprised=mood==='fail';
  ctx.save();
  ctx.translate(x,y);
  ctx.rotate(angle);
  function oval(x,y,w,h,color) {
    ctx.fillStyle=color;
    ctx.beginPath();ctx.ellipse(x,y,w,h,0,0,Math.PI*2);ctx.fill();
  }
  // Cover only the original features. Keep the outline, ears and collar intact.
  oval(0,0,18,10,skin==='xiaobai'?'#fff':state==='jump'?'#e6cfa4':'#ebcd9c');
  ctx.lineCap='round';ctx.lineWidth=3.2;ctx.strokeStyle=ink;
  for(const side of [-1,1]){
    const ex=side*12;
    oval(side*17,3,5,3.3,'#ff9086');
    if(surprised){
      oval(ex,-4,3.7,5,ink);oval(ex-1,-6,1.3,1.5,'white');
    }else if(excited){
      const radius=6.6+pulse;
      oval(ex,-4,radius,radius,ink);
      ctx.beginPath();
      for(let j=0;j<8;j++){
        const a=j*Math.PI/4,r=j%2?2.1:radius-.8;
        ctx.lineTo(ex+Math.cos(a)*r,-4+Math.sin(a)*r);
      }
      ctx.fillStyle='#ffe34c';ctx.fill();
    }else{
      ctx.beginPath();ctx.moveTo(ex-4,-3);ctx.quadraticCurveTo(ex,-11-pulse,ex+4,-3);ctx.stroke();
    }
  }
  oval(0,-2,3.3,2.2,ink);
  if(surprised) oval(0,6,4,4.5,ink);
  else {
    const h=(excited?6:4)+pulse;
    oval(0,5,7,h,ink);oval(0,6+h*.45,4.7,h*.62,'#ff6674');
    ctx.beginPath();ctx.moveTo(-9,1);ctx.quadraticCurveTo(-5,5,0,0);
    ctx.quadraticCurveTo(5,5,9,1);ctx.stroke();
  }
  ctx.restore();
}

function drawOwnerPetSprite(ctx, skinId, cx, feetY, size, opts) {
  if (skinId !== 'jimao' && skinId !== 'xiaobai') return false;
  const o = opts || {};
  const air = o.air == null ? 0 : Math.max(0, Math.min(1, o.air));
  const mood = o.mood || 'idle';
  const state = mood === 'fail' ? 'fail' : (air > 0.08 || mood === 'happy' || mood === 'perfect' ? 'jump' : 'idle');
  const holder = PET_SPRITES[skinId + ':' + state];
  if (!holder || !holder.ready) return false;
  // 每次起跳固定同一姿态，避免随墙钟切换不同大小及方向的帧。
  const frame = state === 'jump' ? (skinId === 'jimao' ? 1 : 0) : 0;
  const drawSize = size * (skinId === 'xiaobai' && frame === 0 && state === 'jump' ? 1.12 : 1.29);
  const mirror = skinId === 'jimao' && state !== 'jump';
  const scaleX = o.scaleX == null ? 1 : o.scaleX;
  const scaleY = o.scaleY == null ? 1 : o.scaleY;
  ctx.save();
  ctx.translate(cx, feetY + (o.offsetY || 0));
  if (!o.noShadow) {
    ctx.save();
    ctx.globalAlpha = 0.16 * (1 - 0.35 * air);
    ctx.fillStyle = '#3B2A1E';
    ctx.beginPath();
    ctx.ellipse(0, 2, size * 0.36 * (1 - 0.18 * air), size * 0.075, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.scale(mirror ? -scaleX : scaleX, scaleY);
  ctx.drawImage(
    holder.image,
    frame * PET_FRAME_SIZE, 0, PET_FRAME_SIZE, PET_FRAME_SIZE,
    -drawSize / 2, -drawSize * (156/160), drawSize, drawSize
  );
  if (mood === 'smile' || mood === 'star' || mood === 'fail') {
    ctx.save();
    ctx.scale(drawSize/160,drawSize/160);
    ctx.translate(-80,-156);
    drawExpression(ctx,skinId,state,mood,o.pulse||0);
    ctx.restore();
  }
  if (mood === 'perfect' || mood === 'star') {
    drawSpark(ctx, -drawSize * 0.32, -drawSize * 0.84, drawSize * 0.055, '#FFD23F', 0.98);
    drawSpark(ctx, drawSize * 0.34, -drawSize * 0.72, drawSize * 0.045, '#7FE3FF', 0.96);
  }
  ctx.restore();

  return true;
}

export const SKIN_PALETTE = {
  jimao: {
    body: '#F6D79B', bodyDark: '#E6BB74', ear: '#E9B66C', belly: '#FFF2D6',
    collar: '#F0544F', bell: '#FFD23F', outline: '#3B2A1E', blush: '#FF9E8F',
    print: '#FFF0D2', printOutline: '#D9A55B',
    splash: ['#FFE9BD', '#FFD27A', '#FFF8EA', '#FFB85C'],
    earType: 'floppy', acc: 'none',
  },
  xiaobai: {
    body: '#FFFDF8', bodyDark: '#E6E0D6', ear: '#FFF8EE', belly: '#FFFFFF',
    collar: '#69C5F2', bell: '#FFD23F', outline: '#3C3B40', blush: '#FFB3BB',
    print: '#FFFFFF', printOutline: '#8FD3F2',
    splash: ['#FFFFFF', '#CFEFFF', '#FFE7A8', '#BDE7FF'],
    earType: 'round', acc: 'none',
  },
  caramel: {
    body: '#D99A63', bodyDark: '#BD7D47', ear: '#B87944', belly: '#F8D7B2',
    collar: '#FFCF4A', bell: '#FFFFFF', outline: '#38241A', blush: '#F28E7A',
    print: '#9A5B2C', printOutline: '#6F3C17',
    splash: ['#F3C08A', '#C98045', '#FFE0B8', '#92562A'],
    earType: 'round', acc: 'none',
  },
  devil: {
    body: '#6E4E92', bodyDark: '#523570', ear: '#5B3D7D', belly: '#9F82C4',
    collar: '#2B1F3D', bell: '#FF5D7A', outline: '#231729', blush: '#FF6F91',
    print: '#FF5D7A', printOutline: '#FFD1E0',
    splash: ['#FF5D7A', '#9B6BE0', '#FFD1E0', '#4B2E6B'],
    earType: 'devil', acc: 'horns',
  },
  lemon: {
    body: '#E6FF58', bodyDark: '#C2E233', ear: '#D4F23F', belly: '#F7FFC2',
    collar: '#22D3EE', bell: '#FFFFFF', outline: '#2E3A16', blush: '#FF9AB0',
    print: '#B6FF2E', printOutline: '#3F7F12',
    splash: ['#DFFF3C', '#8CFF5A', '#F8FFB0', '#22D3EE'],
    earType: 'floppy', acc: 'shades',
  },
  diamond: {
    body: '#D7F5FF', bodyDark: '#A9E2F5', ear: '#C5EEFC', belly: '#F4FDFF',
    collar: '#7A8CFF', bell: '#FFE15A', outline: '#283A55', blush: '#FFB6CE',
    print: '#7FE3FF', printOutline: '#3B82C4',
    splash: ['#9BE8FF', '#FFFFFF', '#C4B5FD', '#7FE3FF'],
    earType: 'round', acc: 'crown',
  },
};

export function rr(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export function fillRR(ctx, x, y, w, h, r, fill) {
  rr(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

export function strokeRR(ctx, x, y, w, h, r, stroke, lw) {
  rr(ctx, x, y, w, h, r);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lw || 3;
  ctx.stroke();
}

export function cardShadow(ctx, x, y, w, h, r, offsetY) {
  fillRR(ctx, x, y + (offsetY == null ? 7 : offsetY), w, h, r, 'rgba(58,42,30,0.16)');
}

export function text(ctx, str, x, y, size, color, opts) {
  const o = opts || {};
  ctx.save();
  ctx.font = (o.weight || 'bold') + ' ' + size + 'px ' + (o.font || CURRENT_FONT);
  ctx.textAlign = o.align || 'center';
  ctx.textBaseline = o.baseline || 'middle';
  if (o.stroke) {
    ctx.lineJoin = 'round';
    ctx.lineWidth = o.strokeWidth || 6;
    ctx.strokeStyle = o.stroke;
    ctx.strokeText(str, x, y);
  }
  ctx.fillStyle = color || '#3B2A1E';
  ctx.fillText(str, x, y);
  ctx.restore();
}

export function fitTextSize(ctx, str, maxWidth, startSize, minSize, weight, font) {
  let s = startSize;
  const family = font || CURRENT_FONT;
  while (s > minSize) {
    ctx.font = (weight || 'bold') + ' ' + s + 'px ' + family;
    if (ctx.measureText(str).width <= maxWidth) break;
    s -= 2;
  }
  return s;
}

// ---------------- 背景：暖米 / 浅灰几何 ----------------
export function paintWarmBackground(ctx, vp, t, opts) {
  const o = opts || {};
  const c1 = o.top || '#FBF4E8';
  const c2 = o.mid || '#F7EEDF';
  const c3 = o.low || '#F1E5D2';
  const c4 = o.bottom || '#EADBC4';
  const x = vp.left, y = vp.top, w = vp.right - vp.left, h = vp.bottom - vp.top;
  ctx.fillStyle = c1; ctx.fillRect(x, y, w, h * 0.28);
  ctx.fillStyle = c2; ctx.fillRect(x, y + h * 0.28, w, h * 0.24);
  ctx.fillStyle = c3; ctx.fillRect(x, y + h * 0.52, w, h * 0.24);
  ctx.fillStyle = c4; ctx.fillRect(x, y + h * 0.76, w, h * 0.24 + 2);

  // 大块柔和几何：圆、弧、斜条
  const bg1 = o.shapeA || '#EADBC6';
  const bg2 = o.shapeB || '#E3E6EA';
  const accent = o.accent || '#FF6B4A';
  const softAccent = o.softAccent || '#FFD9C9';
  ctx.save();
  // 左上大圆
  ctx.fillStyle = bg2;
  ctx.globalAlpha = 0.72;
  ctx.beginPath(); ctx.arc(96, 330 + Math.sin(t * 0.3) * 6, 196, 0, Math.PI * 2); ctx.fill();
  // 右上大圆环
  ctx.globalAlpha = 0.85;
  ctx.strokeStyle = bg1; ctx.lineWidth = 46;
  ctx.beginPath(); ctx.arc(676, 250, 152, 0, Math.PI * 2); ctx.stroke();
  // 中部斜向圆角条
  ctx.globalAlpha = 0.55;
  ctx.fillStyle = softAccent;
  ctx.save(); ctx.translate(640, 720); ctx.rotate(-0.42); fillRR(ctx, -250, -26, 500, 52, 26, softAccent); ctx.restore();
  ctx.fillStyle = bg1;
  ctx.save(); ctx.translate(56, 840); ctx.rotate(-0.42); fillRR(ctx, -200, -18, 400, 36, 18, bg1); ctx.restore();
  // 右侧半圆
  ctx.globalAlpha = 0.6;
  ctx.fillStyle = bg2;
  ctx.beginPath(); ctx.arc(746, 1010, 150, 0, Math.PI * 2); ctx.fill();
  // 左下角弧形
  ctx.globalAlpha = 0.7;
  ctx.strokeStyle = bg1; ctx.lineWidth = 34;
  ctx.beginPath(); ctx.arc(-12, 1320, 190, -Math.PI / 2, Math.PI / 2); ctx.stroke();
  // 小圆点阵
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = accent;
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      ctx.beginPath(); ctx.arc(60 + c * 26, 1054 + r * 26, 4.2, 0, Math.PI * 2); ctx.fill();
    }
  }
  // 小十字星
  ctx.globalAlpha = 0.8;
  ctx.fillStyle = softAccent;
  drawSpark(ctx, 632, 470, 16, softAccent, 0);
  drawSpark(ctx, 112, 610, 12, accent, 0.6);
  ctx.restore();
}

export function drawSpark(ctx, x, y, r, color, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha == null ? 1 : alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - r); ctx.quadraticCurveTo(x + r * 0.18, y - r * 0.18, x + r, y);
  ctx.quadraticCurveTo(x + r * 0.18, y + r * 0.18, x, y + r);
  ctx.quadraticCurveTo(x - r * 0.18, y + r * 0.18, x - r, y);
  ctx.quadraticCurveTo(x - r * 0.18, y - r * 0.18, x, y - r);
  ctx.closePath(); ctx.fill();
  ctx.restore();
}

export function drawMusicNote(ctx, x, y, s, color, alpha, rot) {
  ctx.save();
  ctx.globalAlpha = alpha == null ? 1 : alpha;
  ctx.translate(x, y);
  ctx.rotate(rot || 0);
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.ellipse(-s * 0.16, s * 0.3, s * 0.28, s * 0.2, -0.35, 0, Math.PI * 2); ctx.fill();
  ctx.fillRect(s * 0.02, -s * 0.42, s * 0.13, s * 0.78);
  ctx.beginPath();
  ctx.moveTo(s * 0.15, -s * 0.42);
  ctx.quadraticCurveTo(s * 0.62, -s * 0.26, s * 0.46, s * 0.08);
  ctx.quadraticCurveTo(s * 0.5, -s * 0.16, s * 0.15, -s * 0.2);
  ctx.closePath(); ctx.fill();
  ctx.restore();
}

// ---------------- 爪印、小花、星星 ----------------
export function drawPaw(ctx, x, y, size, color, rot, alpha, outline, outlineW) {
  ctx.save();
  ctx.globalAlpha = alpha == null ? 1 : alpha;
  ctx.translate(x, y);
  ctx.rotate(rot || 0);
  const s = size;
  const stroke = outlineW == null ? Math.max(1.5, s * 0.06) : outlineW;
  ctx.fillStyle = color;
  if (outline) { ctx.strokeStyle = outline; ctx.lineWidth = stroke; }
  const pad = () => { ctx.beginPath(); ctx.ellipse(0, s * 0.16, s * 0.31, s * 0.25, 0, 0, Math.PI * 2); };
  const toes = [[-0.38, -0.1, 0.145, 0.175, -0.45], [-0.13, -0.3, 0.15, 0.18, -0.15], [0.13, -0.3, 0.15, 0.18, 0.15], [0.38, -0.1, 0.145, 0.175, 0.45]];
  pad();
  if (outline) ctx.stroke();
  ctx.fill();
  for (const t of toes) {
    ctx.beginPath(); ctx.ellipse(s * t[0], s * t[1], s * t[2], s * t[3], t[4], 0, Math.PI * 2);
    if (outline) ctx.stroke();
    ctx.fill();
  }
  ctx.restore();
}

export function drawFlower(ctx, x, y, r, color, center, rot, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha == null ? 1 : alpha;
  ctx.translate(x, y);
  ctx.rotate(rot || 0);
  ctx.fillStyle = color;
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    ctx.beginPath();
    ctx.ellipse(Math.cos(a) * r * 0.62, Math.sin(a) * r * 0.62, r * 0.5, r * 0.36, a, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = center || '#FFD23F';
  ctx.beginPath(); ctx.arc(0, 0, r * 0.36, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}

export function drawStar(ctx, x, y, r, color, rot, alpha, stroke, lw) {
  ctx.save();
  ctx.globalAlpha = alpha == null ? 1 : alpha;
  ctx.translate(x, y);
  ctx.rotate(rot || 0);
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? r : r * 0.45;
    const a = -Math.PI / 2 + i * Math.PI / 5;
    if (i === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
    else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 3; ctx.lineJoin = 'round'; ctx.stroke(); }
  ctx.restore();
}

// ---------------- 图标 ----------------
export function drawSpeaker(ctx, cx, cy, size, muted, color) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = color || '#3B2A1E';
  ctx.strokeStyle = color || '#3B2A1E';
  ctx.lineWidth = size * 0.1;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-size * 0.42, -size * 0.14);
  ctx.lineTo(-size * 0.2, -size * 0.14);
  ctx.lineTo(size * 0.06, -size * 0.4);
  ctx.lineTo(size * 0.06, size * 0.4);
  ctx.lineTo(-size * 0.2, size * 0.14);
  ctx.lineTo(-size * 0.42, size * 0.14);
  ctx.closePath();
  ctx.fill();
  if (muted) {
    ctx.beginPath();
    ctx.moveTo(size * 0.24, -size * 0.22); ctx.lineTo(size * 0.6, size * 0.22);
    ctx.moveTo(size * 0.6, -size * 0.22); ctx.lineTo(size * 0.24, size * 0.22);
    ctx.stroke();
  } else {
    ctx.beginPath(); ctx.arc(size * 0.08, 0, size * 0.26, -0.8, 0.8); ctx.stroke();
    ctx.beginPath(); ctx.arc(size * 0.08, 0, size * 0.48, -0.75, 0.75); ctx.stroke();
  }
  ctx.restore();
}

export function drawPauseBars(ctx, cx, cy, size, color) {
  ctx.save();
  ctx.fillStyle = color || '#3B2A1E';
  fillRR(ctx, cx - size * 0.32, cy - size * 0.38, size * 0.24, size * 0.76, size * 0.09, color || '#3B2A1E');
  fillRR(ctx, cx + size * 0.08, cy - size * 0.38, size * 0.24, size * 0.76, size * 0.09, color || '#3B2A1E');
  ctx.restore();
}

export function drawPlayTriangle(ctx, cx, cy, size, color) {
  ctx.save();
  ctx.fillStyle = color || '#3B2A1E';
  ctx.beginPath();
  ctx.moveTo(cx - size * 0.26, cy - size * 0.38);
  ctx.lineTo(cx + size * 0.42, cy);
  ctx.lineTo(cx - size * 0.26, cy + size * 0.38);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function drawLock(ctx, cx, cy, size, color) {
  ctx.save();
  ctx.strokeStyle = color || '#3B2A1E';
  ctx.fillStyle = color || '#3B2A1E';
  ctx.lineWidth = size * 0.13;
  ctx.beginPath();
  ctx.arc(cx, cy - size * 0.14, size * 0.27, Math.PI, 0);
  ctx.stroke();
  fillRR(ctx, cx - size * 0.4, cy - size * 0.12, size * 0.8, size * 0.58, size * 0.14, color || '#3B2A1E');
  ctx.fillStyle = '#FFF8EC';
  ctx.beginPath(); ctx.arc(cx, cy + size * 0.13, size * 0.08, 0, Math.PI * 2); ctx.fill();
  ctx.fillRect(cx - size * 0.04, cy + size * 0.15, size * 0.08, size * 0.16);
  ctx.restore();
}

export function drawArrowUp(ctx, cx, cy, size, color) {
  ctx.save();
  ctx.strokeStyle = color || '#FFFFFF';
  ctx.fillStyle = color || '#FFFFFF';
  ctx.lineWidth = size * 0.18;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(cx, cy + size * 0.38);
  ctx.lineTo(cx, cy - size * 0.34);
  ctx.moveTo(cx - size * 0.34, cy);
  ctx.lineTo(cx, cy - size * 0.36);
  ctx.lineTo(cx + size * 0.34, cy);
  ctx.stroke();
  ctx.restore();
}

export function drawLevelIcon(ctx, levelId, cx, cy, r, accent) {
  ctx.save();
  ctx.translate(cx, cy);
  if (levelId === 'morning') {
    // 太阳从云后升起
    ctx.fillStyle = '#FFD23F';
    for (let i = 0; i < 8; i++) {
      const a = -Math.PI * 0.95 + i * Math.PI * 0.9 / 7;
      ctx.save(); ctx.rotate(a);
      fillRR(ctx, r * 0.66, -r * 0.07, r * 0.3, r * 0.14, r * 0.07, '#FFC533');
      ctx.restore();
    }
    ctx.beginPath(); ctx.arc(0, r * 0.06, r * 0.46, 0, Math.PI * 2); ctx.fillStyle = '#FFB93C'; ctx.fill();
    ctx.beginPath(); ctx.arc(0, r * 0.06, r * 0.36, 0, Math.PI * 2); ctx.fillStyle = '#FFE066'; ctx.fill();
    // 云朵
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(-r * 0.36, r * 0.46, r * 0.22, 0, Math.PI * 2);
    ctx.arc(-r * 0.08, r * 0.38, r * 0.28, 0, Math.PI * 2);
    ctx.arc(r * 0.24, r * 0.44, r * 0.23, 0, Math.PI * 2);
    ctx.fill();
    fillRR(ctx, -r * 0.52, r * 0.46, r * 0.98, r * 0.2, r * 0.1, '#FFFFFF');
    // 小闹钟指针
    ctx.strokeStyle = '#7A5220'; ctx.lineWidth = r * 0.09; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, r * 0.06); ctx.lineTo(0, -r * 0.16); ctx.moveTo(0, r * 0.06); ctx.lineTo(r * 0.16, r * 0.12); ctx.stroke();
  } else if (levelId === 'coffee') {
    // 咖啡杯 + 热气
    ctx.strokeStyle = '#FFF8EC'; ctx.lineWidth = r * 0.12; ctx.lineCap = 'round';
    for (let i = -1; i <= 1; i++) {
      ctx.beginPath();
      ctx.moveTo(i * r * 0.28, -r * 0.38);
      ctx.quadraticCurveTo(i * r * 0.28 + r * 0.16, -r * 0.58, i * r * 0.28, -r * 0.76);
      ctx.stroke();
    }
    ctx.fillStyle = '#FFF8EC';
    fillRR(ctx, -r * 0.46, -r * 0.28, r * 0.74, r * 0.66, r * 0.16, '#FFF8EC');
    ctx.strokeStyle = '#FFF8EC'; ctx.lineWidth = r * 0.12;
    ctx.beginPath(); ctx.arc(r * 0.36, r * 0.04, r * 0.24, -Math.PI * 0.5, Math.PI * 0.55); ctx.stroke();
    ctx.fillStyle = '#8B5A2B';
    fillRR(ctx, -r * 0.38, -r * 0.22, r * 0.58, r * 0.18, r * 0.09, '#8B5A2B');
    ctx.fillStyle = '#FFF8EC';
    fillRR(ctx, -r * 0.66, r * 0.38, r * 1.32, r * 0.14, r * 0.07, '#FFF8EC');
  } else {
    // 狂欢火焰
    ctx.fillStyle = '#FFF3D6';
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.78);
    ctx.bezierCurveTo(r * 0.14, -r * 0.44, r * 0.6, -r * 0.24, r * 0.46, r * 0.22);
    ctx.bezierCurveTo(r * 0.38, r * 0.6, -r * 0.38, r * 0.6, -r * 0.46, r * 0.22);
    ctx.bezierCurveTo(-r * 0.56, -r * 0.06, -r * 0.18, -r * 0.26, -r * 0.22, -r * 0.5);
    ctx.bezierCurveTo(-r * 0.08, -r * 0.36, -r * 0.04, -r * 0.6, 0, -r * 0.78);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#FFD23F';
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.28);
    ctx.bezierCurveTo(r * 0.16, -r * 0.08, r * 0.3, r * 0.06, r * 0.22, r * 0.26);
    ctx.bezierCurveTo(r * 0.1, r * 0.46, -r * 0.1, r * 0.46, -r * 0.22, r * 0.26);
    ctx.bezierCurveTo(-r * 0.3, r * 0.06, -r * 0.06, -r * 0.06, 0, -r * 0.28);
    ctx.closePath(); ctx.fill();
  }
  ctx.restore();
}

// ---------------- 小狗本体 ----------------
export function drawDog(ctx, skinId, cx, feetY, size, opts) {
  if (drawOwnerPetSprite(ctx, skinId, cx, feetY, size, opts)) return;
  const p = SKIN_PALETTE[skinId] || SKIN_PALETTE.jimao;
  const o = opts || {};
  const sx = (o.scaleX == null ? 1 : o.scaleX) * (size / 200);
  const sy = (o.scaleY == null ? 1 : o.scaleY) * (size / 200);
  const air = o.air == null ? 0 : Math.max(0, Math.min(1, o.air));
  const mood = o.mood || 'idle';
  const t = o.t || 0;
  const outline = p.outline;
  ctx.save();
  ctx.translate(cx, feetY + (o.offsetY || 0));
  ctx.scale(sx, sy);

  // 地面软阴影
  if (!o.noShadow) {
    ctx.save();
    ctx.globalAlpha = 0.16 * (1 - 0.35 * air);
    ctx.fillStyle = '#3B2A1E';
    ctx.beginPath(); ctx.ellipse(0, 2, 70 * (1 - 0.18 * air), 15, 0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // 尾巴（身后右侧）
  const wag = Math.sin(t * 9 + (o.seed || 0)) * (0.16 + 0.22 * air);
  ctx.save();
  ctx.translate(46, -58);
  ctx.rotate(wag);
  ctx.strokeStyle = outline; ctx.lineWidth = 24;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(48, -8, 36, -54); ctx.stroke();
  ctx.strokeStyle = p.body; ctx.lineWidth = 13;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(46, -8, 34, -52); ctx.stroke();
  ctx.restore();

  // 耳朵（在身体后层）
  ctx.save();
  if (p.earType === 'floppy') {
    const flap = air * 16 + Math.sin(t * 6) * 2;
    for (const side of [-1, 1]) {
      ctx.save();
      ctx.translate(side * 56, -138);
      ctx.rotate(side * (0.34 + flap * 0.012));
      ctx.fillStyle = p.ear; ctx.strokeStyle = outline; ctx.lineWidth = 7.5;
      ctx.beginPath(); ctx.ellipse(side * 6, 34, 22, 50, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.beginPath(); ctx.ellipse(side * 10, 40, 9, 28, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
  } else if (p.earType === 'devil') {
    for (const side of [-1, 1]) {
      // 尖尖的恶魔耳
      ctx.save();
      ctx.translate(side * 52, -134);
      ctx.rotate(side * (0.42 + air * 0.25));
      ctx.fillStyle = p.ear; ctx.strokeStyle = outline; ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.moveTo(-22, 20); ctx.quadraticCurveTo(-20, -34, 12, -16); ctx.quadraticCurveTo(24, -6, 24, 22); ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.restore();
    }
  } else {
    // 圆耳朵（小白 / 焦糖 / 钻石）
    for (const side of [-1, 1]) {
      ctx.save();
      ctx.translate(side * 46, -146);
      ctx.rotate(side * (0.2 - air * 0.18));
      ctx.fillStyle = p.ear; ctx.strokeStyle = outline; ctx.lineWidth = 7.5;
      ctx.beginPath(); ctx.arc(0, 0, 29, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      ctx.beginPath(); ctx.arc(-side * 6, -8, 9, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
  }
  ctx.restore();

  // 小脚丫
  ctx.fillStyle = p.body; ctx.strokeStyle = outline; ctx.lineWidth = 7;
  for (const side of [-1, 1]) {
    ctx.beginPath(); ctx.ellipse(side * 28, -8, 24, 14, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }

  // 身体（头身一体圆滚滚）
  ctx.fillStyle = p.body; ctx.strokeStyle = outline; ctx.lineWidth = 7.5;
  rr(ctx, -63, -164, 126, 158, 60);
  ctx.fill(); ctx.stroke();
  // 肚皮浅色区
  ctx.save();
  ctx.globalAlpha = 0.9;
  ctx.fillStyle = p.belly;
  ctx.beginPath(); ctx.ellipse(0, -64, 39, 42, 0, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  // 身体高光
  ctx.save();
  ctx.globalAlpha = 0.24;
  ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = 8;
  ctx.beginPath(); ctx.arc(0, -128, 46, Math.PI * 1.12, Math.PI * 1.5); ctx.stroke();
  ctx.restore();

  // 小手臂
  ctx.fillStyle = p.body; ctx.strokeStyle = outline; ctx.lineWidth = 6.5;
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.translate(side * 60, -78);
    ctx.rotate(side * (0.5 + air * 0.75));
    ctx.beginPath(); ctx.ellipse(0, 0, 15, 25, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  // 项圈 + 铃铛
  ctx.fillStyle = p.collar; ctx.strokeStyle = outline; ctx.lineWidth = 5;
  rr(ctx, -53, -86, 106, 19, 9);
  ctx.fill(); ctx.stroke();
  ctx.fillStyle = p.bell; ctx.lineWidth = 4.5;
  ctx.beginPath(); ctx.arc(0, -68, 12, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  ctx.fillStyle = 'rgba(255,255,255,0.65)';
  ctx.beginPath(); ctx.arc(-3.5, -72, 3.4, 0, Math.PI * 2); ctx.fill();

  // 脸部
  ctx.save();
  if (p.acc === 'shades') {
    // 荧光墨镜
    ctx.fillStyle = '#22303A'; ctx.strokeStyle = '#22D3EE'; ctx.lineWidth = 5;
    rr(ctx, -47, -132, 94, 34, 15); ctx.fill(); ctx.stroke();
    ctx.strokeStyle = outline; ctx.lineWidth = 6;
    ctx.beginPath(); ctx.moveTo(-32, -104); ctx.lineTo(-24, -90); ctx.moveTo(32, -104); ctx.lineTo(24, -90); ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.beginPath(); ctx.ellipse(-26, -120, 12, 5, -0.45, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(14, -120, 8, 4, -0.45, 0, Math.PI * 2); ctx.fill();
  } else if (mood === 'fail') {
    ctx.strokeStyle = outline; ctx.lineWidth = 7;
    for (const side of [-1, 1]) {
      const ex = side * 23, ey = -118;
      ctx.beginPath(); ctx.moveTo(ex - 9, ey - 9); ctx.lineTo(ex + 9, ey + 9); ctx.moveTo(ex + 9, ey - 9); ctx.lineTo(ex - 9, ey + 9); ctx.stroke();
    }
  } else if (mood === 'happy' || mood === 'perfect') {
    ctx.strokeStyle = outline; ctx.lineWidth = 7;
    for (const side of [-1, 1]) {
      const ex = side * 23, ey = -114;
      ctx.beginPath(); ctx.arc(ex, ey + 3, 10, Math.PI * 1.12, Math.PI * 1.88); ctx.stroke();
    }
    if (mood === 'perfect') {
      drawSpark(ctx, -38, -144, 8, '#FFD23F', 1);
      drawSpark(ctx, 40, -140, 6, '#FFD23F', 1);
    }
  } else {
    ctx.fillStyle = outline;
    for (const side of [-1, 1]) {
      ctx.beginPath(); ctx.ellipse(side * 23, -119, 7.5, 10.5, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath(); ctx.arc(side * 23 - 2.6, -123, 3.1, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = outline;
    }
  }
  // 腮红
  ctx.save();
  ctx.globalAlpha = 0.78;
  ctx.fillStyle = p.blush;
  ctx.beginPath(); ctx.ellipse(-43, -99, 12, 7.5, 0, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.ellipse(43, -99, 12, 7.5, 0, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  // 鼻子
  ctx.fillStyle = outline;
  ctx.beginPath(); ctx.ellipse(0, -104, 8.5, 6.5, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.beginPath(); ctx.ellipse(-2.5, -106.5, 2.6, 1.8, 0, 0, Math.PI * 2); ctx.fill();
  // 嘴
  if (mood === 'happy' || mood === 'perfect') {
    ctx.fillStyle = '#5B2A2A'; ctx.strokeStyle = outline; ctx.lineWidth = 4.5;
    ctx.beginPath(); ctx.ellipse(0, -90, 11, 9, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#FF8A9A';
    ctx.beginPath(); ctx.ellipse(0, -86, 6.5, 4.5, 0, 0, Math.PI * 2); ctx.fill();
  } else if (mood === 'fail') {
    ctx.strokeStyle = outline; ctx.lineWidth = 5.5;
    ctx.beginPath(); ctx.arc(0, -86, 8, Math.PI * 1.1, Math.PI * 1.9); ctx.stroke();
    ctx.fillStyle = '#FF8A9A';
    ctx.beginPath(); ctx.ellipse(1, -80, 6, 7, 0.2, 0, Math.PI * 2); ctx.fill();
  } else {
    ctx.strokeStyle = outline; ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(-1, -97); ctx.quadraticCurveTo(-2, -87, -11, -88);
    ctx.moveTo(1, -97); ctx.quadraticCurveTo(2, -87, 11, -88);
    ctx.stroke();
  }
  ctx.restore();

  // 配饰
  if (p.acc === 'horns') {
    ctx.fillStyle = '#FF4F68'; ctx.strokeStyle = outline; ctx.lineWidth = 6;
    for (const side of [-1, 1]) {
      ctx.save();
      ctx.translate(side * 30, -160);
      ctx.rotate(side * 0.28);
      ctx.beginPath();
      ctx.moveTo(-12, 8); ctx.quadraticCurveTo(-12, -24, 4, -36); ctx.quadraticCurveTo(14, -14, 12, 8);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.restore();
    }
    // 小恶魔翅膀
    ctx.save();
    ctx.globalAlpha = 0.95;
    ctx.fillStyle = '#3A2452'; ctx.strokeStyle = p.print; ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(-56, -66); ctx.quadraticCurveTo(-98, -98, -92, -52); ctx.quadraticCurveTo(-80, -48, -72, -34);
    ctx.quadraticCurveTo(-64, -40, -55, -42); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(56, -66); ctx.quadraticCurveTo(98, -98, 92, -52); ctx.quadraticCurveTo(80, -48, 72, -34);
    ctx.quadraticCurveTo(64, -40, 55, -42); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore();
  } else if (p.acc === 'crown') {
    ctx.save();
    ctx.translate(0, -160);
    ctx.fillStyle = '#FFD84D'; ctx.strokeStyle = outline; ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(-34, 2); ctx.lineTo(-40, -34); ctx.lineTo(-16, -16); ctx.lineTo(0, -42);
    ctx.lineTo(16, -16); ctx.lineTo(40, -34); ctx.lineTo(34, 2); ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#7FE3FF'; ctx.strokeStyle = outline; ctx.lineWidth = 3.5;
    for (const x of [-20, 0, 20]) {
      ctx.beginPath(); ctx.arc(x, -9, 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
    ctx.restore();
    const tw = (Math.sin(t * 5) + 1) / 2;
    drawSpark(ctx, -54, -122, 9 + tw * 4, '#FFFFFF', 0.95);
    drawSpark(ctx, 58, -96, 7 + (1 - tw) * 3, '#B8F2FF', 0.95);
  } else if (p.acc === 'shades') {
    // 荧光头带小闪电
    ctx.save();
    ctx.strokeStyle = '#22D3EE'; ctx.lineWidth = 6; ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(-36, -152); ctx.lineTo(-16, -170); ctx.lineTo(0, -160); ctx.lineTo(16, -176); ctx.lineTo(38, -156); ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

// 画一个圆形头像底板 + 小狗（Feed / 衣柜 / 关卡卡用）
export function drawDogBadge(ctx, skinId, cx, cy, r, t, locked, mood) {
  ctx.save();
  ctx.globalAlpha = locked ? 0.52 : 1;
  ctx.fillStyle = '#FFF8EC';
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#3B2A1E';
  ctx.lineWidth = Math.max(3, r * 0.055);
  ctx.stroke();
  const s = r * 1.56;
  drawDog(ctx, skinId, cx - r * 0.02, cy + r * 0.62, s, { t: t || 0, noShadow: true, mood: mood || 'idle', air: 0 });
  ctx.restore();
}
