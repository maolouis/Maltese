function rr(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
function poly(g, pts, fill, stroke, lw) {
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (var i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
  g.closePath();
  if (fill) { g.fillStyle = fill; g.fill(); }
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw || 3; g.lineJoin = "round"; g.stroke(); }
}
function circle(g, x, y, r, fill, stroke, lw) {
  g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2);
  if (fill) { g.fillStyle = fill; g.fill(); }
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw || 3; g.stroke(); }
}
function drawBoneIcon(g, x, y, len, wid, rot) {
  g.save();
  var L = Math.max(1, len / 2 - wid * 0.28), R = wid * 0.30;
  g.translate(x, y); g.rotate(rot || 0);
  g.beginPath()
  g.moveTo(-L+R,-R)
  g.lineTo(L-R,-R)
  g.arc(L,-R,R,Math.PI,Math.PI*2.5)
  g.arc(L,R,R,-Math.PI/2,Math.PI)
  g.lineTo(-L+R,R)
  g.arc(-L,R,R,0,Math.PI*1.5)
  g.arc(-L,-R,R,Math.PI/2,Math.PI*2)
  g.closePath()
  g.lineWidth = Math.max(2.2, wid * 0.26);
  g.strokeStyle = "#4a2f1d"; g.lineJoin = "round"; g.stroke();
  g.fillStyle = "#fff8e2"; g.fill();
  g.restore();
}

function makeCanvas(w, h) { var c = document.createElement("canvas"); c.width = w; c.height = h; return c; }
function renderEnemyArt(type) {
  var c = makeCanvas(220, 230), g = c.getContext("2d");
  g.scale(2, 2);
  var OUT = "#2e211b";
  if (type === "alarm") {
    // 小短腿
    g.strokeStyle = OUT; g.lineWidth = 5; g.lineCap = "round";
    g.beginPath(); g.moveTo(38, 88); g.lineTo(33, 101); g.moveTo(64, 88); g.lineTo(70, 101); g.stroke();
    circle(g, 31, 102, 6, "#3c3430", OUT, 2.5); circle(g, 72, 102, 6, "#3c3430", OUT, 2.5);
    // 两个铃铛
    g.save(); g.translate(27, 24); g.rotate(-0.45);
    g.beginPath(); g.arc(0, 0, 15, Math.PI, 0); g.closePath(); g.fillStyle = "#ffd24d"; g.fill(); g.lineWidth = 3.5; g.strokeStyle = OUT; g.stroke();
    g.restore();
    g.save(); g.translate(75, 24); g.rotate(0.45);
    g.beginPath(); g.arc(0, 0, 15, Math.PI, 0); g.closePath(); g.fillStyle = "#ffd24d"; g.fill(); g.lineWidth = 3.5; g.strokeStyle = OUT; g.stroke();
    g.restore();
    rr(g, 44, 11, 14, 9, 4); g.fillStyle = "#ffd24d"; g.fill(); g.lineWidth = 3; g.strokeStyle = OUT; g.stroke();
    // 圆形闹钟身体
    circle(g, 51, 58, 34, "#ff6b5e", OUT, 4.5);
    circle(g, 51, 58, 26, "#fff8e6", OUT, 3);
    // 指针指向7:55
    g.strokeStyle = "#4a3322"; g.lineCap = "round";
    g.lineWidth = 3.5; g.beginPath(); g.moveTo(51, 58); g.lineTo(40, 67); g.stroke();
    g.lineWidth = 2.5; g.beginPath(); g.moveTo(51, 58); g.lineTo(47, 37); g.stroke();
    circle(g, 51, 58, 3.2, "#eb4a3b");
    // 凶萌眉毛和喊叫嘴
    g.lineWidth = 3; g.strokeStyle = OUT;
    g.beginPath(); g.moveTo(34, 47); g.lineTo(45, 51); g.moveTo(68, 47); g.lineTo(57, 51); g.stroke();
    circle(g, 40, 53, 3.2, OUT); circle(g, 62, 53, 3.2, OUT);
    g.beginPath(); g.ellipse(51, 70, 6.5, 5, 0, 0, Math.PI * 2); g.fillStyle = "#6b2620"; g.fill(); g.stroke();
    // 铃声震动线 + 汗滴
    g.strokeStyle = "#eb4a3b"; g.lineWidth = 3;
    g.beginPath(); g.moveTo(9, 17); g.lineTo(2, 11); g.moveTo(12, 9); g.lineTo(8, 1); g.moveTo(93, 17); g.lineTo(101, 11); g.moveTo(90, 9); g.lineTo(94, 1); g.stroke();
    poly(g, [[84, 40], [89, 50], [79, 50]], "#7cd4ff", OUT, 2);
  } else if (type === "ddl") {
    // 腿
    g.strokeStyle = OUT; g.lineWidth = 5; g.lineCap = "round";
    g.beginPath(); g.moveTo(37, 90); g.lineTo(33, 101); g.moveTo(65, 90); g.lineTo(70, 101); g.stroke();
    // 文件板
    g.save(); g.translate(70, 24); g.rotate(0.12);
    rr(g, -17, -20, 34, 48, 3); g.fillStyle = "#ffffff"; g.fill(); g.lineWidth = 3; g.strokeStyle = OUT; g.stroke();
    g.font = "900 13px Arial, sans-serif"; g.fillStyle = "#eb4a3b"; g.textAlign = "center"; g.fillText("DDL", 0, -4);
    g.strokeStyle = "#b9c4d6"; g.lineWidth = 2;
    for (var i = 0; i < 4; i++) { g.beginPath(); g.moveTo(-11, 6 + i * 6); g.lineTo(11, 6 + i * 6); g.stroke(); }
    g.restore();
    // 紫色文件夹怪身体
    g.beginPath();
    g.moveTo(15, 34); g.lineTo(15, 24); g.lineTo(38, 24); g.lineTo(45, 32); g.lineTo(86, 32);
    g.lineTo(86, 91); g.lineTo(14, 91); g.closePath();
    g.fillStyle = "#8d70ea"; g.fill(); g.lineWidth = 4.2; g.strokeStyle = OUT; g.lineJoin = "round"; g.stroke();
    rr(g, 20, 42, 60, 44, 8); g.fillStyle = "#a890ff"; g.fill();
    // 表情（焦虑又凶）
    circle(g, 35, 58, 8.5, "#ffffff", OUT, 2.8); circle(g, 63, 58, 8.5, "#ffffff", OUT, 2.8);
    circle(g, 33, 59, 4, OUT); circle(g, 61, 59, 4, OUT);
    g.strokeStyle = OUT; g.lineWidth = 3; g.lineCap = "round";
    g.beginPath(); g.moveTo(26, 47); g.lineTo(41, 50); g.moveTo(72, 47); g.lineTo(57, 50); g.stroke();
    g.beginPath(); g.moveTo(40, 76); g.quadraticCurveTo(45, 71, 50, 76); g.quadraticCurveTo(55, 81, 60, 75); g.stroke();
    circle(g, 25, 69, 4, "rgba(255,120,140,0.55)"); circle(g, 73, 69, 4, "rgba(255,120,140,0.55)");
    // 红色感叹号徽章
    circle(g, 88, 72, 13, "#eb4a3b", OUT, 3);
    g.fillStyle = "#fff"; g.font = "900 19px Arial, sans-serif"; g.textAlign = "center"; g.fillText("!", 88, 79);
  } else if (type === "ghost") {
    // 漂浮幽灵身体
    g.beginPath();
    g.moveTo(19, 86);
    g.lineTo(19, 52);
    g.arc(51, 52, 32, Math.PI, 0);
    g.lineTo(83, 86);
    g.quadraticCurveTo(75, 76, 67, 86);
    g.quadraticCurveTo(59, 76, 51, 86);
    g.quadraticCurveTo(43, 76, 35, 86);
    g.quadraticCurveTo(27, 76, 19, 86);
    g.closePath();
    g.fillStyle = "#c8f7ee"; g.fill(); g.lineWidth = 4; g.strokeStyle = "#234842"; g.lineJoin = "round"; g.stroke();
    // 眼镜
    circle(g, 39, 54, 10, "rgba(255,255,255,0.85)", "#234842", 3.2);
    circle(g, 63, 54, 10, "rgba(255,255,255,0.85)", "#234842", 3.2);
    g.strokeStyle = "#234842"; g.lineWidth = 3; g.beginPath(); g.moveTo(49, 54); g.lineTo(53, 54); g.stroke();
    circle(g, 41, 55, 3.5, "#234842"); circle(g, 65, 55, 3.5, "#234842");
    // 坏笑
    g.beginPath(); g.moveTo(42, 70); g.quadraticCurveTo(53, 79, 64, 67); g.lineWidth = 3; g.stroke();
    circle(g, 29, 66, 4, "rgba(255,130,150,0.5)"); circle(g, 73, 66, 4, "rgba(255,130,150,0.5)");
    // 便利贴
    g.save(); g.translate(90, 38); g.rotate(0.2);
    rr(g, -13, -13, 26, 26, 3); g.fillStyle = "#ffe45c"; g.fill(); g.lineWidth = 2.5; g.strokeStyle = OUT; g.stroke();
    g.fillStyle = OUT; g.font = "900 15px 'GameFont', sans-serif"; g.textAlign = "center"; g.fillText("改", 0, 6);
    g.restore();
    g.save(); g.translate(14, 32); g.rotate(-0.25);
    rr(g, -11, -11, 22, 22, 3); g.fillStyle = "#9ef0ff"; g.fill(); g.lineWidth = 2.2; g.strokeStyle = OUT; g.stroke();
    g.fillStyle = OUT; g.font = "900 13px 'GameFont', sans-serif"; g.textAlign = "center"; g.fillText("?", 0, 5);
    g.restore();
  } else if (type === "fish") {
    // 腿
    g.strokeStyle = OUT; g.lineWidth = 5; g.lineCap = "round";
    g.beginPath(); g.moveTo(39, 89); g.lineTo(35, 101); g.moveTo(61, 89); g.lineTo(65, 101); g.stroke();
    // 尾巴（在右边，脸朝左）
    poly(g, [[76, 58], [101, 38], [96, 60], [102, 83], [76, 72]], "#ff8f2e", OUT, 3.8);
    // 身体
    g.beginPath(); g.ellipse(49, 59, 32, 31, 0, 0, Math.PI * 2); g.fillStyle = "#ffb347"; g.fill(); g.lineWidth = 4; g.strokeStyle = OUT; g.stroke();
    // 肚子浅色
    g.beginPath(); g.ellipse(38, 68, 18, 16, 0, 0, Math.PI * 2); g.fillStyle = "#ffe6bd"; g.fill();
    // 背鳍
    poly(g, [[44, 28], [56, 13], [66, 30]], "#ff8f2e", OUT, 3.2);
    // 领带
    poly(g, [[44, 78], [52, 78], [55, 93], [47, 97], [41, 93]], "#3a86d8", OUT, 2.5);
    // 眼睛看向左边手机
    circle(g, 29, 49, 9, "#ffffff", OUT, 2.8); circle(g, 49, 47, 7.5, "#ffffff", OUT, 2.8);
    circle(g, 26, 50, 4, OUT); circle(g, 46, 48, 3.5, OUT);
    g.beginPath(); g.ellipse(22, 64, 5, 3.5, 0, 0, Math.PI * 2); g.fillStyle = "#ff7b72"; g.fill(); g.lineWidth = 2.4; g.strokeStyle = OUT; g.stroke();
    // 手机（左边鱼鳍举着）
    g.save(); g.translate(12, 74); g.rotate(-0.2);
    rr(g, -9, -15, 18, 30, 4); g.fillStyle = "#2d3548"; g.fill(); g.lineWidth = 2.8; g.strokeStyle = OUT; g.stroke();
    rr(g, -6.5, -11, 13, 20, 2); g.fillStyle = "#8ef2ff"; g.fill();
    g.restore();
    circle(g, 15, 76, 6, "#ffb347", OUT, 2.5);
    // 汗滴 + 红色"冲"印章
    poly(g, [[63, 27], [68, 37], [58, 37]], "#7cd4ff", OUT, 2);
    circle(g, 72, 73, 12, "#eb4a3b", OUT, 2.6);
    g.fillStyle = "#fff"; g.font = "900 14px 'GameFont', sans-serif"; g.textAlign = "center"; g.fillText("冲", 72, 78);
  } else if (type === "monday") {
    // 截止怨气大乌云 BOSS（100x112框内偏大一点）
    // 闪电（可爱黄闪）
    poly(g, [[34, 88], [25, 105], [35, 104], [30, 118], [48, 99], [38, 100], [43, 88]], "#ffd24d", OUT, 3);
    poly(g, [[72, 88], [64, 103], [74, 102], [70, 115], [86, 98], [77, 99], [80, 88]], "#ffd24d", OUT, 3);
    // 云朵主体
    var puffs = [[31, 66, 22], [46, 47, 28], [72, 49, 25], [85, 70, 20], [55, 76, 28], [30, 80, 18]];
    // 先描边底层轮廓
    for (var i = 0; i < puffs.length; i++) circle(g, puffs[i][0], puffs[i][1] + 2, puffs[i][2] + 3, OUT);
    for (var j = 0; j < puffs.length; j++) circle(g, puffs[j][0], puffs[j][1], puffs[j][2], "#7e8bc9");
    rr(g, 24, 58, 64, 30, 14); g.fillStyle = "#7e8bc9"; g.fill();
    // 高光
    circle(g, 43, 38, 12, "rgba(255,255,255,0.22)"); circle(g, 67, 42, 9, "rgba(255,255,255,0.2)");
    // 日历牌 DDL 截止
    g.save(); g.translate(56, 21); g.rotate(-0.06);
    rr(g, -21, -16, 42, 34, 6); g.fillStyle = "#fffdf6"; g.fill(); g.lineWidth = 3; g.strokeStyle = OUT; g.stroke();
    rr(g, -21, -16, 42, 11, 5); g.fillStyle = "#eb4a3b"; g.fill();
    g.fillStyle = "#2e211b"; g.font = "900 12px Arial, sans-serif"; g.textAlign = "center"; g.fillText("DDL", 0, 13);
    g.fillStyle = "#fff"; g.font = "900 8px 'GameFont', sans-serif"; g.fillText("截止", 0, -7);
    g.restore();
    // 怨气眉毛和黑眼圈
    circle(g, 41, 62, 9, "#ffffff", OUT, 2.8); circle(g, 69, 62, 9, "#ffffff", OUT, 2.8);
    circle(g, 42, 63, 4.5, OUT); circle(g, 68, 63, 4.5, OUT);
    g.strokeStyle = "#5b668f"; g.lineWidth = 3;
    g.beginPath(); g.arc(41, 66, 10, 0.2, Math.PI - 0.2); g.stroke();
    g.beginPath(); g.arc(69, 66, 10, 0.2, Math.PI - 0.2); g.stroke();
    g.strokeStyle = OUT; g.lineWidth = 4.5; g.lineCap = "round";
    g.beginPath(); g.moveTo(29, 49); g.lineTo(49, 55); g.moveTo(80, 49); g.lineTo(60, 55); g.stroke();
    g.beginPath(); g.moveTo(45, 82); g.quadraticCurveTo(55, 73, 65, 82); g.lineWidth = 3.8; g.stroke();
  }
  return c;
}

function drawSunflowerBackdrop(g, cx, cy, r, t) {
  g.save(); g.translate(cx, cy); g.rotate(t || 0);
  for (var i = 0; i < 12; i++) {
    g.save(); g.rotate((Math.PI * 2 * i) / 12);
    g.beginPath(); g.ellipse(0, -r * 0.76, r * 0.28, r * 0.45, 0, 0, Math.PI * 2);
    g.fillStyle = i % 2 ? "#ffd84d" : "#ffc533"; g.fill(); g.lineWidth = 2; g.strokeStyle = "#a86814"; g.stroke();
    g.restore();
  }
  circle(g, 0, 0, r * 0.56, "#f7b733", "#a86814", 2.5);
  g.restore();
}

export {circle,poly,rr,drawBoneIcon,renderEnemyArt,drawSunflowerBackdrop}

