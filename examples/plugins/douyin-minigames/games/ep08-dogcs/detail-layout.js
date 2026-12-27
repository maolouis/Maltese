// 详情场景 HUD 布局：全部命中区 ≥88×88 且落在 app.box（安全区避开 avoidAreas 的对称矩形）内


export function computeDetailLayout(engine) {
  const box = engine.box;
  const bx = box.left;
  const by = box.top;
  const br = box.right;
  const bb = box.bottom;
  const bw = br - bx;
  const bh = bb - by;
  const cx = (bx + br) / 2;
  const cy = (by + bb) / 2;
  const R = 44, hitR = 44;
  const strip = {x:cx-182,y:by,w:364,h:66};
  const key = (key,x,y,r=37)=>({key,x,y,r,hitR:Math.max(r,44)});
  const aux = {
    pause:key('pause',bx+46,by+46,30),
    mute:key('mute',bx+142,by+46,32),
    view:key('view',br-102,by+60,41)
  };
  const joy = {x:bx+106,y:bb-102,r:78};
  const joyZone = {left:bx,right:cx,top:by+bh*.4,bottom:bb};
  const fire = key('fire',br-88,bb-109,65);
  const jump = key('jump',br-54,bb-233,44);
  const reload = key('reload',br-211,bb-53,42);

  // ---------- 大厅 HUD
  const titleH = 84;
  const startW = Math.min(bw, 292);
  const startHit = { x: cx - startW / 2, y: bb - 88, w: startW, h: 88 };
  const startVis = { x: cx - (startW - 14) / 2, y: bb - 75, w: startW - 14, h: 58 };
  const gap = 6;
  const cardW = (bw - 2 * gap) / 3;
  const cardH = 88;
  const gridTop = startHit.y - 8 - (cardH * 2 + gap);
  const cards = [];
  for (let i = 0; i < 6; i++) {
    const col = i % 3;
    const row = Math.floor(i / 3);
    cards.push({ x: bx + col * (cardW + gap), y: gridTop + row * (cardH + gap), w: cardW, h: cardH });
  }
  const facW = (bw - 8) / 2;
  const facHitTop = gridTop - 8 - 88;
  const facCy = facHitTop + 44;
  const faction = [
    { hit: { x: bx, y: facHitTop, w: facW, h: 88 }, vis: { x: bx, y: facCy - 21, w: facW, h: 42 }, cx: bx + facW / 2, cy: facCy },
    { hit: { x: bx + facW + 8, y: facHitTop, w: facW, h: 88 }, vis: { x: bx + facW + 8, y: facCy - 21, w: facW, h: 42 }, cx: bx + facW + 8 + facW / 2, cy: facCy },
  ];
  const previewTop = by + titleH;
  const previewBottom = facHitTop - 4;
  const preview = {
    cx: cx,
    cy: (previewTop + previewBottom) / 2,
    top: previewTop,
    bottom: previewBottom,
    h: Math.max(30, previewBottom - previewTop),
  };

  return {
    box, bx, by, br, bb, bw, bh, cx, cy, R, hitR,
    strip, aux, joy, joyZone, fire, jump, reload,
    lobby: { titleH, startHit, startVis, cards, cardW, cardH, faction, preview, previewTop, previewBottom, gridTop },
  };
}

// 暂停 / 结算覆盖层按钮：按安全区居中放置，高度 ≥88
export function placeOverlayButtons(engine, specs) {
  const out = [];
  const bw = engine.box.right - engine.box.left;
  const w = Math.min(bw - 8, 244);
  for (const sp of specs) {
    const cx=(engine.box.left+engine.box.right)/2, cy=sp.preferredY;
    const placed={x:cx-w/2,y:cy-44,width:w,height:88,cx,cy};
    out.push({
      key: sp.key, label: sp.label, primary: !!sp.primary, action: sp.action,
      x: placed.x, y: placed.y, w: placed.width, h: placed.height, cx: placed.cx, cy: placed.cy,
    });
  }
  return out;
}
