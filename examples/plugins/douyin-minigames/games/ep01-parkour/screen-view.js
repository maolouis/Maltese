// 共享绘制辅助：把掌机 480x300 逻辑画面按比例放进安全区 box。
export function computeScreenRect(box) {
  const pad = 14;
  const availW = Math.max(180, (box.right - box.left) - pad * 2);
  const availH = Math.max(140, (box.bottom - box.top) - 250);
  const w = Math.min(availW, availH * 1.6);
  const h = w / 1.6;
  const x = (box.left + box.right - w) / 2;
  const y = box.top + 78 + Math.max(0, (availH - h) / 2);
  return { x, y, w, h };
}

export function screenCoords(p, rect) {
  return {
    sx: (p.x - rect.x) * 480 / rect.w,
    sy: (p.y - rect.y) * 300 / rect.h,
  };
}

export function drawRoundButton(ctx, r, label, sub, fill, active) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, 20);
  ctx.fillStyle = active ? '#ffc94d' : fill;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#33261e';
  ctx.stroke();
  ctx.fillStyle = '#33261e';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 30px GameFont, sans-serif';
  ctx.fillText(label, r.cx, r.cy - (sub ? 10 : 0));
  if (sub) {
    ctx.font = '18px GameFont, sans-serif';
    ctx.fillText(sub, r.cx, r.cy + 22);
  }
  ctx.restore();
}
