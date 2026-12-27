// HUD 绘制基础件：圆角矩形、文字、矢量图标与圆形按钮
export function hex(c) {
  return '#' + (c >>> 0).toString(16).padStart(6, '0');
}

export function rr(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export function fillRR(ctx, x, y, w, h, r, fill, stroke, lw) {
  rr(ctx, x, y, w, h, r);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 2; ctx.stroke(); }
}

export function circle(ctx, x, y, r, fill, stroke, lw) {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0, r), 0, Math.PI * 2);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 2; ctx.stroke(); }
}

export function label(ctx, str, x, y, o) {
  const opt = o || {};
  ctx.font = (opt.weight || '700') + ' ' + (opt.size || 14) + 'px ' + (opt.font || 'sans-serif');
  ctx.textAlign = opt.align || 'center';
  ctx.textBaseline = opt.baseline || 'middle';
  if (opt.stroke) {
    ctx.lineJoin = 'round';
    ctx.lineWidth = opt.strokeW || 4;
    ctx.strokeStyle = opt.stroke;
    ctx.strokeText(str, x, y);
  }
  ctx.fillStyle = opt.color || '#ffffff';
  ctx.fillText(str, x, y);
}

export function star(ctx, x, y, r, fill, stroke, lw) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? r : r * 0.46;
    const a = -Math.PI / 2 + i * Math.PI / 5;
    const px = x + Math.cos(a) * rad;
    const py = y + Math.sin(a) * rad;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 2; ctx.stroke(); }
}

// ---------------- 图标（以 (x,y) 为中心、半径 r 为基准）
export function iconEye(ctx, x, y, r, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, r * 0.14);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x - r * 0.62, y);
  ctx.quadraticCurveTo(x, y - r * 0.62, x + r * 0.62, y);
  ctx.quadraticCurveTo(x, y + r * 0.62, x - r * 0.62, y);
  ctx.stroke();
  circle(ctx, x, y, r * 0.22, color);
}

export function iconPause(ctx, x, y, r, color) {
  fillRR(ctx, x - r * 0.42, y - r * 0.5, r * 0.3, r * 1.0, r * 0.1, color);
  fillRR(ctx, x + r * 0.12, y - r * 0.5, r * 0.3, r * 1.0, r * 0.1, color);
}

export function iconSpeaker(ctx, x, y, r, color, muted) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x - r * 0.62, y - r * 0.2);
  ctx.lineTo(x - r * 0.34, y - r * 0.2);
  ctx.lineTo(x + r * 0.02, y - r * 0.52);
  ctx.lineTo(x + r * 0.02, y + r * 0.52);
  ctx.lineTo(x - r * 0.34, y + r * 0.2);
  ctx.lineTo(x - r * 0.62, y + r * 0.2);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, r * 0.14);
  ctx.lineCap = 'round';
  if (muted) {
    ctx.beginPath();
    ctx.moveTo(x + r * 0.24, y - r * 0.26);
    ctx.lineTo(x + r * 0.66, y + r * 0.26);
    ctx.moveTo(x + r * 0.66, y - r * 0.26);
    ctx.lineTo(x + r * 0.24, y + r * 0.26);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(x + r * 0.06, y, r * 0.34, -0.9, 0.9);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x + r * 0.06, y, r * 0.62, -0.82, 0.82);
    ctx.stroke();
  }
}

export function iconArrowUp(ctx, x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - r * 0.58);
  ctx.lineTo(x + r * 0.54, y + r * 0.04);
  ctx.lineTo(x + r * 0.23, y + r * 0.04);
  ctx.lineTo(x + r * 0.23, y + r * 0.5);
  ctx.lineTo(x - r * 0.23, y + r * 0.5);
  ctx.lineTo(x - r * 0.23, y + r * 0.04);
  ctx.lineTo(x - r * 0.54, y + r * 0.04);
  ctx.closePath();
  ctx.fill();
}

export function iconReload(ctx, x, y, r, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2.4, r * 0.2);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(x, y, r * 0.5, -Math.PI * 0.32, Math.PI * 1.18);
  ctx.stroke();
  const a = -Math.PI * 0.32;
  const ax = x + Math.cos(a) * r * 0.5;
  const ay = y + Math.sin(a) * r * 0.5;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(ax - r * 0.3, ay - r * 0.05);
  ctx.lineTo(ax + r * 0.26, ay - r * 0.34);
  ctx.lineTo(ax + r * 0.1, ay + r * 0.3);
  ctx.closePath();
  ctx.fill();
}

export function iconDroplet(ctx, x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - r * 0.74);
  ctx.bezierCurveTo(x + r * 0.62, y - r * 0.02, x + r * 0.56, y + r * 0.62, x, y + r * 0.62);
  ctx.bezierCurveTo(x - r * 0.56, y + r * 0.62, x - r * 0.62, y - r * 0.02, x, y - r * 0.74);
  ctx.closePath();
  ctx.fill();
}

export function iconLock(ctx, x, y, r, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, r * 0.24);
  ctx.beginPath();
  ctx.arc(x, y - r * 0.16, r * 0.36, Math.PI, 0);
  ctx.stroke();
  fillRR(ctx, x - r * 0.56, y - r * 0.12, r * 1.12, r * 0.86, r * 0.16, color);
  circle(ctx, x, y + r * 0.28, r * 0.11, 'rgba(60,70,90,0.75)');
}

export function iconCheck(ctx, x, y, r, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2.6, r * 0.3);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(x - r * 0.52, y + r * 0.02);
  ctx.lineTo(x - r * 0.1, y + r * 0.42);
  ctx.lineTo(x + r * 0.54, y - r * 0.4);
  ctx.stroke();
}

export function iconHeart(ctx, x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y + r * 0.62);
  ctx.bezierCurveTo(x - r * 1.15, y - r * 0.15, x - r * 0.5, y - r * 0.95, x, y - r * 0.28);
  ctx.bezierCurveTo(x + r * 0.5, y - r * 0.95, x + r * 1.15, y - r * 0.15, x, y + r * 0.62);
  ctx.closePath();
  ctx.fill();
}

export function iconPaw(ctx, x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(x, y + r * 0.28, r * 0.52, r * 0.42, 0, 0, Math.PI * 2);
  ctx.fill();
  for (const [dx, dy, s] of [[-0.56, -0.12, 0.24], [-0.2, -0.52, 0.25], [0.2, -0.52, 0.25], [0.56, -0.12, 0.24]]) {
    ctx.beginPath();
    ctx.ellipse(x + dx * r, y + dy * r, r * s, r * s * 1.15, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function iconCrosshair(ctx, x, y, r, color, thick) {
  ctx.strokeStyle = color;
  ctx.lineWidth = thick || 2.4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(x, y, r * 0.62, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x, y - r); ctx.lineTo(x, y - r * 0.36);
  ctx.moveTo(x, y + r * 0.36); ctx.lineTo(x, y + r);
  ctx.moveTo(x - r, y); ctx.lineTo(x - r * 0.36, y);
  ctx.moveTo(x + r * 0.36, y); ctx.lineTo(x + r, y);
  ctx.stroke();
  circle(ctx, x, y, r * 0.11, color);
}

// 圆形按钮底：阴影 + 外白环 + 内高光环；返回实际绘制半径
export function roundBtnBase(ctx, b, fill, fillDown, pressed, ring) {
  const r = b.r * (pressed ? 0.93 : 1);
  circle(ctx, b.x + 1.5, b.y + 3.5, r + 2, 'rgba(10,22,48,0.30)');
  circle(ctx, b.x, b.y, r, pressed ? (fillDown || fill) : fill, ring || '#ffffff', 3);
  ctx.beginPath();
  ctx.arc(b.x, b.y, r - 6, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255,255,255,0.26)';
  ctx.lineWidth = 2;
  ctx.stroke();
  return r;
}
