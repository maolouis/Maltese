// 详情页对战 HUD 与暂停 / 结算覆盖层
import {
  circle, fillRR, iconArrowUp, iconCrosshair, iconDroplet, iconEye, iconHeart, iconPause, iconReload,
  iconSpeaker, label, roundBtnBase, star,
} from './hud-kit.js';

let F = 'sans-serif';

function fmtTime(t) {
  const s = Math.max(0, Math.ceil(t));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m + ':' + (r < 10 ? '0' : '') + r;
}

function drawPips(ctx, x, y, alive, color, dir) {
  for (let i = 0; i < 3; i++) {
    const px = x + dir * i * 15;
    if (i < alive) {
      circle(ctx, px, y, 5.6, color, '#ffffff', 1.6);
    } else {
      circle(ctx, px, y, 5.2, 'rgba(255,255,255,0.14)', 'rgba(255,255,255,0.35)', 1.4);
    }
  }
}

export function drawBattleHud(ctx, L, g) {
  F = L.font;
  const st = L.strip;
  const cx = L.cx;
  const w = L.w;
  const h = L.h;
  const p = g.player;
  const info = g.roundInfo;
  const playing = g.state === 'playing' || g.state === 'paused';
  const paused = g.state === 'paused';

  // 受击红晕
  if (g.hurtFlash > 0.01 && !paused) {
    ctx.fillStyle = 'rgba(255,54,54,' + (0.16 * Math.min(1, g.hurtFlash)).toFixed(3) + ')';
    ctx.fillRect(0, 0, w, h);
  }

  // ---------- 顶部计分条
  ctx.shadowColor = 'rgba(6,14,34,0.4)';
  ctx.shadowBlur = 8;
  ctx.shadowOffsetY = 3;
  fillRR(ctx, st.x, st.y, st.w, st.h, 15, 'rgba(18,30,62,0.78)', 'rgba(255,255,255,0.4)', 2);
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  const r1 = st.y + 20;
  const r2 = st.y + 47;
  // 左侧 CT
  label(ctx, '警 CT', st.x + 11, r1, { size: 12.5, weight: '900', color: '#93c5fd', align: 'left', font: F });
  drawPips(ctx, st.x + 62, r1, g.aliveCount.CT, '#3b82f6', 1);
  if (g.player && g.player.team === 'CT') star(ctx, st.x + 13, r1 + 16, 4.5, '#ffd23f');
  // 右侧 T
  label(ctx, '匪 T', st.x + st.w - 11, r1, { size: 12.5, weight: '900', color: '#fca5a5', align: 'right', font: F });
  drawPips(ctx, st.x + st.w - 62, r1, g.aliveCount.T, '#ef4444', -1);
  if (g.player && g.player.team === 'T') star(ctx, st.x + st.w - 13, r1 + 16, 4.5, '#ffd23f');
  // 中央倒计时
  const low = info.timeLeft <= 10 && playing;
  label(ctx, fmtTime(info.timeLeft), cx, r1 - 1, { size: 22, weight: '900', color: low ? '#ff6b6b' : '#ffffff', stroke: 'rgba(10,20,44,0.8)', strokeW: 4, font: F });

  // 第二行：HP / 回合与得分 / 弹药
  const hp = Math.max(0, Math.round(p ? p.hp : 0));
  const hpFrac = Math.max(0, Math.min(1, hp / 100));
  iconHeart(ctx, st.x + 17, r2, 6.2, '#ff5d73');
  label(ctx, String(hp), st.x + 27, r2 + 0.5, { size: 12, weight: '900', color: hp > 40 ? '#ffffff' : '#ff8a8a', align: 'left', font: F });
  const barX = st.x + 55;
  const barW = 42;
  fillRR(ctx, barX, r2 - 4, barW, 8, 4, 'rgba(255,255,255,0.18)');
  if (hpFrac > 0) {
    const hpCol = hpFrac > 0.55 ? '#34d399' : hpFrac > 0.28 ? '#fbbf24' : '#f87171';
    fillRR(ctx, barX, r2 - 4, Math.max(6, barW * hpFrac), 8, 4, hpCol);
  }
  label(ctx, g.objective, cx, r2 + 0.5, { size: 14, weight: '800', color: '#ffe27a', font: F });
  const ammo = p ? p.mag : 0;
  const lowAmmo = ammo <= 5;
  iconDroplet(ctx, st.x + st.w - 74, r2, 5.6, lowAmmo ? '#ff8a8a' : '#7dd3fc');
  label(ctx, ammo + '/30', st.x + st.w - 11, r2 + 0.5, { size: 12, weight: '900', color: lowAmmo ? '#ff8a8a' : '#ffffff', align: 'right', font: F });

  // ---------- 顶部辅助键：视角 / 暂停 / 静音
  const aux = L.aux;
  const pb = g.pressedBtns;
  {
    const b = aux.view;
    const r = roundBtnBase(ctx, b, '#3b82f6', '#1d4ed8', pb.has('view'), '#ffffff');
    iconEye(ctx, b.x, b.y - r * 0.17, r * 0.46, '#ffffff');
    label(ctx, g.viewMode, b.x, b.y + r * 0.38, { size: Math.max(13, r * 0.36), weight: '900', color: '#ffffff', font: F });
  }
  {
    const b = aux.pause;
    const r = roundBtnBase(ctx, b, '#f59e0b', '#b45309', pb.has('pause'), '#ffffff');
    iconPause(ctx, b.x, b.y, r * 0.42, '#ffffff');
  }
  {
    const b = aux.mute;
    const r = roundBtnBase(ctx, b, g.muted ? '#64748b' : '#0ea5e9', g.muted ? '#475569' : '#0369a1', pb.has('mute'), '#ffffff');
    iconSpeaker(ctx, b.x - r * 0.06, b.y - r * 0.14, r * 0.5, '#ffffff', g.muted);
    label(ctx, g.muted ? '已静音' : '静音', b.x, b.y + r * 0.44, { size: Math.max(9.5, r * 0.235), weight: '800', color: '#ffffff', font: F });
  }

  // ---------- 虚拟摇杆
  const joy = L.joy;
  circle(ctx, joy.x, joy.y + 3, joy.r + 2, 'rgba(10,22,48,0.22)');
  circle(ctx, joy.x, joy.y, joy.r, 'rgba(255,255,255,0.20)', 'rgba(255,255,255,0.82)', 2.6);
  ctx.beginPath();
  ctx.arc(joy.x, joy.y, joy.r * 0.64, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255,255,255,0.42)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  // 方向小箭头
  for (let i = 0; i < 4; i++) {
    const a = i * Math.PI / 2;
    const ax = joy.x + Math.cos(a) * joy.r * 0.82;
    const ay = joy.y + Math.sin(a) * joy.r * 0.82;
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(a + Math.PI / 2);
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.beginPath();
    ctx.moveTo(0, -5);
    ctx.lineTo(5, 3);
    ctx.lineTo(-5, 3);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  const jv = g.joyVec;
  const kmax = joy.r * 0.52;
  const kx = joy.x + jv.x * kmax;
  const ky = joy.y + jv.y * kmax;
  const active = jv.active;
  circle(ctx, kx, ky + 2, joy.r * 0.44 + 1.5, 'rgba(10,22,48,0.28)');
  circle(ctx, kx, ky, joy.r * 0.44, active ? '#ffffff' : 'rgba(255,255,255,0.86)', active ? '#3b82f6' : 'rgba(59,130,246,0.75)', 3);
  circle(ctx, kx, ky, joy.r * 0.2, active ? 'rgba(59,130,246,0.28)' : 'rgba(59,130,246,0.16)');
  label(ctx, '移动', joy.x, joy.y - joy.r - 11, { size: 10.5, weight: '800', color: '#ffffff', stroke: 'rgba(16,28,60,0.75)', strokeW: 3.5, font: F });

  // ---------- 开火（按住连射）
  {
    const b = L.fire;
    const pressed = pb.has('fire');
    const r = b.r * (pressed ? 0.93 : 1);
    circle(ctx, b.x + 2, b.y + 4.5, r + 4, 'rgba(10,22,48,0.34)');
    if (pressed || g.firePulse > 0.02) {
      circle(ctx, b.x, b.y, r + 6 + g.firePulse * 5, null, 'rgba(255,255,255,' + (0.35 + 0.45 * Math.min(1, g.firePulse)).toFixed(2) + ')', 3.5);
    }
    const grad = ctx.createRadialGradient(b.x - r * 0.28, b.y - r * 0.34, r * 0.1, b.x, b.y, r);
    if (pressed) {
      grad.addColorStop(0, '#ff8f8f');
      grad.addColorStop(1, '#d6222f');
    } else {
      grad.addColorStop(0, '#ffb3a8');
      grad.addColorStop(0.55, '#ff5a5f');
      grad.addColorStop(1, '#ef3b46');
    }
    circle(ctx, b.x, b.y, r, grad, '#ffffff', 4);
    ctx.beginPath();
    ctx.arc(b.x, b.y, r - 7, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.3)';
    ctx.lineWidth = 2;
    ctx.stroke();
    iconDroplet(ctx, b.x, b.y - r * 0.14, r * 0.46, '#ffffff');
    circle(ctx, b.x - r * 0.3, b.y - r * 0.34, r * 0.08, 'rgba(255,255,255,0.75)');
    circle(ctx, b.x + r * 0.34, b.y - r * 0.26, r * 0.06, 'rgba(255,255,255,0.7)');
    label(ctx, '开火', b.x, b.y + r * 0.5, { size: Math.max(11.5, r * 0.25), weight: '900', color: '#ffffff', font: F });
  }

  // ---------- 跳跃
  {
    const b = L.jump;
    const r = roundBtnBase(ctx, b, '#22c55e', '#15803d', pb.has('jump'), '#ffffff');
    iconArrowUp(ctx, b.x, b.y - r * 0.16, r * 0.56, '#ffffff');
    label(ctx, '跳跃', b.x, b.y + r * 0.48, { size: Math.max(10.5, r * 0.255), weight: '800', color: '#ffffff', font: F });
  }
  // ---------- 换弹
  {
    const b = L.reload;
    const reloading = p && p.reloadT > 0 && p.alive;
    const r = roundBtnBase(ctx, b, reloading ? '#64748b' : '#f59e0b', '#92400e', pb.has('reload'), '#ffffff');
    iconReload(ctx, b.x, b.y - r * 0.14, r * 0.66, '#ffffff');
    label(ctx, reloading ? '换弹中' : '换弹', b.x, b.y + r * 0.48, { size: Math.max(10.5, r * 0.255), weight: '800', color: '#ffffff', font: F });
    if (reloading) {
      const frac = 1 - p.reloadT / 1.55;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r + 4, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, Math.min(1, frac)));
      ctx.strokeStyle = '#ffe27a';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }

  // ---------- 准星（仅战斗中，暂停时隐藏）
  if (g.state === 'playing' && !g.spectating) {
    if(g.aimAssistActive) circle(ctx,w/2,h/2,4,'#ffca22','#452e14',1.5);
    const cr = g.viewMode === '1P' ? 13 : 15;
    const col = g.aimAssistActive ? '#ffd23f' : '#ffffff';
    iconCrosshair(ctx, w / 2, h / 2, cr + 2.5, 'rgba(10,20,42,0.55)', 5);
    iconCrosshair(ctx, w / 2, h / 2, cr, col, 2.4);
  }

  // ---------- 得分飘字（淘汰 / 爆头）
  if (g.popups && g.popups.length && !paused) {
    for (let i = 0; i < g.popups.length; i++) {
      const pp = g.popups[i];
      if (pp.sx < 0 || pp.visible === false) continue;
      ctx.globalAlpha = Math.max(0, Math.min(1, pp.t * 2.2));
      label(ctx, pp.text, pp.sx, pp.sy, { size: 16, weight: '900', color: pp.color || '#ffffff', stroke: 'rgba(16,28,60,0.92)', strokeW: 5.5, font: F });
      ctx.globalAlpha = 1;
    }
  }

  // ---------- 观战提示
  if (g.spectating && g.state === 'playing') {
    const ty = st.y + st.h + 26;
    fillRR(ctx, cx - 108, ty - 14, 216, 28, 14, 'rgba(18,30,62,0.82)', '#ffd23f', 1.8);
    star(ctx, cx - 86, ty, 7, '#ffd23f');
    label(ctx, g.mode===1?'观战中 · 队友继续战斗':'观战中 · 即将重生', cx + 6, ty + 0.5, { size: 12, weight: '800', color: '#ffffff', font: F });
  }

  // ---------- 开场倒计时
  if (g.state === 'intro') {
    const rem = info.introT;
    const yy = h * 0.4;
    if (rem > 0.22) {
      const n = Math.max(1, Math.min(3, Math.ceil(rem / 0.53)));
      const local = rem - (n - 1) * 0.53;
      const pulse = 1 + Math.max(0, local - 0.33) * 0.6;
      ctx.save();
      ctx.translate(w / 2, yy);
      ctx.scale(pulse, pulse);
      label(ctx, String(n), 0, 0, { size: 96, weight: '900', color: '#ffd23f', stroke: '#1e3a8a', strokeW: 14, font: F });
      label(ctx, String(n), 0, 0, { size: 96, weight: '900', color: '#ffd23f', font: F });
      ctx.restore();
      label(ctx, g.player && g.player.team === 'T' ? '小白冲锋队 · 准备开战！' : '小鸡毛警队 · 准备开战！', w / 2, yy + 72, { size: 15, weight: '900', color: '#ffffff', stroke: 'rgba(20,36,80,0.9)', strokeW: 5, font: F });
    } else {
      const sc = 1 + (0.22 - rem) * 1.2;
      ctx.save();
      ctx.translate(w / 2, yy);
      ctx.scale(sc, sc);
      label(ctx, '开战！', 0, 0, { size: 66, weight: '900', color: '#ffd23f', stroke: '#b91c1c', strokeW: 12, font: F });
      label(ctx, '开战！', 0, 0, { size: 66, weight: '900', color: '#ffe766', font: F });
      ctx.restore();
    }
  }
}

// 暂停 / 结算覆盖层
export function drawOverlayHud(ctx, L, g) {
  F = L.font;
  const w = L.w;
  const h = L.h;
  const panel = g.overlayPanel;
  if (!panel) return;
  ctx.fillStyle = 'rgba(8,16,38,0.6)';
  ctx.fillRect(0, 0, w, h);

  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 6;
  fillRR(ctx, panel.x, panel.y, panel.w, panel.h, 22, 'rgba(24,40,84,0.96)', 'rgba(255,255,255,0.42)', 2.5);
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  fillRR(ctx, panel.x + 14, panel.y + 8, panel.w - 28, 26, 13, 'rgba(255,255,255,0.09)');

  const cx = panel.x + panel.w / 2;
  let y = panel.y + 34;
  if (g.state === 'paused') {
    label(ctx, '暂停中', cx, y + 4, { size: 28, weight: '900', color: '#ffd23f', font: F });
    label(ctx, '小狗们原地休息 · 倒计时已停止', cx, y + 36, { size: 12.5, weight: '700', color: 'rgba(255,255,255,0.88)', font: F });
    label(ctx, '点击下方「继续对战」马上回来', cx, y + 56, { size: 11, weight: '600', color: 'rgba(190,210,255,0.9)', font: F });
  } else if (g.state === 'roundOver') {
    const res = g.roundInfo.result || { win: false, reason: 'lose', bonus: { round: 0, time: 0, streak: 0 }, unlocked: [] };
    let title = '挑战结束';
    let titleColor = '#e2e8f0';
    if (res.win) { title = '回合胜利！'; titleColor = '#ffd23f'; }
    else if (res.reason === 'timeout') { title = '时间到 · 平局'; titleColor = '#fde68a'; }
    label(ctx, title, cx, y + 2, { size: 28, weight: '900', color: titleColor, stroke: 'rgba(10,18,44,0.9)', strokeW: 5, font: F });
    // 星星：胜利 3 颗，其余 1 颗灰星
    const starY = y + 32;
    for (let i = 0; i < 3; i++) {
      const sx = cx + (i - 1) * 30;
      if (res.win) star(ctx, sx, starY, 11, '#ffd23f', '#c2740b', 1.8);
      else star(ctx, sx, starY, 9, i === 0 ? 'rgba(203,213,225,0.9)' : 'rgba(148,163,184,0.3)', null, 0);
    }
    // 本局得分
    const runScore = g.run.score;
    label(ctx, '本局得分', cx - 48, y + 62, { size: 12, weight: '700', color: 'rgba(190,210,255,0.92)', align: 'right', font: F });
    label(ctx, String(runScore), cx + 4, y + 61, { size: 28, weight: '900', color: '#ffffff', font: F });
    if (res.newBest) {
      fillRR(ctx, cx + 46, y + 50, 50, 20, 10, '#ffd23f', '#ffffff', 1.6);
      label(ctx, '新纪录', cx + 71, y + 60.5, { size: 10, weight: '900', color: '#7c2d12', font: F });
    }
    let rowY = y + 90;
    label(ctx, '本局淘汰 ' + g.run.kills + ' 只 · 最高连胜 ' + g.run.streak + ' 回合 · 共战 ' + g.run.round + ' 回合', cx, rowY, { size: 11.5, weight: '700', color: 'rgba(255,255,255,0.92)', font: F });
    rowY += 19;
    if (res.win) {
      const b = res.bonus;
      label(ctx, '回合 +' + b.round + ' · 剩余时间 +' + b.time + ' · 连胜奖励 +' + b.streak, cx, rowY, { size: 11, weight: '800', color: '#ffe27a', font: F });
    } else if (res.reason === 'timeout') {
      label(ctx, '双方得分相同', cx, rowY, { size: 11, weight: '700', color: 'rgba(190,210,255,0.9)', font: F });
    } else {
      label(ctx, ({boom:'玩具炸弹引爆',guard:'未能及时安放',defuse:'玩具炸弹已拆除',wipe:'全队出局',capture:'对方送回两根金骨',points:'对方得分领先',target:'对方率先达标'})[res.reason]||'再来一局', cx, rowY, { size: 11, weight: '700', color: 'rgba(190,210,255,0.9)', font: F });
    }
    label(ctx,'点赞支持小鸡毛呀',cx,rowY+20,{size:12,weight:'700',color:'#ffcedc',font:F});
    rowY += 41;
    if (res.unlocked && res.unlocked.length) {
      for (let i = 0; i < res.unlocked.length && i < 2; i++) {
        star(ctx, cx - 74, rowY, 8, '#ffd23f', '#c2740b', 1.6);
        label(ctx, '解锁新皮肤：' + res.unlocked[i].name + '！', cx + 8, rowY + 0.5, { size: 13, weight: '900', color: '#ffe27a', font: F });
        rowY += 20;
      }
    } else {
      const nx = g.nextUnlockText || '';
      if (nx) label(ctx, nx, cx, rowY, { size: 10.5, weight: '700', color: 'rgba(190,210,255,0.92)', font: F });
    }
  }

  // 按钮
  const btns = g.overlayBtns || [];
  for (let i = 0; i < btns.length; i++) {
    const b = btns[i];
    const pressed = g.pressedBtns.has('ov:' + b.key);
    const dy = pressed ? 2 : 0;
    const w2 = b.w - 10;
    const x = b.cx - w2 / 2;
    const y2 = b.y + 4 + dy;
    const h2 = b.h - 8;
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 3;
    if (b.primary) {
      const g2 = ctx.createLinearGradient(0, y2, 0, y2 + h2);
      g2.addColorStop(0, pressed ? '#ff922b' : '#ffb347');
      g2.addColorStop(1, pressed ? '#e8590c' : '#ff6b35');
      fillRR(ctx, x, y2, w2, h2, h2 / 2, g2, '#ffffff', 3);
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      fillRR(ctx, x + 14, y2 + 6, w2 - 28, h2 * 0.32, h2 * 0.16, 'rgba(255,255,255,0.28)');
      label(ctx, b.label, b.cx, y2 + h2 / 2, { size: 21, weight: '900', color: '#ffffff', stroke: 'rgba(140,52,0,0.55)', strokeW: 4, font: F });
    } else {
      fillRR(ctx, x, y2, w2, h2, h2 / 2, 'rgba(255,255,255,0.14)', 'rgba(255,255,255,0.75)', 2.5);
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      label(ctx, b.label, b.cx, y2 + h2 / 2, { size: 19, weight: '800', color: '#ffffff', font: F });
    }
  }
}
