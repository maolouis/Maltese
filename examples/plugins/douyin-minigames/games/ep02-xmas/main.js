const face = new FontFace("Xmas", "url(fonts/NotoSansSC-Subset.ttf)");
document.fonts.add(face);
void face.load();

(function(){
"use strict";
var SPRITES = {"bai_cozy": "assets/bai_cozy.png", "bai_happy": "assets/bai_happy.png", "bai_idle": "assets/bai_idle.png", "jin_cozy": "assets/jin_cozy.png", "jin_happy": "assets/jin_happy.png", "jin_idle": "assets/jin_idle.png"};
var DOG_NAME = { bai: "小白", jin: "小金毛" };
var DOG_FULL = { bai: "小白（白色圆耳、无项圈）", jin: "小金毛（奶油浅金、垂耳、细红项圈）" };
var WORRIES = [
  { id: "plan", title: "改不完的方案", lines: ["改不完的", "方案"], sub: "第 18 版还在等反馈", short: "改不完的方案" },
  { id: "alone", title: "一个人吃饭", lines: ["一个人吃饭"], sub: "热闹好像隔着玻璃", short: "一个人吃饭" },
  { id: "grievance", title: "没说出口的委屈", lines: ["没说出口的", "委屈"], sub: "咽下去比说出来重", short: "没说出口的委屈" },
  { id: "enough", title: "总觉得自己不够好", lines: ["总觉得自己", "不够好"], sub: "其实已经走了很远", short: "总觉得自己不够好" },
  { id: "msg", title: "停不下来的消息", lines: ["停不下来的", "消息"], sub: "今晚允许晚点再回", short: "停不下来的消息" }
];

var LIGHT_COLORS = ["#FFD35C", "#FF7E67", "#8AE3B8", "#FFE797", "#FFB968"];
var LIGHT_LINES = {
  bai: [
    "第一盏亮啦。慢慢来，今晚不用赶时间。",
    "你看，这一点点光就很暖和了。",
    "屋子没那么暗了，你也可以松一点。",
    "灯亮起来的时候，房间好像在轻轻呼吸。",
    "五段灯都亮啦。今晚这棵树陪你一起发光。"
  ],
  jin: [
    "亮啦亮啦！第一盏先照暖你的手心！",
    "第二盏也亮了，我把快乐多挂一颗上去！",
    "你看这颜色，像不像刚出炉的小饼干？",
    "再加一把劲，最后一段马上就要亮咯！",
    "全亮啦！今晚你就是这棵树下最重要的人！"
  ]
};

var state = {
  ready: false, stage: "select", dog: null, mood: null,
  lights: [false, false, false, false, false],
  removed: [], muted: false, silent: false, manual: false,
  letterOpen: false, modalOpen: false, clock: 0, recT: 0,
  sfxLog: [], particles: [], ripples: [],
  holdTimer: null, holdItem: null, holdStart: 0, holdProgress: 0, holdTriggered: false,
  cardDataURL: "", cardStats: null, envAutoT: 0, envAnimT: 0, veilT: 0, veilDur: 0,
  moodLocked: false
};

var $ = function(id){ return document.getElementById(id); };
var screens = { select: $("screen-select"), lights: $("screen-lights"), worry: $("screen-worry"), letter: $("screen-letter") };
var preloaded = {};
var cardCanvas = document.createElement("canvas");
cardCanvas.width = 900; cardCanvas.height = 1200;
var audio = { ctx: null, master: null, musicGain: null, bgmTimer: 0, bgmIdx: 0 };

function emitSfx(name, data){
  var e = { t: +state.recT.toFixed(4), name: name };
  if (data) { for (var k in data) e[k] = data[k]; }
  state.sfxLog.push(e);
  if (!state.silent && !state.muted) playSfxWebAudio(name, data);
}

/* ================= Web Audio (gesture-gated) ================= */
function ensureAudio(){
  if (state.muted || state.silent) return;
  try {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audio.ctx) {
      audio.ctx = new AC();
      audio.master = audio.ctx.createGain();
      audio.master.gain.value = 0.42;
      audio.master.connect(audio.ctx.destination);
      audio.musicGain = audio.ctx.createGain();
      audio.musicGain.gain.value = 0.16;
      audio.musicGain.connect(audio.master);
    }
    if (audio.ctx.state === "suspended") audio.ctx.resume();
  } catch (e) {}
}
function bellTone(freq, dur, gain, delay, dest){
  if (!audio.ctx) return;
  var ctx = audio.ctx, t0 = ctx.currentTime + (delay || 0);
  var partials = [ [1, 1, 1], [2, 0.32, 0.62], [3.01, 0.12, 0.32] ];
  for (var i = 0; i < partials.length; i++) {
    var osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq * partials[i][0], t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain * partials[i][1]), t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur * partials[i][2]);
    osc.connect(g); g.connect(dest || audio.master);
    osc.start(t0); osc.stop(t0 + dur + 0.05);
  }
}
function playSfxWebAudio(name, data){
  ensureAudio();
  if (!audio.ctx) return;
  var scale = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];
  if (name === "pick") {
    bellTone(659.25, 0.55, 0.18, 0); bellTone(880, 0.65, 0.16, 0.08);
  } else if (name === "light") {
    var f = scale[((data && data.index) || 0) % scale.length];
    bellTone(f, 0.9, 0.2, 0); bellTone(f * 1.5, 0.7, 0.08, 0.06);
  } else if (name === "allLit") {
    var chord = [523.25, 659.25, 783.99, 1046.5];
    for (var i = 0; i < chord.length; i++) bellTone(chord[i], 1.2, 0.15, i * 0.075);
  } else if (name === "unwrap") {
    bellTone(1174.66, 0.38, 0.11, 0); bellTone(880, 0.6, 0.12, 0.055);
  } else if (name === "letter") {
    var ch = [392, 523.25, 659.25, 783.99, 987.77];
    for (var j = 0; j < ch.length; j++) bellTone(ch[j], 1.4, 0.12, j * 0.09);
  } else if (name === "card") {
    var c2 = [659.25, 783.99, 1046.5, 1318.5];
    for (var m = 0; m < c2.length; m++) bellTone(c2[m], 1.2, 0.14, m * 0.07);
  } else {
    bellTone(783.99, 0.3, 0.1, 0);
  }
}
var BGM_MELODY = [659.25, 783.99, 1046.5, 987.77, 783.99, 659.25, 587.33, 523.25,
                  587.33, 659.25, 783.99, 659.25, 587.33, 493.88, 523.25, 0];
function tickBGM(dt){
  if (!audio.ctx || state.muted || state.silent || audio.ctx.state !== "running") return;
  audio.bgmTimer -= dt;
  if (audio.bgmTimer <= 0) {
    audio.bgmTimer = 0.42;
    var f = BGM_MELODY[audio.bgmIdx % BGM_MELODY.length];
    audio.bgmIdx++;
    if (f > 0) bellTone(f, 1.3, 0.22, 0, audio.musicGain);
    if (audio.bgmIdx % 8 === 1) bellTone(261.63, 2.2, 0.16, 0, audio.musicGain);
  }
}
function setMuted(m){
  state.muted = !!m;
  $("iconSoundOn").style.display = state.muted ? "none" : "block";
  $("iconSoundOff").style.display = state.muted ? "block" : "none";
  $("muteBtn").classList.toggle("muted", state.muted);
  if (audio.master && audio.ctx) audio.master.gain.setTargetAtTime(state.muted ? 0 : 0.42, audio.ctx.currentTime, 0.03);
  if (!state.muted) ensureAudio();
}

/* ================= Lamp & Worry DOM construction ================= */
function buildLampBulbs(){
  var palette = ["#FFD35C", "#FF7E67", "#8AE3B8", "#FFE797", "#FFB968"];
  var ys = [94, 134, 174, 214, 254];
  var spans = [[72, 178], [54, 196], [40, 210], [58, 192], [34, 216]];
  var html = "";
  for (var i = 0; i < 5; i++) {
    var y0 = ys[i], x0 = spans[i][0], x1 = spans[i][1], n = 6;
    html += '<g class="garland-g" id="garland' + i + '">';
    html += '<path class="garland-cord" d="M' + x0 + ' ' + y0 + ' Q125 ' + (y0 + 24) + ' ' + x1 + ' ' + y0 + '"/>';
    for (var j = 0; j < n; j++) {
      var t = (j + 0.5) / n;
      var cx = x0 + (x1 - x0) * t;
      var cy = y0 * (1 - t) * (1 - t) + 2 * (y0 + 24) * t * (1 - t) + y0 * t * t + 5;
      var col = palette[(i + j) % palette.length];
      html += '<circle class="g-halo" cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="12" fill="' + col + '" opacity="0"/>';
      html += '<rect x="' + (cx - 2.6).toFixed(1) + '" y="' + (cy - 9).toFixed(1) + '" width="5.2" height="4.5" rx="1" fill="#4B3728"/>';
      html += '<ellipse class="g-bulb" data-color="' + col + '" cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" rx="5" ry="6.8" fill="#5C6E8C" stroke="#253047" stroke-width="1.5"/>';
    }
    html += '</g>';
  }
  $("garlandGroups").innerHTML = html;
  refreshLampVisuals();
}
function refreshLampVisuals(){
  var btns = document.querySelectorAll(".lamp-strand");
  for (var i = 0; i < btns.length; i++) {
    var on = state.lights[i];
    btns[i].classList.toggle("on", on);
    var bb = btns[i].querySelector(".b-bulb");
    if (bb) bb.style.fill = on ? bb.getAttribute("data-c") : "#677B9B";
    var g = $("garland" + i);
    if (g) {
      g.classList.toggle("on", on);
      var fills = g.querySelectorAll(".g-bulb"), halos = g.querySelectorAll(".g-halo");
      for (var j = 0; j < fills.length; j++) {
        fills[j].style.fill = on ? fills[j].getAttribute("data-color") : "#5C6E8C";
        halos[j].setAttribute("opacity", on ? "0.34" : "0");
      }
    }
    btns[i].setAttribute("aria-pressed", on ? "true" : "false");
  }
}
function buildWorries(){
  var grid = $("worryGrid");
  var html = "";
  for (var i = 0; i < WORRIES.length; i++) {
    var w = WORRIES[i];
    html += '<div class="worry-slot" id="wslot' + i + '">' +
      '<button type="button" class="worry-item" id="worry' + i + '" data-idx="' + i + '" aria-label="拆下烦恼：' + w.title + '">' +
      '<span class="w-tag">小包袱 ' + (i + 1) + '</span>' +
      '<span class="w-title">' + w.lines.join("<br>") + '</span>' +
      '<span class="w-sub">' + w.sub + '</span>' +
      '<span class="hold-bar"><i class="hold-fill" id="holdFill' + i + '"></i></span>' +
      '</button>' +
      '<div class="snow-gone" aria-hidden="true">' +
      '<svg viewBox="0 0 32 32"><g stroke="#D8ECFF" stroke-width="2.2" stroke-linecap="round"><path d="M16 3v26M5 9.5l22 13M5 22.5l22-13"/><path d="M12 6l4 3 4-3M12 26l4-3 4 3"/></g></svg>' +
      '<span>已交给雪夜</span></div>' +
      '</div>';
  }
  grid.innerHTML = html;
  var items = grid.querySelectorAll(".worry-item");
  for (var k = 0; k < items.length; k++) {
    bindWorryItem(items[k]);
  }
}
function bindWorryItem(el){
  var idx = +el.getAttribute("data-idx");
  el.addEventListener("pointerdown", function(e){
    ensureAudio();
    if (state.removed.indexOf(idx) !== -1) return;
    e.preventDefault();
    clearHold();
    state.holdItem = idx; state.holdStart = state.clock; state.holdProgress = 0; state.holdTriggered = false;
    spawnRipple(e.clientX, e.clientY);
  });
  el.addEventListener("pointerup", function(e){
    if (state.holdItem === idx && !state.holdTriggered) {
      removeWorry(idx);
    }
    clearHold();
  });
  el.addEventListener("pointerleave", function(){
    if (state.holdItem === idx && !state.holdTriggered) clearHold();
  });
  el.addEventListener("pointercancel", clearHold);
  el.addEventListener("click", function(e){
    // Fallback for programmatic click / keyboard activation without pointer events
    if (e.detail === 0 && state.holdItem !== idx && state.removed.indexOf(idx) === -1) {
      removeWorry(idx);
    }
  });
}
function clearHold(){
  state.holdItem = null; state.holdProgress = 0;
  for (var i = 0; i < 5; i++) { var f = $("holdFill" + i); if (f) f.style.width = "0%"; }
}
function updateHold(){
  if (state.holdItem === null || state.holdTriggered) return;
  var p = Math.min(1, (state.clock - state.holdStart) / 0.38);
  state.holdProgress = p;
  var f = $("holdFill" + state.holdItem);
  if (f) f.style.width = (p * 100).toFixed(1) + "%";
  if (p >= 1) {
    state.holdTriggered = true;
    var target = state.holdItem;
    state.holdItem = null;
    removeWorry(target);
    setTimeout(clearHold, 0);
    clearHold();
  }
}

/* ================= Canvas backgrounds & particles ================= */
var bgFlakes = [];
function initFlakes(){
  bgFlakes = [];
  for (var i = 0; i < 44; i++) {
    bgFlakes.push({
      x: ((i * 73.7) % 100) / 100, y: ((i * 37.3) % 100) / 100,
      r: 1.1 + (i % 4) * 0.65, sp: 12 + (i % 6) * 5.5, sway: 8 + (i % 5) * 3, ph: i * 1.7,
      a: 0.22 + (i % 5) * 0.1
    });
  }
  var stars = $("bgStars"), sh = "";
  for (var j = 0; j < 22; j++) {
    var sz = 60 + (j % 5) * 42;
    var col = j % 3 === 0 ? "255,196,92" : (j % 3 === 1 ? "118,164,232" : "240,118,92");
    sh += '<div class="bokeh" style="width:' + sz + 'px;height:' + sz + 'px;background:radial-gradient(circle,rgba(' + col + ',.55),rgba(' + col + ',0) 70%);left:' + ((j * 137) % 100) + '%;top:' + ((j * 71) % 100) + '%"></div>';
  }
  stars.innerHTML = sh;
}
function layoutTree(){
  var box = $("treeBox"), inner = $("treeInner");
  if (!box || !inner) return;
  var bw = box.clientWidth, bh = box.clientHeight;
  if (bw < 20 || bh < 20) return;
  var s = Math.min(bw / 250, bh / 340);
  inner.style.width = Math.floor(250 * s) + "px";
  inner.style.height = Math.floor(340 * s) + "px";
}
function resizeCanvases(){
  var app = $("app");
  var w = app.clientWidth || 390, h = app.clientHeight || 844;
  ["bgSnow", "fxCanvas"].forEach(function(id){
    var c = $(id);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  });
  layoutTree();
  fitCardImage();
}
function drawSnowAndParticles(dt){
  var bg = $("bgSnow"), ctx = bg.getContext("2d");
  var w = bg.width, h = bg.height;
  ctx.clearRect(0, 0, w, h);
  for (var i = 0; i < bgFlakes.length; i++) {
    var f = bgFlakes[i];
    f.y += (f.sp * dt) / Math.max(1, h);
    if (f.y > 1.03) f.y = -0.03;
    var x = f.x * w + Math.sin(state.clock * 0.8 + f.ph) * f.sway;
    var y = f.y * h;
    ctx.beginPath(); ctx.arc(x, y, f.r, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(235,244,255," + f.a + ")"; ctx.fill();
  }
  var fc = $("fxCanvas"), fctx = fc.getContext("2d");
  fctx.clearRect(0, 0, w, h);
  var alive = [];
  for (var p = 0; p < state.particles.length; p++) {
    var pt = state.particles[p];
    pt.life -= dt; pt.x += pt.vx * dt; pt.y += pt.vy * dt;
    pt.vy += pt.g * dt; pt.vx *= 0.985;
    if (pt.life <= 0) continue;
    alive.push(pt);
    fctx.save();
    fctx.globalAlpha = Math.max(0, Math.min(1, pt.life / pt.maxLife));
    fctx.translate(pt.x, pt.y);
    if (pt.rot) fctx.rotate(pt.rot + pt.spin * (pt.maxLife - pt.life));
    if (pt.kind === "rect") {
      fctx.fillStyle = pt.color; fctx.fillRect(-pt.r, -pt.r * 0.55, pt.r * 2, pt.r * 1.1);
    } else {
      fctx.beginPath(); fctx.arc(0, 0, pt.r, 0, Math.PI * 2);
      fctx.fillStyle = pt.color; fctx.fill();
    }
    fctx.restore();
  }
  state.particles = alive;
  // Ripples from taps
  var rAlive = [];
  for (var r = 0; r < state.ripples.length; r++) {
    var rp = state.ripples[r];
    rp.life -= dt;
    if (rp.life <= 0) continue;
    rAlive.push(rp);
    var prog = 1 - rp.life / rp.maxLife;
    fctx.save();
    fctx.strokeStyle = "rgba(255,215,112," + (0.85 * (1 - prog)).toFixed(3) + ")";
    fctx.lineWidth = 3;
    fctx.beginPath(); fctx.arc(rp.x, rp.y, 12 + prog * 38, 0, Math.PI * 2); fctx.stroke();
    fctx.restore();
  }
  state.ripples = rAlive;
}
function appPoint(clientX, clientY){
  var r = $("app").getBoundingClientRect();
  return { x: clientX - r.left, y: clientY - r.top };
}
function spawnRipple(clientX, clientY){
  var p = appPoint(clientX, clientY);
  state.ripples.push({ x: p.x, y: p.y, life: 0.5, maxLife: 0.5 });
}
function burstAtEl(el, kind, count){
  if (!el) return;
  var r = el.getBoundingClientRect(), a = $("app").getBoundingClientRect();
  var cx = r.left - a.left + r.width / 2, cy = r.top - a.top + r.height / 2;
  var cols = kind === "light" ? ["#FFD35C", "#FFE89E", "#FFB95E", "#FFF8E6"] :
             ["#FFFFFF", "#DCEBFF", "#FFD35C", "#E54438", "#9BE5C0"];
  for (var i = 0; i < (count || 22); i++) {
    var ang = (Math.PI * 2 * i) / (count || 22) + (i % 3) * 0.22;
    var sp = 60 + ((i * 37) % 95);
    state.particles.push({
      x: cx + Math.cos(ang) * 8, y: cy + Math.sin(ang) * 8,
      vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp - 45,
      g: kind === "light" ? 70 : 160, r: kind === "light" ? 2.5 + (i % 3) : 2.5 + (i % 4),
      color: cols[i % cols.length], life: 0.75 + (i % 5) * 0.08, maxLife: 0.95,
      kind: kind === "light" ? "dot" : (i % 3 === 0 ? "rect" : "dot"), rot: ang, spin: (i % 2 ? 1 : -1) * 5
    });
  }
}

/* ================= Game logic & transitions ================= */
function flashVeil(dur){
  state.veilT = dur || 0.55;
  state.veilDur = state.veilT;
}
function updateProgress(){
  var order = ["select", "lights", "worry", "letter"];
  var cur = order.indexOf(state.stage);
  var pills = document.querySelectorAll(".step-pill");
  for (var i = 0; i < pills.length; i++) {
    pills[i].classList.toggle("active", i === cur);
    pills[i].classList.toggle("done", i < cur);
  }
}
function goStage(name, opts){
  if (!screens[name]) return;
  state.stage = name;
  for (var k in screens) screens[k].classList.toggle("active", k === name);
  updateProgress();
  if (name === "select") {
    refreshSelectUI();
  } else if (name === "lights") {
    refreshLightsUI();
    layoutTree();
  } else if (name === "worry") {
    refreshWorryUI();
  } else if (name === "letter") {
    buildLetter();
    if (opts && opts.instantOpen) openLetterNow(true);
    else resetEnvelope();
  }
  flashVeil(0.48);
  var active = document.activeElement;
  if (active && active.blur) active.blur();
}
function pickDog(dog, fromPointer){
  if (dog !== "bai" && dog !== "jin") return;
  state.dog = dog;
  refreshSelectUI();
  emitSfx("pick", { dog: dog });
  if (fromPointer) burstAtEl($(dog === "bai" ? "pickBai" : "pickJin"), "light", 14);
}
function refreshSelectUI(){
  $("pickBai").classList.toggle("selected", state.dog === "bai");
  $("pickJin").classList.toggle("selected", state.dog === "jin");
  $("pickBai").setAttribute("aria-pressed", state.dog === "bai" ? "true" : "false");
  $("pickJin").setAttribute("aria-pressed", state.dog === "jin" ? "true" : "false");
  var b = $("startBtn");
  b.disabled = !state.dog;
  b.textContent = state.dog ? "和小金毛一起点亮圣诞树".replace("小金毛", DOG_NAME[state.dog]) : "先挑一只小狗吧";
  $("selImgBai").src = SPRITES.bai_idle;
  $("selImgJin").src = SPRITES.jin_idle;
  if (state.dog === "bai") $("selImgBai").src = SPRITES.bai_happy;
  if (state.dog === "jin") $("selImgJin").src = SPRITES.jin_happy;
}
function startGame(){
  if (!state.dog) return;
  ensureAudio();
  emitSfx("start", { dog: state.dog });
  goStage("lights");
  $("lightDogImg").src = SPRITES[state.dog + "_idle"];
  $("lightBubble").textContent = state.dog === "bai"
    ? "我搬好小凳子坐这边啦。你慢慢点，我哪儿也不去。"
    : "树在这儿，灯在这儿，我也在这儿！点第一段试试吧！";
}
function litCount(){
  var n = 0; for (var i = 0; i < 5; i++) if (state.lights[i]) n++;
  return n;
}
function lightSegment(i, clientPt){
  if (i < 0 || i > 4) return false;
  if (state.lights[i]) {
    $("lightBubble").textContent = "这一段已经亮起来啦，暖光一直为你留着。";
    return false;
  }
  state.lights[i] = true;
  refreshLampVisuals();
  burstAtEl($("lamp" + i), "light", 20);
  emitSfx("light", { index: i });
  $("lamp" + i).classList.add("lit-pop");
  setTimeout(function(){ $("lamp" + i).classList.remove("lit-pop"); }, 220);
  var lc = litCount();
  $("lightDogImg").src = SPRITES[state.dog + (lc >= 3 ? "_happy" : "_idle")];
  if (lc < 5) {
    $("lightBubble").textContent = LIGHT_LINES[state.dog][i];
  } else {
    emitSfx("allLit");
    $("lightDogImg").src = SPRITES[state.dog + "_happy"];
    $("lightBubble").textContent = allLitEcho();
    burstAtEl($("treeSvg"), "light", 44);
  }
  refreshLightsUI();
  return true;
}
function allLitEcho(){
  if (state.mood === "lonely") {
    return state.dog === "bai"
      ? "灯全亮了。今晚有点孤独也没关系，我就坐在灯底下陪你。"
      : "灯全亮啦！把最暖的那盏留给你，今晚我陪着你，不让屋子空着。";
  }
  if (state.mood === "tired") {
    return state.dog === "bai"
      ? "今年辛苦啦。灯替你亮着，肩膀可以先松下来，不用再硬撑了。"
      : "今年辛苦啦！灯都暖好了，剩下的力气留给自己，先喘口气吧！";
  }
  return "五段灯全亮啦！还差一句今晚的心情，告诉我你更想被怎样陪着。";
}
function chooseMood(m){
  if (m !== "lonely" && m !== "tired") return;
  state.mood = m;
  emitSfx("tap", { mood: m });
  if (litCount() === 5) {
    $("lightBubble").textContent = allLitEcho();
  } else {
    $("lightBubble").textContent = m === "lonely"
      ? (state.dog === "bai" ? "嗯，我听到了。我们把灯点亮，今晚我陪你把安静坐暖。" : "别怕冷清，我把灯一串一串点亮，也把自己挪到你旁边！")
      : (state.dog === "bai" ? "辛苦啦。今晚不用表现好，也不用想明天，先靠着歇一会儿。" : "抱抱这一年很努力的你！先把灯点亮，烦恼等下我们一起拆！");
  }
  refreshLightsUI();
}
function refreshLightsUI(){
  var lc = litCount();
  $("lightCount").textContent = lc === 5 ? "暖光已满 5 / 5" : "暖光 " + lc + " / 5";
  $("lightSub").textContent = lc === 5 ? "树亮了。现在告诉小狗，今晚你累不累、孤不孤单" : "点亮 5 段灯串，也选一句今晚的心情";
  $("moodLonely").classList.toggle("selected", state.mood === "lonely");
  $("moodTired").classList.toggle("selected", state.mood === "tired");
  $("moodReq").textContent = state.mood ? (state.mood === "lonely" ? "已选：有点孤独" : "已选：累坏了") : "选一项";
  var btn = $("toWorryBtn");
  var ok = lc === 5 && !!state.mood;
  btn.disabled = !ok;
  btn.textContent = ok ? "带着暖光，去拆今年的小烦恼" : (lc < 5 ? "还差 " + (5 - lc) + " 段彩灯" + (state.mood ? "" : "，再选个心情") : "再选一个今晚的心情");
}
function removedCount(){ return state.removed.length; }
function removeWorry(i, clientPt){
  if (i < 0 || i >= WORRIES.length) return false;
  if (state.removed.indexOf(i) !== -1) return false;
  state.removed.push(i);
  state.removed.sort(function(a, b){ return a - b; });
  $("wslot" + i).classList.add("cleared");
  var el = $("worry" + i);
  burstAtEl(el, "snow", 28);
  emitSfx("unwrap", { index: i });
  var n = state.removed.length;
  var linesBai = [
    "嗯，先放下一件。今晚不用什么事都自己扛。",
    "你看，拆下来以后，它也没有那么沉了对不对。",
    "不用逼自己立刻变好，一点一点松开就很了不起。"
  ];
  var linesJin = [
    "拆得漂亮！这一件今晚正式下班啦！",
    "嘿！把它丢进雪夜里冻起来，不用再抱着它跑！",
    "太棒了！你肩膀上的风是不是都变轻了一点？"
  ];
  if (n >= 5) {
    $("worryBubble").textContent = state.dog === "bai"
      ? "五个小包袱都放下了。今晚留给你的，只剩热可可和好梦。"
      : "五个全部拆掉！今晚你只管轻轻松松当我的好朋友！";
  } else if (n >= 3) {
    $("worryBubble").textContent = state.dog === "bai"
      ? "已经拆下 " + n + " 个啦。现在就可以去收信，也可以再多拆一点。"
      : "已经拆走 " + n + " 个！够轻松就收信，想继续拆我也陪你！";
  } else {
    $("worryBubble").textContent = (state.dog === "bai" ? linesBai : linesJin)[Math.min(2, n - 1)] + "（再拆 " + (3 - n) + " 个就能收信）";
  }
  refreshWorryUI();
  return true;
}
function refreshWorryUI(){
  var n = state.removed.length;
  $("binCount").textContent = "已拆 " + n;
  $("worryDogImg").src = SPRITES[state.dog + (n >= 3 ? "_happy" : "_idle")];
  var btn = $("toLetterBtn");
  btn.disabled = n < 3;
  btn.textContent = n < 3 ? "再拆 " + (3 - n) + " 个就能收信（已拆 " + n + "）" : "收下小狗的祝福信（已拆 " + n + " 个）";
}
function joinNames(list){
  if (!list.length) return "";
  if (list.length === 1) return "「" + list[0] + "」";
  return list.map(function(s){ return "「" + s + "」"; }).join("、");
}
function computeLetter(){
  var d = state.dog || "jin", m = state.mood || "tired";
  var dn = DOG_NAME[d];
  var removedTitles = state.removed.map(function(i){ return WORRIES[i].short; });
  var keptCount = WORRIES.length - removedTitles.length;
  var p1 = d === "bai"
    ? "我是小白。刚才你一段一段把灯点亮的时候，我就安静坐在旁边看着。屋子亮起来以后，你的侧脸也柔和了一点。"
    : "嗨，我是小金毛。刚才你点亮彩灯的时候，我尾巴摇得停不下来。你看，圣诞树亮了，桌上的热可可也刚好冒着白气。";
  var p2 = m === "lonely"
    ? (d === "bai"
      ? "你说今晚有点孤独。孤独不是你做错了什么，只是有些热闹暂时还没走到你身边。不想说话的时候就不必说，我陪你安静待着也很好。"
      : "你说今晚有点孤独。热闹有时候像橱窗里的灯，看着近，摸着远。没关系，今晚你有这盏亮起来的小灯，还有我挨着你坐。")
    : (d === "bai"
      ? "你说今年真的累坏了。能撑到今天，你已经走了很远的路。累不是软弱，是你认真生活了很久的证明，今晚不用再硬撑。"
      : "你说今年真的累坏了。听我说，能坚持到今天，你已经特别了不起啦。今晚不打卡、不复盘，理直气壮地休息就是你的正经事。");
  var worryPhrase = removedTitles.length
    ? "今晚我们把" + joinNames(removedTitles.slice(0, 2)) + (removedTitles.length > 2 ? "那些小包袱" : "") + "先交给了雪夜。"
    : "今晚我们把心里那些沉甸甸的小包袱先交给了雪夜。";
  var p3 = worryPhrase + (keptCount > 0
    ? "还有没拆完的那几件，也不用急着今晚解决，允许它们先挂在树上，明天太阳出来再说。"
    : "一个都没留下，不是因为你今晚突然刀枪不入，而是因为你终于愿意心疼自己了。");
  var p4 = "平安夜不一定要很盛大。圣诞树的小灯暖着，杯里的热可可温着，你平平安安地坐在这儿，就已经是值得被好好珍惜的一晚了。今晚睡个好觉，明天醒来，也不用一下子满血复活，有一点点力气就够了。";
  var fortunes = {
    "bai_lonely": "不必热闹，你的安静也有人认真回应。",
    "bai_tired": "允许自己慢一点，歇脚的时候天不会塌。",
    "jin_lonely": "今晚有人陪你亮灯，也有人记得你的好。",
    "jin_tired": "今年辛苦啦，剩下的路慢慢走也会到家。"
  };
  var fortune = fortunes[d + "_" + m];
  var fullText = p1 + p2 + p3 + p4 + fortune;
  return { p1: p1, p2: p2, p3: p3, p4: p4, fortune: fortune, fullText: fullText, sign: "今晚陪着你的" + dn, dogName: dn, moodLabel: m === "lonely" ? "有点孤独" : "累坏了", removedTitles: removedTitles };
}
function buildLetter(){
  var L = computeLetter();
  state.letterData = L;
  $("letterP1").textContent = L.p1;
  $("letterP2").textContent = L.p2;
  $("letterP3").textContent = L.p3;
  $("letterP4").textContent = L.p4;
  $("fortuneText").textContent = L.fortune;
  $("letterSign").textContent = "—— " + L.sign;
  $("letterScroll").scrollTop = 0;
}
function resetEnvelope(){
  state.letterOpen = false; state.envAutoT = 0; state.envAnimT = 0;
  $("envelopeIntro").classList.remove("hidden");
  $("envFlap").setAttribute("transform", "");
}
function openLetterNow(silentFx){
  if (state.letterOpen && $("envelopeIntro").classList.contains("hidden")) return;
  state.letterOpen = true;
  $("envelopeIntro").classList.add("hidden");
  if (!silentFx) {
    emitSfx("letter");
    burstAtEl($("letterScroll"), "light", 30);
  }
}
function tickEnvelope(dt){
  if (state.stage !== "letter") return;
  if (!state.letterOpen) {
    state.envAutoT += dt;
    if (state.envAutoT >= 1.6) openLetterNow(false);
  } else {
    state.envAnimT = Math.min(1, state.envAnimT + dt * 2.2);
  }
}
function restartSameDog(){
  ensureAudio();
  state.lights = [false, false, false, false, false];
  state.removed = []; state.mood = null; state.cardDataURL = "";
  for (var i = 0; i < 5; i++) $("wslot" + i).classList.remove("cleared");
  clearHold();
  refreshLampVisuals();
  closeCardModal(true);
  emitSfx("tap");
  goStage("lights");
  $("lightDogImg").src = SPRITES[state.dog + "_idle"];
  $("lightBubble").textContent = "新的一晚又开始啦。这次先点亮哪一段灯呢？";
}
function switchDog(){
  state.lights = [false, false, false, false, false];
  state.removed = []; state.mood = null; state.dog = null; state.cardDataURL = "";
  for (var i = 0; i < 5; i++) $("wslot" + i).classList.remove("cleared");
  clearHold();
  refreshLampVisuals();
  closeCardModal(true);
  goStage("select");
}

/* ================= Blessing card canvas export ================= */
function roundRect(ctx, x, y, w, h, r){
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function wrapText(ctx, text, x, y, maxW, lineH, maxLines){
  var line = "", lines = [];
  for (var i = 0; i < text.length; i++) {
    var ch = text[i];
    if (ctx.measureText(line + ch).width > maxW && line) {
      if ("，。、；：！？）》”".indexOf(ch) >= 0 && line.length > 1) {
        lines.push(line.slice(0, -1));
        line = line.slice(-1) + ch;
      } else {
        lines.push(line);
        line = ch;
      }
    }
    else line += ch;
  }
  if (line) lines.push(line);
  if (maxLines && lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + "…";
  }
  for (var j = 0; j < lines.length; j++) ctx.fillText(lines[j], x, y + j * lineH);
  return y + lines.length * lineH;
}
function drawTreeOnCard(ctx, cx, baseY, scale){
  ctx.save(); ctx.translate(cx, baseY); ctx.scale(scale, scale);
  ctx.fillStyle = "rgba(255,196,92,.16)";
  ctx.beginPath(); ctx.arc(0, -180, 210, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#8B5A36"; ctx.strokeStyle = "#261B16"; ctx.lineWidth = 5;
  roundRect(ctx, -22, -46, 44, 50, 6); ctx.fill(); ctx.stroke();
  var layers = [
    { w: 200, top: -360, bot: -190, c: "#359665" },
    { w: 255, top: -290, bot: -100, c: "#287E55" },
    { w: 310, top: -205, bot: -30, c: "#206B47" }
  ];
  for (var i = 0; i < layers.length; i++) {
    var L = layers[i];
    ctx.beginPath(); ctx.moveTo(0, L.top);
    ctx.quadraticCurveTo(L.w * 0.18, (L.top + L.bot) / 2, L.w / 2, L.bot);
    ctx.quadraticCurveTo(L.w * 0.22, L.bot - 14, 0, L.bot - 2);
    ctx.quadraticCurveTo(-L.w * 0.22, L.bot - 14, -L.w / 2, L.bot);
    ctx.quadraticCurveTo(-L.w * 0.18, (L.top + L.bot) / 2, 0, L.top);
    ctx.closePath(); ctx.fillStyle = L.c; ctx.fill(); ctx.stroke();
  }
  var bulbs = [[0,-318],[ -58,-220],[0,-236],[62,-216],[-108,-90],[-38,-106],[48,-98],[116,-88]];
  var cols = ["#FFD35C", "#FF7E67", "#FFE797", "#8AE3B8"];
  for (var b = 0; b < bulbs.length; b++) {
    ctx.fillStyle = cols[b % cols.length];
    ctx.beginPath(); ctx.arc(bulbs[b][0], bulbs[b][1], 11, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#30221B"; ctx.lineWidth = 3; ctx.stroke();
  }
  ctx.fillStyle = "#FFD24D"; ctx.strokeStyle = "#30221B"; ctx.lineWidth = 4;
  ctx.beginPath();
  for (var s = 0; s < 10; s++) {
    var r = s % 2 === 0 ? 34 : 14, a = -Math.PI / 2 + s * Math.PI / 5;
    var px = Math.cos(a) * r, py = -382 + Math.sin(a) * r;
    if (s === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath(); ctx.fill(); ctx.stroke();
  ctx.restore();
}
function generateCard(){
  if (!state.dog) return "";
  buildLetter();
  var L = state.letterData;
  var ctx = cardCanvas.getContext("2d"), W = cardCanvas.width, H = cardCanvas.height;
  var g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, "#152442"); g.addColorStop(0.58, "#233A63"); g.addColorStop(1, "#3C3A52");
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  // bokeh & snow
  for (var i = 0; i < 34; i++) {
    var bx = (i * 157) % W, by = (i * 89) % H, br = 14 + (i % 6) * 11;
    ctx.fillStyle = i % 3 === 0 ? "rgba(255,200,92,.13)" : "rgba(160,198,255,.08)";
    ctx.beginPath(); ctx.arc(bx, by, br, 0, Math.PI * 2); ctx.fill();
  }
  for (var s = 0; s < 90; s++) {
    ctx.fillStyle = "rgba(255,255,255," + (0.25 + (s % 5) * 0.11) + ")";
    ctx.beginPath(); ctx.arc((s * 97) % W, (s * 53) % H, 1.6 + (s % 3), 0, Math.PI * 2); ctx.fill();
  }
  // moon
  ctx.fillStyle = "#FFE7A8"; ctx.beginPath(); ctx.arc(760, 118, 44, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#172749"; ctx.beginPath(); ctx.arc(778, 104, 40, 0, Math.PI * 2); ctx.fill();
  // fairy garland
  ctx.strokeStyle = "rgba(255,214,120,.55)"; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.moveTo(0, 34); ctx.quadraticCurveTo(W / 2, 118, W, 30); ctx.stroke();
  for (var k = 0; k < 11; k++) {
    var t = (k + 0.5) / 11, gx = t * W, gy = 34 * (1 - t) + 30 * t + 4 * (84 * t * (1 - t));
    ctx.fillStyle = LIGHT_COLORS[k % LIGHT_COLORS.length];
    ctx.beginPath(); ctx.arc(gx, gy + 8, 8, 0, Math.PI * 2); ctx.fill();
  }
  // Tree & dog top half (fully visible above letter paper)
  drawTreeOnCard(ctx, 205, 488, 0.74);
  var dogKey = state.dog + "_cozy";
  var im = preloaded[dogKey];
  if (im && im.complete) {
    ctx.drawImage(im, 472, 190, 326, 326);
  }
  // soft ground snow drift
  ctx.fillStyle = "#EEF4FD";
  ctx.beginPath(); ctx.ellipse(450, 508, 470, 40, 0, Math.PI, 0); ctx.fill();

  // Main letter card
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,.32)"; ctx.shadowBlur = 28; ctx.shadowOffsetY = 14;
  ctx.fillStyle = "#FFF8E8"; roundRect(ctx, 52, 500, 796, 612, 32); ctx.fill();
  ctx.restore();
  ctx.strokeStyle = "#D9B477"; ctx.lineWidth = 4; roundRect(ctx, 52, 500, 796, 612, 32); ctx.stroke();

  // red top ribbon tag
  ctx.fillStyle = "#DE4338"; roundRect(ctx, 318, 482, 264, 44, 12); ctx.fill();
  ctx.fillStyle = "#FFF7E6"; ctx.font = "bold 22px 'Microsoft YaHei', sans-serif"; ctx.textAlign = "center";
  ctx.fillText("平安夜 · 小狗来信", 450, 513);

  ctx.textAlign = "left";
  ctx.fillStyle = "#8A3427"; ctx.font = "bold 40px 'KaiTi','Microsoft YaHei',serif";
  ctx.fillText("写给今晚的你", 94, 588);
  ctx.fillStyle = "#A66438"; ctx.font = "bold 21px 'Microsoft YaHei', sans-serif";
  ctx.textAlign = "right"; ctx.fillText("今夜心情：" + L.moodLabel, 806, 586);
  ctx.textAlign = "left";
  ctx.strokeStyle = "#E7CDA2"; ctx.setLineDash([8, 7]); ctx.lineWidth = 2.5;
  ctx.beginPath(); ctx.moveTo(92, 612); ctx.lineTo(808, 612); ctx.stroke(); ctx.setLineDash([]);

  var excerpt = (state.mood === "lonely"
    ? "今晚有点孤独也没关系。不想说话的时候就安静坐一会儿，圣诞树的小灯暖着，热可可还冒着热气，我陪你慢慢等冬天变暖。"
    : "今年辛苦啦。能走到今晚，你已经做得很棒了。把方案、委屈和那些催你的消息先交给雪夜，今晚好好吃饭、好好睡觉，理直气壮地休息。");
  ctx.fillStyle = "#3B2A20"; ctx.font = "27px 'KaiTi','Microsoft YaHei',serif";
  wrapText(ctx, excerpt, 94, 666, 712, 43, 4);

  // fortune box
  ctx.fillStyle = "#FFE5A3"; roundRect(ctx, 88, 838, 724, 156, 20); ctx.fill();
  ctx.strokeStyle = "#D8A344"; ctx.lineWidth = 3; roundRect(ctx, 88, 838, 724, 156, 20); ctx.stroke();
  ctx.fillStyle = "#8B4325"; ctx.font = "bold 21px 'Microsoft YaHei', sans-serif";
  ctx.fillText("今晚带走的平安夜签", 116, 882);
  ctx.fillStyle = "#79291F"; ctx.font = "bold 34px 'KaiTi','Microsoft YaHei',serif";
  wrapText(ctx, L.fortune, 116, 934, 668, 42, 2);

  ctx.fillStyle = "#7C3528"; ctx.font = "bold 26px 'KaiTi','Microsoft YaHei',serif";
  ctx.textAlign = "right"; ctx.fillText("—— " + L.sign, 808, 1074);

  // footer
  ctx.textAlign = "center"; ctx.fillStyle = "#FFE7B0"; ctx.font = "bold 24px 'Microsoft YaHei', sans-serif";
  ctx.fillText("平安夜小狗陪伴计划  ·  12.24", 450, 1172);

  var url = cardCanvas.toDataURL("image/png");
  state.cardDataURL = url;
  state.cardStats = computeCanvasStats(ctx, W, H);
  return url;
}
function computeCanvasStats(ctx, W, H){
  var data = ctx.getImageData(0, 0, W, H).data;
  var sum = 0, sumSq = 0, n = 0, distinct = {};
  for (var y = 0; y < H; y += 12) {
    for (var x = 0; x < W; x += 12) {
      var i = (y * W + x) * 4;
      var lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      sum += lum; sumSq += lum * lum; n++;
      var key = (data[i] >> 4) + "," + (data[i + 1] >> 4) + "," + (data[i + 2] >> 4);
      distinct[key] = 1;
    }
  }
  var mean = sum / n;
  var std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  return { mean: +mean.toFixed(2), std: +std.toFixed(2), buckets: Object.keys(distinct).length, bytes: state.cardDataURL.length };
}
function fitCardImage(){
  if (!state.modalOpen) return;
  var box = $("cardPreviewBox"), img = $("cardImg");
  var bw = Math.max(60, box.clientWidth - 16), bh = Math.max(60, box.clientHeight - 16);
  var ratio = 3 / 4;
  var w = bw, h = w / ratio;
  if (h > bh) { h = bh; w = h * ratio; }
  img.style.width = Math.floor(w) + "px";
  img.style.height = Math.floor(h) + "px";
}
function openCardModal(){
  ensureAudio();
  var url = generateCard();
  $("cardImg").setAttribute("src", url);


  state.modalOpen = true;
  $("cardModal").classList.add("show");
  fitCardImage();
  emitSfx("card");
}
function closeCardModal(silent){
  state.modalOpen = false;
  $("cardModal").classList.remove("show");
  if (!silent) emitSfx("tap");
}

/* ================= Toast ================= */
var toastTimer = null;
function showToast(msg){
  var t = $("toast"); t.textContent = msg; t.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function(){ t.classList.remove("show"); }, 1800);
}

/* ================= Main loop ================= */
function tick(dt){
  state.clock += dt;
  state.recT += dt;
  drawSnowAndParticles(dt);
  updateHold();
  tickEnvelope(dt);
  tickBGM(dt);
  // Gentle deterministic bob for dogs & glow
  var bob = Math.sin(state.clock * 2.5) * 3;
  var rot = Math.sin(state.clock * 1.7) * 1.6;
  var ld = $("lightDogImg");
  if (state.stage === "lights") ld.style.transform = "translateY(" + bob.toFixed(2) + "px) rotate(" + rot.toFixed(2) + "deg)";
  var aura = $("treeGlowAura");
  if (aura) aura.setAttribute("opacity", (0.25 + litCount() * 0.11 + Math.sin(state.clock * 2.2) * 0.04).toFixed(3));
  if (state.veilT > 0) {
    state.veilT = Math.max(0, state.veilT - dt);
    var p = state.veilT / state.veilDur;
    $("lightVeil").style.opacity = (Math.sin(p * Math.PI) * 0.75).toFixed(3);
  } else {
    $("lightVeil").style.opacity = "0";
  }
}
var lastRAF = 0;
function rafLoop(ts){
  requestAnimationFrame(rafLoop);
  if (state.manual) { lastRAF = ts; return; }
  var dt = lastRAF ? Math.min(0.05, (ts - lastRAF) / 1000) : 1 / 60;
  lastRAF = ts;
  tick(dt || 1 / 60);
}

/* ================= Keyboard ================= */
function onKeyDown(e){
  var code = e.code || e.key;
  if (code === "KeyM" || e.key === "m" || e.key === "M") {
    e.preventDefault(); setMuted(!state.muted); void dy.saveArchive(JSON.stringify({ muted: state.muted })); return;
  }
  if (code === "Escape") {
    e.preventDefault();
    if (state.modalOpen) closeCardModal();
    else if (state.stage === "letter" && !state.letterOpen) { goStage("worry"); }
    else if (state.stage === "letter") goStage("worry");
    else if (state.stage === "worry") goStage("lights");
    else if (state.stage === "lights") { state.dog = null; goStage("select"); }
    return;
  }
  if (state.modalOpen) {
    if (code === "Enter" || code === "Space") { e.preventDefault(); $("downloadCardBtn").click(); }
    return;
  }
  ensureAudio();
  if (state.stage === "select") {
    if (code === "Digit1") { e.preventDefault(); pickDog("bai"); }
    else if (code === "Digit2") { e.preventDefault(); pickDog("jin"); }
    else if (code === "Enter" || code === "Space") { e.preventDefault(); startGame(); }
  } else if (state.stage === "lights") {
    if (code && code.indexOf("Digit") === 0) {
      var n = +code.slice(5);
      if (n >= 1 && n <= 5) { e.preventDefault(); lightSegment(n - 1); }
    } else if (code === "Space") {
      e.preventDefault();
      for (var i = 0; i < 5; i++) { if (!state.lights[i]) { lightSegment(i); return; } }
    } else if (code === "ArrowLeft" || code === "ArrowUp") { e.preventDefault(); chooseMood("lonely"); }
    else if (code === "ArrowRight" || code === "ArrowDown") { e.preventDefault(); chooseMood("tired"); }
    else if (code === "Enter") {
      e.preventDefault();
      if (!$("toWorryBtn").disabled) goStage("worry");
    }
  } else if (state.stage === "worry") {
    if (code && code.indexOf("Digit") === 0) {
      var m = +code.slice(5);
      if (m >= 1 && m <= 5) { e.preventDefault(); removeWorry(m - 1); }
    } else if (code === "Space") {
      e.preventDefault();
      for (var j = 0; j < WORRIES.length; j++) { if (state.removed.indexOf(j) === -1) { removeWorry(j); break; } }
    } else if (code === "Enter") {
      e.preventDefault();
      if (!$("toLetterBtn").disabled) goStage("letter");
    }
  } else if (state.stage === "letter") {
    if (!state.letterOpen && (code === "Enter" || code === "Space")) { e.preventDefault(); openLetterNow(); }
    else if (code === "Enter" || code === "Space") { e.preventDefault(); openCardModal(); }
  }
}

/* ================= Events ================= */
function bindEvents(){
  $("pickBai").addEventListener("click", function(e){ ensureAudio(); pickDog("bai", true); if (e.detail > 0) this.blur(); });
  $("pickJin").addEventListener("click", function(e){ ensureAudio(); pickDog("jin", true); if (e.detail > 0) this.blur(); });
  $("startBtn").addEventListener("click", function(){ startGame(); this.blur(); });
  $("muteBtn").addEventListener("click", function(){ setMuted(!state.muted); void dy.saveArchive(JSON.stringify({ muted: state.muted })); this.blur(); });
  var lamps = document.querySelectorAll(".lamp-strand");
  for (var i = 0; i < lamps.length; i++) {
    (function(el, idx){
      el.addEventListener("click", function(e){ ensureAudio(); lightSegment(idx); if (e.detail > 0) el.blur(); });
    })(lamps[i], i);
  }
  $("moodLonely").addEventListener("click", function(){ ensureAudio(); chooseMood("lonely"); this.blur(); });
  $("moodTired").addEventListener("click", function(){ ensureAudio(); chooseMood("tired"); this.blur(); });
  $("toWorryBtn").addEventListener("click", function(){ if (!this.disabled) { emitSfx("tap"); goStage("worry"); } this.blur(); });
  $("toLetterBtn").addEventListener("click", function(){ if (!this.disabled) { emitSfx("tap"); goStage("letter"); } this.blur(); });
  $("envelopeIntro").addEventListener("click", function(){ openLetterNow(); });
  $("envelopeIntro").addEventListener("keydown", function(e){ if (e.code === "Enter" || e.code === "Space") { e.preventDefault(); openLetterNow(); } });
  $("openCardBtn").addEventListener("click", function(){ openCardModal(); this.blur(); });
  $("replayBtn").addEventListener("click", function(){ restartSameDog(); this.blur(); });
  $("switchDogBtn").addEventListener("click", function(){ switchDog(); this.blur(); });
  $("closeCardBtn").addEventListener("click", function(){ closeCardModal(); this.blur(); });
  $("backLetterBtn").addEventListener("click", function(){ closeCardModal(); this.blur(); });
  $("downloadCardBtn").addEventListener("click", function(){
    showToast("正在下载；若没有反应可长按图片或截图保存");
  });
  $("cardModal").addEventListener("click", function(e){ if (e.target === this) closeCardModal(); });
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("pointerdown", function(e){
    ensureAudio();
    if (e.target.closest("button, .dog-card")) spawnRipple(e.clientX, e.clientY);
  }, { passive: true });
  window.addEventListener("resize", function(){ resizeCanvases(); });
}

function snapshot(){
  return {
    ready: state.ready, stage: state.stage, dog: state.dog, mood: state.mood,
    lights: state.lights.slice(), litCount: litCount(), removed: state.removed.slice(), removedCount: removedCount(),
    removedLabels: state.removed.map(function(i){ return WORRIES[i].short; }),
    letterOpen: state.letterOpen, modalOpen: state.modalOpen, muted: state.muted, silent: state.silent, manual: state.manual,
    letterText: state.letterData ? state.letterData.fullText : "",
    letterFields: state.letterData || null,
    fortune: $("fortuneText").textContent,
    cardDataURLLen: state.cardDataURL.length,
    cardStats: state.cardStats,
    sfxCount: state.sfxLog.length,
    clock: +state.clock.toFixed(3)
  };
}

function boot(){
  buildLampBulbs();
  buildWorries();
  initFlakes();
  resizeCanvases();
  bindEvents();
  var keys = Object.keys(SPRITES), done = 0;
  keys.forEach(function(k){
    var im = new Image();
    im.onload = function(){ done++; if (done === keys.length) { state.ready = true; } };
    im.onerror = function(){ done++; if (done === keys.length) { state.ready = true; } };
    im.src = SPRITES[k];
    preloaded[k] = im;
  });
  // Ensure all images marked loaded even in synchronous cached contexts
  state.ready = true;
  refreshSelectUI();
  requestAnimationFrame(rafLoop);
}

addEventListener("pagehide", () => audio.ctx?.close());
dy.loadArchive().then(result => {
  if (result.ok && result.exist && JSON.parse(result.archive)?.muted === true) setMuted(true);
});
boot();
})();
