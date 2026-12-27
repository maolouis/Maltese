import {createMatch} from './match.js';
// 《小狗CS：小鸡毛VS小白》详情页核心：大厅选角 + 3v3 回合对战 + 1P/3P 视角 + HUD
import {
  CylinderGeometry, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial, MeshLambertMaterial, SphereGeometry, TorusGeometry, Vector3,
} from 'three';
import { createArena } from './arena.js';
import { createEffects } from './effects.js';
import { createDog } from './dog-model.js';
import { createFpRig } from './fp-rig.js';
import { SKINS, getSkin, isSkinUnlocked, defaultSkinFor, skinsForFaction } from './skins.js';
import { computeDetailLayout, placeOverlayButtons } from './detail-layout.js';
import { choices,drawLobbyHud } from './detail-hud-lobby.js';
import { drawBattleHud, drawOverlayHud } from './detail-hud-battle.js';

const FIRE_CD = 0.13;
const RELOAD_TIME = 1.55;
const MAG_SIZE = 30;
const ROUND_TIME = 60;
const INTRO_TIME = 1.6;
const MOVE_SPEED = 5.4;
const JUMP_V = 5.4;
const GRAVITY = 14;
const BULLET_SPEED = 34;
const HIT_R = 0.56;
const HEAD_Y = 1.16;
const TOP_Y = 1.72;
const ENEMY_HP = 60;
const PLAYER_HP = 100;
const ALLY_HP = 60;
const AIM_CONE = 0.19;
const NAMES = { CT: ['小鸡毛', '阿黄', '豆豆'], T: ['小白', '毛毛', '球球'] };
const tmpV = new Vector3();
const tmpV2 = new Vector3();

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function wrapAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function createGame(shared, engine) {
  const archive = shared.archive;
  const Sound = shared.sound;
  const camera = engine.camera;
  camera.rotation.order = 'YXZ';

  // ============================================================ 3D 舞台
  const arena = createArena(true);
  let mode=0, settings=false;
  const match=createMatch(arena,archive,collectUnlocks,endRound,f=>{
    resetFighterForRound(f);f.ai.path=null;
    if(f===player){spectating=false;spectateAlly=null;clearPointers();}
  });
  const effects = createEffects();
  const fightersGroup = new Group();
  const showBubbles = [];
  const showcase = buildShowcase();
  // 大厅展示台专用灯光（arena.group 隐藏时场景内无灯，需独立补光，随 lobbyLights.visible 切换）
  const lobbyLights = new Group();
  {
    const hemi = new HemisphereLight(0xfff8ec, 0xffd9b0, 1.25);
    hemi.position.set(0, 10, 0);
    const key = new DirectionalLight(0xfff1d0, 1.7);
    key.position.set(3.5, 6, 5);
    const rim = new DirectionalLight(0xbfe6ff, 0.7);
    rim.position.set(-4, 3.5, -3);
    lobbyLights.add(hemi, key, rim);
  }
  lobbyLights.visible = false;
  const gameGroups = [arena.group, effects.group, fightersGroup, showcase.group, lobbyLights];
  arena.group.visible = false;
  effects.group.visible = false;
  fightersGroup.visible = false;
  showcase.group.visible = false;

  function buildShowcase() {
    const group = new Group();
    const geos = [];
    const mats = [];
    const lam = (c) => { const m = new MeshLambertMaterial({ color: c }); mats.push(m); return m; };
    const bas = (c, o) => { const m = new MeshBasicMaterial({ color: c, transparent: o !== undefined && o < 1, opacity: o === undefined ? 1 : o }); mats.push(m); return m; };
    const add = (geo, mat, x, y, z, rx, ry, rz) => { geos.push(geo); const m = new Mesh(geo, mat); m.position.set(x, y, z); if (rx || ry || rz) m.rotation.set(rx || 0, ry || 0, rz || 0); group.add(m); return m; };
    add(new CylinderGeometry(1.22, 1.38, 0.2, 30), lam(0xffd76a), 0, 0.1, 0);
    add(new CylinderGeometry(1.08, 1.2, 0.12, 30), lam(0x66c8ff), 0, 0.25, 0);
    add(new CylinderGeometry(1.02, 1.06, 0.06, 30), lam(0xfff8e8), 0, 0.33, 0);
    const ring = add(new TorusGeometry(1.42, 0.045, 8, 44), bas(0xffffff, 0.85), 0, 0.05, 0, Math.PI / 2);
    ring.userData.dynamic = true;
    // 漂浮小泡泡（动态上下浮动）
    const bubbleMat = [bas(0xffffff, 0.75), bas(0xbde9ff, 0.8), bas(0xfff0a8, 0.85)];
    const bubbleGeo = new SphereGeometry(0.12, 10, 8);
    for (let i = 0; i < 6; i++) {
      geos.push(bubbleGeo);
      const m = new Mesh(bubbleGeo, bubbleMat[i % 3]);
      const a = i / 6 * Math.PI * 2 + 0.4;
      const rr = 1.2 + (i % 2) * 0.42;
      m.userData.base = { x: Math.cos(a) * rr, y: 0.95 + i * 0.22, z: -1.2 + Math.sin(a) * rr * 0.4, ph: i * 1.1, s: 0.7 + (i % 3) * 0.35 };
      m.scale.setScalar(m.userData.base.s);
      group.add(m);
      showBubbles.push(m);
    }
    return {
      group: group,
      dispose: () => {
        for (const g of geos) g.dispose();
        for (const m of mats) m.dispose();
      },
    };
  }

  // ============================================================ 运行状态
  let L = computeDetailLayout(engine);
  let screen = engine, scale = 1;
  function orient() {
    const battle = state !== 'lobby';
    const {width:w,height:h,box:b} = engine;
    const rotate = engine.rotated = battle && w < h;
    const bounds = rotate ? {left:b.top,right:b.bottom,top:w-b.right,bottom:w-b.left} : b;
    scale = battle ? Math.max(440/(bounds.bottom-bounds.top),780/(bounds.right-bounds.left)) : 1;
    const box = {};
    for (const k of ['left','right','top','bottom']) box[k]=bounds[k]*scale;
    screen = battle ? {width:(rotate?h:w)*scale,height:(rotate?w:h)*scale,box} : engine;
    camera.aspect=screen.width/screen.height;
    camera.updateProjectionMatrix();
    L=computeDetailLayout(screen);
  }
  let state = 'lobby';
  let viewMode = '3P';
  let pausedFrom = 'playing';
  let pausedByUser = false;
  let spectating = false;
  let spectateAlly = null;
  let aimAssistActive = false;
  let aimTarget = null;
  let firePulse = 0;
  let hurtFlash = 0;
  let orbitA = 0.6;
  let lobbyCheer = 0;
  let lobbyHint = '';
  let lobbyHintT = 0;
  let lobbyPressedKey = null;
  let lobbyPressId = null;
  let lobbyModel = { faction: archive.state.selectedFaction, items: [] };
  let hintWasActive = false;
  let overlayBtns = [];
  let overlayPanel = null;
  let overlayPress = null;
  let nextUnlockText = '';
  let pendingUnlocks = [];
  let lastAiSfxAt = -1;
  let simTime = 0;
  let fighters = [];
  let player = null;
  let fpRig = null;
  let showRig = null;
  const showRigCache = {};
  const run = { score: 0, kills: 0, streak: 0, round: 0, prevBest: 0 };
  const roundInfo = { timeLeft: ROUND_TIME, introT: INTRO_TIME, result: null, overT: 0 };
  const aliveCount = { CT: 3, T: 3 };
  const bullets = [];
  const popups = [];
  const pressedBtns = new Set();
  const joyVec = { x: 0, y: 0, active: false };
  const input = { joyId: null, lookId: null, fireId: null, firing: false, lookDX: 0, lookDY: 0, lookLastX: 0, lookLastY: 0, btnIds: {} };

  function enemyTeam() { return player && player.team === 'T' ? 'CT' : 'T'; }
  function teamOf(fac) { return fac === 'T' ? 'T' : 'CT'; }

  // ============================================================ 实体与回合
  function makeFighter(team, slot, isPlayer, skinId) {
    const rig = createDog(skinId, team);
    rig.root.visible = false;
    fightersGroup.add(rig.root);
    const f = {
      team, slot, isPlayer, skinId, name: NAMES[team][slot], rig,
      x: 0, z: 0, yaw: 0, pitch: 0, feetY: 0, vy: 0, grounded: true,
      hp: 100, maxHp: 100, alive: true, mag: MAG_SIZE, fireCd: 0, reloadT: 0,
      kick: 0, phase: 0, moving: 0, dizzy: 0, hitFlash: 0, deadT: 0, celebrate: 0, turnSm: 0, radius: .85,
      ai: {
        mode: 'roam', target: null, los: false, dist: 99, coverPoint: null, thinkT: 0, strafeDir: 1, strafeT: 1,
        burstLeft: 3, burstGapT: 0.4, reactT: 0, dodgeT: 0, dodgeSign: 1, stuckT: 0,
      },
    };
    fighters.push(f);
    return f;
  }

  function buildRoster() {
    // 清理旧 rig
    for (const f of fighters) {
      fightersGroup.remove(f.rig.root);f.rig.dispose();
    }
    fighters = [];
    player = null;
    const a = archive.state;
    const pf = teamOf(a.selectedFaction);
    const ef = pf === 'CT' ? 'T' : 'CT';
    const pSkin = getSkin(a.selectedSkin);
    const playerSkinId = (pSkin.faction === 'ANY' || pSkin.faction === pf) && isSkinUnlocked(pSkin, a) ? pSkin.id : defaultSkinFor(pf);
    const defP = defaultSkinFor(pf);
    const defE = defaultSkinFor(ef);
    // 玩家方第 3 只：若该阵营的自选皮肤不是默认且已解锁，则穿上展示
    let alt = pf === 'CT' ? a.selectedCT : a.selectedT;
    if (!alt || alt === defP || !isSkinUnlocked(getSkin(alt), a)) {
      const unlockedAny = skinsForFaction(pf).filter((s) => s.faction === 'ANY' && isSkinUnlocked(s, a));
      alt = unlockedAny.length ? unlockedAny[0].id : defP;
    }
    const pSkins = [playerSkinId, defP, alt];
    const eSkins = [defE, defE, defE];
    const playerSlot = 0;
    for (let i = 0; i < 3; i++) {
      const f = makeFighter(pf, i, i === playerSlot, pSkins[i]);
      if (i === playerSlot) player = f;
    }
    for (let i = 0; i < 3; i++) makeFighter(ef, i, false, eSkins[i]);
    // fp 视角小爪
    if (fpRig) { camera.remove(fpRig); }
    fpRig = createFpRig(playerSkinId,pf);
    fpRig.visible = false;
    camera.add(fpRig);
  }

  function resetFighterForRound(f) {
    const sp = arena.spawns[f.team][f.slot];
    f.x = sp.x; f.z = sp.z; f.yaw = sp.yaw;
    if(!f.alive){
      for(let i=0;i<100;i++){
        const r=.09*i,x=sp.x+Math.sin(i*2.4)*r,z=sp.z+Math.cos(i*2.4)*r;
        if(Math.abs(x)<11&&Math.abs(z)<15&&!blockedSolid(x,z,.86)&&!fighters.some(h=>h.alive&&Math.hypot(h.x-x,h.z-z)<1.85)){
          f.x=x;f.z=z;break;
        }
      }
    }
    f.feetY = arena.heightAt(sp.x, sp.z); f.vy = 0; f.grounded = true;
    f.hp = f.isPlayer ? PLAYER_HP : f.team === player.team ? ALLY_HP : ENEMY_HP;
    f.maxHp = f.hp;
    f.alive = true; f.mag = MAG_SIZE; f.fireCd = 0; f.reloadT = 0; f.kick = 0; f.phase = 0; f.moving = 0;
    f.dizzy = 0; f.hitFlash = 0; f.deadT = 0; f.celebrate = 0; f.turnSm = 0;
    f.pitch = f.isPlayer ? (viewMode === '1P' ? 0.02 : -0.038) : 0;
    const ai = f.ai;
    ai.mode = 'roam'; ai.target = null; ai.los = false; ai.coverPoint = null; ai.thinkT = 0;
    ai.strafeDir = Math.random() < 0.5 ? -1 : 1; ai.strafeT = 0.8 + Math.random();
    ai.burstLeft = 3; ai.burstGapT = 0.5 + Math.random() * 0.5; ai.reactT = 0; ai.dodgeT = 0; ai.stuckT = 0;
    f.rig.root.visible = true;
    f.rig.root.scale.setScalar(1);
    f.rig.root.rotation.x = 0;
    f.rig.root.position.set(f.x, f.feetY, f.z);
    f.rig.orient(f.yaw,camera.position);
    f.rig.update({ time: 0, moving: 0, phase: 0 });
  }

  function startRun() {
    run.score = 0; run.kills = 0; run.streak = 0; run.round = 0;
    run.prevBest = archive.state.bestScore;
    pendingUnlocks = [];
    popups.length = 0;
    buildRoster();
    startRound(1);
  }

  function startRound(n) {
    pendingUnlocks=[];run.round = n;
    roundInfo.timeLeft = ROUND_TIME;
    roundInfo.introT = INTRO_TIME;
    roundInfo.result = null;
    roundInfo.overT = 0;
    for (const b of bullets) effects.releaseBullet(b.fx);
    bullets.length = 0;
    effects.clear();
    popups.length = 0;
    for (const f of fighters) resetFighterForRound(f);
    match.start(mode,fighters,player,roundInfo,n);
    separate();recomputeAlive();
    spectating = false; spectateAlly = null;
    aimAssistActive = false; aimTarget = null; firePulse = 0; hurtFlash = 0;
    clearPointers();
    pressedBtns.clear();
    state = 'intro'; orient();
    pausedByUser = false;
    arena.group.visible = true;
    effects.group.visible = true;
    fightersGroup.visible = true;
    showcase.group.visible = false;
    lobbyLights.visible = false;
    engine.scene.background.set(0xa6e2ff);
    orbitA = 0.6;
    if (player && !player.alive) { /* never */ }
    updateCamera(1, true);
    hud(true);
  }

  function recomputeAlive() {
    aliveCount.CT = 0; aliveCount.T = 0;
    for (const f of fighters) if (f.alive) aliveCount[f.team]++;
  }

  function findAliveAlly() {
    for (const f of fighters) {
      if (f.alive && f.team === player.team && f !== player) return f;
    }
    return null;
  }

  // ============================================================ 大厅
  function shortProgress(sk, a) {
    return sk.unlockText+' '+(a[sk.unlockKey]||0)+'/'+sk.unlockNeed;
  }

  function refreshLobbyModel() {
    const a = archive.state;
    const fac = teamOf(a.selectedFaction);
    const def = defaultSkinFor(fac);
    const others = skinsForFaction(fac).filter((s) => s.id !== def);
    const list = [getSkin(def)].concat(others);
    const otherDef = getSkin(fac === 'CT' ? 't_default' : 'ct_default');
    const items = [];
    for (const sk of list) {
      const unlocked = isSkinUnlocked(sk, a);
      items.push({
        skin: sk, unlocked: unlocked, allowed: true, selected: unlocked && a.selectedSkin === sk.id,
        progress: unlocked ? '已解锁' : shortProgress(sk, a),
      });
    }
    items.push({ skin: otherDef, unlocked: false, allowed: false, selected: false, progress: otherDef.tag + ' 阵营' });
    lobbyModel = { faction: fac, items: items };
  }

  function showLobbyHint(text) {
    lobbyHint = text;
    lobbyHintT = 2.8;
  }

  function ensureShowRig() {
    if (showRig) showcase.group.remove(showRig.root);
    const id = archive.state.selectedSkin;
    const key=id+archive.state.selectedFaction;
    if (!showRigCache[key]) showRigCache[key] = createDog(id, archive.state.selectedFaction);
    showRig = showRigCache[key];
    showRig.root.position.set(0, 0.36, 0);
    showRig.root.rotation.set(0, 0.35, 0);
    showRig.root.scale.setScalar(1);
    showRig.root.visible = true;
    showcase.group.add(showRig.root);
    lobbyCheer = 1;
  }

  function enterLobby() {
    state = 'lobby'; orient();
    pausedByUser = false;
    for (const b of bullets) effects.releaseBullet(b.fx);
    bullets.length = 0;
    effects.clear();
    popups.length = 0;
    arena.group.visible = false;
    effects.group.visible = false;
    fightersGroup.visible = false;
    showcase.group.visible = true;
    lobbyLights.visible = true;
    if (fpRig) fpRig.visible = false;
    engine.scene.background.set(0x9fdcff);
    clearPointers();
    pressedBtns.clear();
    overlayBtns = []; overlayPanel = null;
    refreshLobbyModel();
    ensureShowRig();
    frameShowcase();
    settings=false;lobbyHint = '';
    lobbyHintT = 3.2;
    hud(true);
  }

  function frameShowcase() {
    const pv = L.lobby.preview;
    const h = screen.height;
    const dogPx = Math.max(40, Math.min(188, pv.h * .91));
    const fov = 34;
    const wuPerPx = 1.78 / dogPx;
    const D = wuPerPx * h / (2 * Math.tan(fov * Math.PI / 360));
    const targetY = 1.2 - (h / 2 - (pv.cy - 2)) * wuPerPx;
    camera.fov = fov;
    camera.updateProjectionMatrix();
    camera.position.set(0, 1.55, D);
    camera.lookAt(0, targetY, 0);
  }

  // ============================================================ 物理与几何工具
  function blockedSolid(x, z, r) {
    for (const c of arena.colliders) {
      if (Math.abs(x - c.x) < c.hx + r && Math.abs(z - c.z) < c.hz + r) return true;
    }
    return false;
  }

  function slide(e,dx,dz){
    const b=arena.bounds, x=clamp(e.x+dx,b.minX,b.maxX),z=clamp(e.z+dz,b.minZ,b.maxZ);
    if(!blockedSolid(x,e.z,e.radius))e.x=x;
    if(!blockedSolid(e.x,z,e.radius))e.z=z;
  }
  function separate(){
    const live=fighters.filter(f=>f.alive);
    for(const f of live)for(const c of arena.colliders){
      const x=f.x-c.x,z=f.z-c.z,px=c.hx+f.radius-Math.abs(x),pz=c.hz+f.radius-Math.abs(z);
      if(px>0&&pz>0){
        if(px<pz)f.x+=Math.sign(x||1)*(px+.001);
        else f.z+=Math.sign(z||1)*(pz+.001);
      }
    }
    for(let n=0;n<24;n++){
      let moved=false;
      for(let i=0;i<live.length;i++)for(let j=i+1;j<live.length;j++){
        const a=live[i],b=live[j],x=a.x-b.x,z=a.z-b.z,d=Math.hypot(x,z);
        if(d>=1.7)continue;
        const k=(1.702-d)*.5,dx=d?x*k/d:k,dz=d?z*k/d:0;
        slide(a,dx,dz);slide(b,-dx,-dz);moved=true;
      }
      if(!moved)break;
    }
  }

  function moveEntity(e, dx, dz, dt) {
    slide(e,dx,dz);
    const gh = arena.heightAt(e.x, e.z);
    if (e.grounded) {
      if (gh > e.feetY) e.feetY = gh;
      else if (gh < e.feetY - 0.14) { e.grounded = false; e.vy = 0; }
      else e.feetY = gh;
    }
    if (!e.grounded) {
      e.vy -= GRAVITY * dt;
      e.feetY += e.vy * dt;
      if (e.feetY <= gh) { e.feetY = gh; e.vy = 0; e.grounded = true; }
    }
  }

  function verticalOnly(e, dt) {
    const gh = arena.heightAt(e.x, e.z);
    if (e.grounded) {
      if (gh < e.feetY - 0.14) { e.grounded = false; e.vy = 0; }
      else e.feetY = gh;
    }
    if (!e.grounded) {
      e.vy -= GRAVITY * dt;
      e.feetY += e.vy * dt;
      if (e.feetY <= gh) { e.feetY = gh; e.vy = 0; e.grounded = true; }
    }
  }

  // 视线检测：返回 0..1 处首个遮挡距离（无遮挡返回 dist）
  function rayBlocked(x1, y1, z1, x2, y2, z2) {
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.001) return false;
    const steps = Math.max(2, Math.ceil(dist / 0.16));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const px = x1 + dx * t, py = y1 + dy * t, pz = z1 + dz * t;
      for (const c of arena.colliders) {
        if (px > c.x - c.hx && px < c.x + c.hx && pz > c.z - c.hz && pz < c.z + c.hz && py < c.h) return true;
      }
    }
    return false;
  }

  function hasLOS(x1, y1, z1, x2, y2, z2) {
    return !rayBlocked(x1, y1, z1, x2, y2, z2);
  }

  function muzzleOf(f) {
    return {x:f.x+Math.sin(f.yaw)*.43,y:f.feetY+1.04,z:f.z+Math.cos(f.yaw)*.43};
  }

  function spawnBullet(owner, m, tx, ty, tz, dmg, headDmg) {
    if(mode===3){dmg+=5*(owner.level-1);headDmg+=7*(owner.level-1);}
    let dx = tx - m.x, dy = ty - m.y, dz = tz - m.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    dx /= len; dy /= len; dz /= len;
    const fx = effects.acquireBullet(owner.team);
    effects.placeBullet(fx, m.x, m.y, m.z, 1);
    bullets.push({
      x: m.x, y: m.y, z: m.z,
      vx: dx * BULLET_SPEED, vy: dy * BULLET_SPEED, vz: dz * BULLET_SPEED,
      dmg: dmg, headDmg: headDmg, team: owner.team, owner: owner, life: 1.9, fx: fx,
    });
  }

  // ============================================================ 计分 / 伤害 / 回合结算
  function collectUnlocks(list) {
    if (!list || !list.length) return;
    for (const sk of list) {
      if (!pendingUnlocks.some((s) => s.id === sk.id)) pendingUnlocks.push(sk);
    }
  }

  function pushPopup(x, y, z, text, color) {
    popups.push({ x: x, y: y, z: z, text: text, color: color || '#ffe27a', t: 1.05, sx: -1, sy: -1 });
  }

  function getDiff() {
    const r = Math.max(1, run.round);
    return {
      burstGap: Math.max(0.55, 1.25 - 0.085 * (r - 1)),
      aimSpeed: Math.min(4.6, 2.4 + 0.26 * (r - 1)),
      err: Math.max(0.035, 0.105 - 0.011 * (r - 1)),
      react: Math.max(0.25, 0.72 - 0.055 * (r - 1)),
    };
  }

  function computeNextUnlockText() {
    const a = archive.state;
    for (const sk of SKINS) {
      if (sk.faction !== 'ANY' || isSkinUnlocked(sk, a)) continue;
      let cur = Number(a[sk.unlockKey]) || 0;
      return '下一款 · '+sk.name+'   '+shortProgress(sk,a);
    }
    return '全部皮肤已解锁，冲刺更高分吧！';
  }

  function startReload(f) {
    if (f.reloadT > 0 || f.mag >= MAG_SIZE || !f.alive) return;
    f.reloadT = RELOAD_TIME;
    if (f === player) Sound.play('reload_click');
  }

  function tryJump(f) {
    if (!f.alive || !f.grounded) return;
    f.vy = JUMP_V;
    f.grounded = false;
    if (f === player) Sound.play('jump');
  }

  function applyDamage(target, dmg, attacker, head, hx, hy, hz) {
    if (!target.alive || state !== 'playing') return;
    target.hp -= dmg;
    target.hitFlash = 0.26;
    target.dizzy = Math.max(target.dizzy, 0.5);
    const attackerIsPlayer = attacker === player;
    if (target === player) {
      hurtFlash = 1;
      Sound.play(head ? 'headshot_ding' : 'hit_pop');
    } else if (attackerIsPlayer) {
      Sound.play(head ? 'headshot_ding' : 'hit_pop');
    }
    effects.burst(hx, hy, hz, target.team === 'CT' ? 'blue' : 'pink', head ? 7 : 5, head ? 2.8 : 2.2);
    if (!target.isPlayer && target.alive) {
      target.ai.dodgeT = 0.85;
      target.ai.stuckT = 0;
      if (attacker) target.ai.dodgeSign = Math.random() < 0.5 ? -1 : 1;
    }
    if (target.hp <= 0) killFighter(target, attacker, head, hx, hy, hz);
  }

  function killFighter(target, attacker, head) {
    if (!target.alive) return;
    target.alive = false;
    target.hp = 0;
    target.deadT = 0;
    target.dizzy = 1;
    target.reloadT = 0;
    target.celebrate = 0;
    effects.pop(target.x, target.feetY + 1.1, target.z, target.team === 'CT' ? 'blue' : 'pink');
    if (attacker === player && target.team !== player.team) {
      run.kills++;
      const gain = 10 + (head ? 5 : 0);
      run.score += gain;
      pushPopup(target.x, target.feetY + 2.05, target.z, '+' + gain + (head ? ' 爆头淘汰!' : ' 淘汰!'), head ? '#ffd23f' : '#ffffff');
      if (head) {Sound.play('headshot_ding');collectUnlocks(archive.updateMax({heads:archive.state.heads+1}));}
      collectUnlocks(archive.addKills(1));
      collectUnlocks(archive.updateMax({ bestKills: run.kills, bestScore: run.score }));
    }
    recomputeAlive();
    if (target === player) {
      const ally = findAliveAlly();
      if (ally) {
        spectating = true;
        spectateAlly = ally;
        pushPopup(target.x, target.feetY + 2.2, target.z, '你被淘汰了 · 观战队友', '#ff9aa2');
      }
    }
    match.kill(target,attacker);
  }

  function endRound(win, reason) {
    if (state !== 'playing' && state !== 'intro') return;
    state = 'roundOver';
    roundInfo.overT = 0;
    pausedByUser = false;
    clearPointers();
    pressedBtns.clear();
    const timeLeft = Math.max(0, roundInfo.timeLeft);
    const bonus = { round: 0, time: 0, streak: 0 };
    let beatBest = false;
    if (win) {
      run.streak++;
      bonus.round = 30;
      bonus.time = Math.floor(timeLeft);
      bonus.streak = Math.min(run.streak, 5) * 5;
      run.score += bonus.round + bonus.time + bonus.streak;
      beatBest = run.score > run.prevBest;
      collectUnlocks(archive.updateMax({ bestScore: run.score, bestKills: run.kills }));
      collectUnlocks(archive.addWin(1));
      collectUnlocks(archive.setBestStreak(run.streak));
      Sound.play('round_win');
      for (const f of fighters) if (f.alive && f.team === player.team) f.celebrate = 1;
      effects.firework(player.x, player.feetY + 3.0, player.z, player.team);
      effects.firework(arena.siteA.x, 3.4, arena.siteA.z, 'CT');
      effects.firework(arena.siteB.x, 3.4, arena.siteB.z, 'T');
    } else {
      beatBest = run.score > run.prevBest;
      collectUnlocks(archive.updateMax({ bestScore: run.score, bestKills: run.kills }));
      Sound.play('round_lose');
      run.streak = 0;
    }
    nextUnlockText = computeNextUnlockText();
    roundInfo.result = {
      win: win, reason: reason, bonus: bonus,
      unlocked: pendingUnlocks.slice(), newBest: beatBest && run.score > 0,
    };
    orbitA = Math.atan2(camera.position.x - player.x, camera.position.z - player.z);
    setupOverlay();
    hud(true);
  }

  function setupOverlay() {
    const box = screen.box;
    const bh = box.bottom - box.top;
    const by = box.top;
    if (state === 'paused') {
      const contentH = 106;
      const panelH = contentH + 88 + 10 + 88 + 12;
      const top = by + Math.max(2, (bh - panelH) / 2);
      const b1y = top + contentH;
      const b2y = b1y + 98;
      overlayBtns = placeOverlayButtons(screen, [
        { key: 'resume', label: '继续对战', preferredY: b1y + 44, primary: true, action: 'resume' },
        { key: 'lobby', label: '返回大厅', preferredY: b2y + 44, primary: false, action: 'lobby' },
      ]);
      overlayPanel = { x: box.left + 4, y: top, w: box.right - box.left - 8, h: b2y + 88 + 12 - top };
    } else if (state === 'roundOver') {
      const res = roundInfo.result || {};
      const lines = res.unlocked && res.unlocked.length ? Math.min(2, res.unlocked.length) : 1;
      const contentH = 203 + (lines - 1) * 20;
      const panelH = contentH + 88 + 10 + 88 + 12;
      const top = by + Math.max(2, (bh - panelH) / 2);
      const b1y = top + contentH;
      const b2y = b1y + 98;
      overlayBtns = placeOverlayButtons(screen, [
        { key: 'primary', label: res.win ? '下一回合' : '再来一局', preferredY: b1y + 44, primary: true, action: 'primary' },
        { key: 'lobby', label: '返回大厅', preferredY: b2y + 44, primary: false, action: 'lobby' },
      ]);
      overlayPanel = { x: box.left + 4, y: top, w: box.right - box.left - 8, h: b2y + 88 + 12 - top };
    } else {
      overlayBtns = [];
      overlayPanel = null;
    }
  }

  function clampPitch() {
    if (!player) return;
    const hi = viewMode === '1P' ? 0.55 : 0.42;
    const lo = viewMode === '1P' ? -0.55 : -0.62;
    player.pitch = clamp(player.pitch, lo, hi);
  }

  function aimDirOf(f) {
    const cp = Math.cos(f.pitch || 0), sp = Math.sin(f.pitch || 0);
    return { x: Math.sin(f.yaw) * cp, y: sp, z: Math.cos(f.yaw) * cp };
  }

  function updateAimAssist(dt) {
    const p = player;
    let best = null;
    let bestAng = aimTarget ? AIM_CONE + 0.025 : AIM_CONE;
    const eyeX = p.x, eyeY = p.feetY + 1.32, eyeZ = p.z;
    const dir = aimDirOf(p);
    for (const e of fighters) {
      if (!e.alive || e.team === p.team) continue;
      const tx = e.x - eyeX, ty = (e.feetY + 1.05) - eyeY, tz = e.z - eyeZ;
      const d = Math.hypot(tx, ty, tz);
      if (d < 0.3 || d > 26) continue;
      const cos = (tx * dir.x + ty * dir.y + tz * dir.z) / d;
      const ang = Math.acos(clamp(cos, -1, 1));
      if (ang < bestAng && hasLOS(eyeX, eyeY, eyeZ, e.x, e.feetY + 1.05, e.z)) {
        bestAng = ang;
        best = e;
      }
    }
    aimTarget = best;
    aimAssistActive = !!best;
    if (!best) return;
    const wantYaw = Math.atan2(best.x - p.x, best.z - p.z);
    const diff = wrapAngle(wantYaw - p.yaw);
    const rate = (input.firing ? 1.65 : 0.64) * Math.min(1, bestAng * 16);
    p.yaw += clamp(diff, -rate * dt, rate * dt);
    const wantPitch = Math.atan2((best.feetY + 1.06) - eyeY, Math.max(0.5, Math.hypot(best.x - p.x, best.z - p.z)));
    const pd = wantPitch - p.pitch;
    p.pitch += clamp(pd, -rate * 0.45 * dt, rate * 0.45 * dt);
    clampPitch();
  }

  function tryPlayerFire() {
    const p = player;
    if (state !== 'playing' || !p.alive || p.fireCd > 0) return;
    if (p.reloadT > 0) return;
    if (p.mag <= 0) { startReload(p); return; }
    p.mag--;
    p.fireCd = FIRE_CD-(mode===3?(p.level-1)*.019:0);
    p.kick = 1;
    firePulse = 1;
    Sound.play('shoot_bubble');
    // 枪口位置
    const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
    const rx = -Math.cos(p.yaw), rz = Math.sin(p.yaw);
    const {x:mx,y:my,z:mz}=muzzleOf(p);
    // 瞄准点：辅助目标优先，否则沿相机中心射线求交
    let ax, ay, az;
    if (aimTarget && aimTarget.alive) {
      ax = aimTarget.x; az = aimTarget.z;
      ay = aimTarget.feetY + (p.pitch > -.012 ? 1.3 : 1.04);
    } else {
      camera.getWorldDirection(tmpV);
      const ox = camera.position.x, oy = camera.position.y, oz = camera.position.z;
      let hitD = 26;
      for (let d = 1.2; d < 30; d += 0.4) {
        const px = ox + tmpV.x * d, py = oy + tmpV.y * d, pz = oz + tmpV.z * d;
        let blocked = py < 0.02;
        if (!blocked) {
          for (const c of arena.colliders) {
            if (px > c.x - c.hx && px < c.x + c.hx && pz > c.z - c.hz && pz < c.z + c.hz && py < c.h) { blocked = true; break; }
          }
        }
        if (blocked) { hitD = d; break; }
      }
      ax = ox + tmpV.x * hitD; ay = oy + tmpV.y * hitD; az = oz + tmpV.z * hitD;
    }
    // 轻微散布
    const sx = (Math.random() - 0.5) * 0.014, sy = (Math.random() - 0.5) * 0.01;
    spawnBullet(p, { x: mx, y: my, z: mz }, ax + sx * 10, ay + sy * 10, az + sx * 6, 22, 36);
    if (viewMode === '1P') p.pitch = clamp(p.pitch + 0.011, -0.55, 0.55);
  }

  // ============================================================ 玩家步进
  function stepPlayer(dt) {
    const p = player;
    if (!p.alive) return;
    const prevYaw = p.yaw;
    if (input.lookDX !== 0 || input.lookDY !== 0) {
      p.yaw -= input.lookDX * (aimAssistActive ? 0.0031 : 0.0052);
      p.pitch -= input.lookDY * (aimAssistActive ? 0.0021 : 0.0034);
      clampPitch();
      input.lookDX = 0; input.lookDY = 0;
    }
    p.yaw = wrapAngle(p.yaw);
    const lmv = Math.hypot(joyVec.x, joyVec.y);
    let speedN = 0;
    if (lmv > 0.14) {
      const nx = joyVec.x / Math.max(1, lmv);
      const ny = joyVec.y / Math.max(1, lmv);
      const k = Math.min(1, lmv);
      const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
      const rx = -Math.cos(p.yaw), rz = Math.sin(p.yaw);
      const dx = (fx * (-ny) + rx * nx) * MOVE_SPEED * k * dt;
      const dz = (fz * (-ny) + rz * nx) * MOVE_SPEED * k * dt;
      moveEntity(p, dx, dz, dt);
      p.phase += dt * 10.5 * k;
      speedN = k;
    } else {
      verticalOnly(p, dt);
    }
    p.moving += (speedN - p.moving) * Math.min(1, dt * 11);
    p.kick = Math.max(0, p.kick - dt * 8);
    p.dizzy = Math.max(0, p.dizzy - dt * 2.4);
    p.hitFlash = Math.max(0, p.hitFlash - dt * 4);
    p.fireCd = Math.max(0, p.fireCd - dt);
    if (p.reloadT > 0) {
      p.reloadT -= dt;
      if (p.reloadT <= 0) { p.reloadT = 0; p.mag = MAG_SIZE; }
    }
    updateAimAssist(dt);
    if (input.firing) tryPlayerFire();
    const yawRate = (p.yaw - prevYaw) / Math.max(dt, 0.001);
    const targetTurn = wrapAngle(p.yaw - prevYaw) / Math.max(dt, 0.001);
    p.turnSm += (clamp(targetTurn * 0.055, -0.55, 0.55) - p.turnSm) * Math.min(1, dt * 12);
    void yawRate;
  }

  // ============================================================ AI
  function pickCoverPoint(f, target) {
    const cands = [];
    for (const c of arena.cover) {
      const df = Math.hypot(c.x - f.x, c.z - f.z);
      const dt2 = Math.hypot(c.x - target.x, c.z - target.z);
      if (df < 0.6 || df > 15) continue;
      if (dt2 > 3.2 && dt2 < 14) cands.push(c);
    }
    if (cands.length) {
      const c = cands[Math.floor(Math.random() * cands.length)];
      return { x: clamp(c.x + (Math.random() - 0.5) * 0.6, arena.bounds.minX + 0.5, arena.bounds.maxX - 0.5), z: clamp(c.z + (Math.random() - 0.5) * 0.6, arena.bounds.minZ + 0.5, arena.bounds.maxZ - 0.5) };
    }
    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 4 + Math.random() * 4.5;
      const x = clamp(target.x + Math.cos(a) * r, arena.bounds.minX + 0.6, arena.bounds.maxX - 0.6);
      const z = clamp(target.z + Math.sin(a) * r, arena.bounds.minZ + 0.6, arena.bounds.maxZ - 0.6);
      if (arena.heightAt(x, z) < 0.2) return { x: x, z: z };
    }
    return { x: 0, z: 9 };
  }

  function aiFire(f, target, diff, wantHead) {
    const m = muzzleOf(f);
    let ax = target.x, ay = target.feetY + (wantHead ? 1.3 : 1.02), az = target.z;
    // 预判目标横向速度（轻微）：省略，用误差模拟
    let dx = ax - m.x, dy = ay - m.y, dz = az - m.z;
    const dist = Math.hypot(dx, dy, dz) || 1;
    dx /= dist; dy /= dist; dz /= dist;
    // 以子弹方向构造正交基：right = normalize(dir × up)，up2 = right × dir
    const hl = Math.hypot(dx, dz);
    let rx, rz, ux2, uy2, uz2;
    if (hl > 1e-4) {
      rx = -dz / hl; rz = dx / hl;
      ux2 = -dx * dy / hl; uy2 = hl; uz2 = -dz * dy / hl;
    } else {
      rx = 1; rz = 0; ux2 = 0; uy2 = 0; uz2 = -1;
    }
    const tanE = Math.tan(diff.err * (0.55 + Math.random() * 0.9));
    const ang = Math.random() * Math.PI * 2;
    const offR = Math.cos(ang) * tanE * dist;
    const offU = Math.sin(ang) * tanE * dist;
    const tx = ax + rx * offR + ux2 * offU;
    const ty = ay + uy2 * offU;
    const tz = az + rz * offR + uz2 * offU;
    let dmg, hdmg;
    if (target.isPlayer) { dmg = 8; hdmg = 14; }
    else if (f.team === player.team) { dmg = 20; hdmg = 30; }
    else { dmg = 16; hdmg = 22; }
    spawnBullet(f, m, tx, ty, tz, dmg, hdmg);
    f.kick = 1;
    const nearP = player && player.alive ? Math.hypot(f.x - player.x, f.z - player.z) : 99;
    if (nearP < 12 && simTime - lastAiSfxAt > 0.09) {
      lastAiSfxAt = simTime;
      Sound.play('shoot_bubble');
    }
  }

  function stepAI(dt) {
    const diff = getDiff();
    for (const f of fighters) {
      if (f.isPlayer || !f.alive) continue;
      const ai = f.ai;
      if (f.fireCd > 0) f.fireCd = Math.max(0, f.fireCd - dt);
      if (f.reloadT > 0) {
        f.reloadT -= dt;
        if (f.reloadT <= 0) { f.reloadT = 0; f.mag = MAG_SIZE; }
      }
      // 选最近敌人
      let target = null;
      let bestD = 1e9;
      for (const e of fighters) {
        if (!e.alive || e.team === f.team) continue;
        const d = Math.hypot(e.x - f.x, e.z - f.z);
        if (d < bestD) { bestD = d; target = e; }
      }
      if(!target&&match.goal(f)){const [x,z]=match.steer(f,match.goal(f),blockedSolid);moveEntity(f,x*dt*4,z*dt*4,dt);continue;}
      if (!target) { f.moving += (0 - f.moving) * Math.min(1, dt * 8); verticalOnly(f, dt); continue; }
      const los = hasLOS(f.x, f.feetY + 1.25, f.z, target.x, target.feetY + 1.0, target.z);
      ai.target = target; ai.los = los; ai.dist = bestD;
      ai.dodgeT = Math.max(0, ai.dodgeT - dt);
      ai.burstGapT = Math.max(0, ai.burstGapT - dt);
      ai.reactT = Math.max(0, ai.reactT - dt);
      const dirX = target.x - f.x, dirZ = target.z - f.z;
      const dl = Math.hypot(dirX, dirZ) || 1;
      const ux = dirX / dl, uz = dirZ / dl;
      let mvx = 0, mvz = 0, speed = 4.25, faceYaw = f.yaw;
      if (ai.dodgeT > 0) {
        const sgn = ai.dodgeSign;
        mvx = -uz * sgn - ux * 0.4;
        mvz = ux * sgn - uz * 0.4;
        speed = 4.9;
        faceYaw = Math.atan2(mvx, mvz);
        if (f.mag < MAG_SIZE * 0.5 && f.reloadT <= 0) f.reloadT = RELOAD_TIME;
      } else if (los) {
        if (ai.mode !== 'engage') {
          ai.mode = 'engage';
          ai.reactT = Math.max(ai.reactT, diff.react);
          ai.strafeT = 0.9 + Math.random() * 1.0;
        }
        faceYaw = Math.atan2(dirX, dirZ);
        ai.strafeT -= dt;
        if (ai.strafeT <= 0) { ai.strafeDir *= -1; ai.strafeT = 1.0 + Math.random() * 1.3; }
        if (dl > 10.5) { mvx = ux; mvz = uz; }
        else if (dl < 4.6) { mvx = -ux - uz * ai.strafeDir * 0.8; mvz = -uz + ux * ai.strafeDir * 0.8; }
        else { mvx = -uz * ai.strafeDir + ux * 0.12; mvz = ux * ai.strafeDir + uz * 0.12; }
        speed = 3.35;
        if (f.mag <= 0 && f.reloadT <= 0) f.reloadT = RELOAD_TIME;
        if (ai.reactT <= 0 && f.reloadT <= 0 && ai.burstGapT <= 0 && f.fireCd <= 0) {
          const wantHead = Math.random() < 0.16;
          aiFire(f, target, diff, wantHead);
          f.fireCd = .13-(mode===3?.018*(f.level-1):0);
          ai.burstLeft--;
          if (ai.burstLeft <= 0) {
            ai.burstLeft = 3;
            ai.burstGapT = diff.burstGap * (0.8 + Math.random() * 0.4);
          }
        }
      } else {
        if (ai.mode === 'engage' || !ai.coverPoint) {
          ai.mode = 'roam';
          ai.coverPoint = pickCoverPoint(f, target);
        }
        const cdx = ai.coverPoint.x - f.x, cdz = ai.coverPoint.z - f.z;
        const cd = Math.hypot(cdx, cdz);
        if (cd < 0.75) {
          ai.coverPoint = pickCoverPoint(f, target);
          faceYaw = Math.atan2(dirX, dirZ);
        } else {
          mvx = cdx / cd; mvz = cdz / cd; speed = 4.35;
          faceYaw = Math.atan2(mvx, mvz);
        }
        if (f.mag < MAG_SIZE * 0.4 && f.reloadT <= 0) f.reloadT = RELOAD_TIME;
      }
      const goal=match.goal(f);
      if(goal||!los){
        const dest=goal||target;
        [mvx,mvz]=match.steer(f,dest,blockedSolid);
        speed=goal?4.1:4.35;
        if(goal&&Math.hypot(f.x-goal.x,f.z-goal.z)<.6)speed=0;
        if(!los)faceYaw=Math.atan2(mvx,mvz);
      }else if(mode===3&&dl>5){mvx=ux;mvz=uz;speed=4.6;}
      // 防止走进死胡同：微调朝向
      const ox = f.x, oz = f.z;
      moveEntity(f, mvx * speed * dt, mvz * speed * dt, dt);
      const moved = Math.hypot(f.x - ox, f.z - oz);
      if (ai.dodgeT <= 0 && moved < speed * dt * 0.25) {
        ai.stuckT += dt;
        if (ai.stuckT > 0.45) {
          ai.stuckT = 0;
          ai.coverPoint = pickCoverPoint(f, target);
          ai.strafeDir *= -1;
          faceYaw += 1.4;
        }
      } else if (ai.stuckT > 0) {
        ai.stuckT = Math.max(0, ai.stuckT - dt * 0.5);
      }
      const moveN = Math.min(1, moved / (dt * 4.2 + 1e-5));
      f.moving += (moveN - f.moving) * Math.min(1, dt * 11);
      if (moved > 0.003) f.phase += dt * 10.5 * (0.4 + 0.6 * moveN);
      const turnRate = (ai.mode === 'engage' && !ai.dodgeT) ? diff.aimSpeed : 5.5;
      const da = wrapAngle(faceYaw - f.yaw);
      f.yaw = wrapAngle(f.yaw + clamp(da, -turnRate * dt, turnRate * dt));
      f.kick = Math.max(0, f.kick - dt * 8);
      f.dizzy = Math.max(0, f.dizzy - dt * 2.4);
      f.hitFlash = Math.max(0, f.hitFlash - dt * 4);
    }
  }

  // ============================================================ 子弹
  function killBulletAt(i) {
    const b = bullets[i];
    effects.releaseBullet(b.fx);
    bullets.splice(i, 1);
  }

  function stepBullets(dt) {
    const w = screen.width, h = screen.height;
    void w; void h;
    for (let i = bullets.length - 1; i >= 0; i--) {
      const b = bullets[i];
      b.life -= dt;
      if (b.life <= 0) { killBulletAt(i); continue; }
      const total = BULLET_SPEED * dt;
      const steps = Math.max(1, Math.ceil(total / 0.12));
      const sdt = dt / steps;
      let dead = false;
      for (let s = 0; s < steps && !dead; s++) {
        b.x += b.vx * sdt; b.y += b.vy * sdt; b.z += b.vz * sdt;
        if (b.x < -12.3 || b.x > 12.3 || b.z < -16.3 || b.z > 16.3 || b.y < 0.03 || b.y > 12) {
          effects.burst(b.x, Math.max(0.1, b.y), b.z, b.team === 'CT' ? 'blue' : 'pink', 3, 1.4);
          dead = true;
          break;
        }
        for (const c of arena.colliders) {
          if (b.x > c.x - c.hx && b.x < c.x + c.hx && b.z > c.z - c.hz && b.z < c.z + c.hz && b.y < c.h + 0.02) {
            effects.burst(b.x, b.y, b.z, b.team === 'CT' ? 'blue' : 'pink', 4, 1.8);
            dead = true;
            break;
          }
        }
        if (dead) break;
        for (const e of fighters) {
          if (!e.alive || e.team === b.team) continue;
          const ddx = b.x - e.x, ddz = b.z - e.z;
          if (ddx * ddx + ddz * ddz < HIT_R * HIT_R && b.y > e.feetY + 0.06 && b.y < e.feetY + TOP_Y) {
            const head = b.y > e.feetY + HEAD_Y;
            const dmg = head ? b.headDmg : b.dmg;
            const hx = b.x, hy = b.y, hz = b.z;
            effects.releaseBullet(b.fx);
            bullets.splice(i, 1);
            applyDamage(e, dmg, b.owner, head, hx, hy, hz);
            dead = true;
            break;
          }
        }
      }
      if (dead) {
        if (bullets.indexOf(b) !== -1) killBulletAt(bullets.indexOf(b));
      } else {
        effects.placeBullet(b.fx, b.x, b.y, b.z, 1 + Math.sin(b.life * 46) * 0.07);
      }
    }
  }

  // ============================================================ 相机与视觉
  // Sweep a padded near plane along the interpolated camera arm.
  function constrain(p){
    const v=camera.position,x=p.x,y=p.feetY+1.38,z=p.z;
    const dx=v.x-x,dy=v.y-y,dz=v.z-z;
    let limit=1;
    for(const c of arena.colliders){
      let lo=0,hi=limit;
      for(const [o,d,r] of [[x-c.x,dx,c.hx+.29],[z-c.z,dz,c.hz+.29],[y-c.h*.5,dy,c.h*.5+.29]]){
        if(Math.abs(d)<.00001){if(Math.abs(o)>r){hi=-1;break;}continue;}
        const a=(-r-o)/d,b=(r-o)/d;
        lo=Math.max(lo,Math.min(a,b));hi=Math.min(hi,Math.max(a,b));
      }
      if(lo<=hi)limit=Math.min(limit,Math.max(0,lo-.009));
    }
    v.set(clamp(x+dx*limit,-11.59,11.59),y+dy*limit,clamp(z+dz*limit,-15.59,15.59));
  }
  function updateCamera(dt,snap){
    placeCamera(dt,snap);
    if(state==='lobby'||!player)return;
    const follow=player.alive?player:(spectateAlly&&spectateAlly.alive?spectateAlly:findAliveAlly()||player);
    const v=camera.position;
    if(!fpRig.visible){
      constrain(follow);
      if(state==='roundOver'&&player.alive)camera.lookAt(player.x,player.feetY+1.2,player.z);
      else {
        const d=player.alive?10:2.6;
        camera.lookAt(follow.x+Math.sin(follow.yaw)*d,follow.feetY+1.4+Math.sin(follow.pitch)*d,follow.z+Math.cos(follow.yaw)*d);
      }
    }
    const tucked=player.alive&&state!=='roundOver'&&Math.hypot(player.x-v.x,player.z-v.z)<1.95;
    if(tucked&&viewMode==='3P'){
      fpRig.visible=true;
      fpRig.userData.update({time:simTime,near:1,kick:player.kick,level:mode===3?player.level:1});
    }
    for(const f of fighters){
      f.rig.orient(f.yaw,v);
      if(Math.hypot(f.x-v.x,f.z-v.z)<(f===follow?1.95:1.02))f.rig.root.visible=false;
    }
  }
  function placeCamera(dt, snap) {
    if (state === 'lobby') { frameShowcase(); return; }
    const p = player;
    if (!p) return;
    if (state === 'roundOver' && p.alive) {
      orbitA += dt * 0.42;
      if (camera.fov !== 52) { camera.fov = 52; camera.updateProjectionMatrix(); }
      const px = p.x, py = p.feetY + 1.0, pz = p.z;
      const tx = px + Math.sin(orbitA) * 4.4;
      const tz = pz + Math.cos(orbitA) * 4.4;
      let ty = py + 1.5;
      ty = Math.max(ty, arena.heightAt(tx, tz) + 0.6);
      if (snap) camera.position.set(tx, ty, tz);
      else {
        const k = 1 - Math.exp(-dt * 8);
        camera.position.x += (tx - camera.position.x) * k;
        camera.position.y += (ty - camera.position.y) * k;
        camera.position.z += (tz - camera.position.z) * k;
      }
      camera.lookAt(px, py + 0.2, pz);
      if (fpRig) fpRig.visible = false;
      return;
    }
    if (!p.alive || spectating) {
      const a = (spectateAlly && spectateAlly.alive) ? spectateAlly : (findAliveAlly() || p);
      if (camera.fov !== 56) { camera.fov = 56; camera.updateProjectionMatrix(); }
      const fx = Math.sin(a.yaw), fz = Math.cos(a.yaw);
      const rx = -Math.cos(a.yaw), rz = Math.sin(a.yaw);
      let tx = a.x - fx * 4.3 + rx * 0.95;
      let tz = a.z - fz * 4.3 + rz * 0.95;
      tx = clamp(tx, -11.7, 11.7); tz = clamp(tz, -15.7, 15.7);
      const ty = Math.max(a.feetY + 2.45, arena.heightAt(tx, tz) + 0.5);
      const far = camera.position.distanceToSquared(tmpV.set(tx, ty, tz)) > 49;
      if (snap || far) camera.position.set(tx, ty, tz);
      else {
        const k = 1 - Math.exp(-dt * 6);
        camera.position.x += (tx - camera.position.x) * k;
        camera.position.y += (ty - camera.position.y) * k;
        camera.position.z += (tz - camera.position.z) * k;
      }
      camera.lookAt(a.x + fx * 2.6, a.feetY + 1.2, a.z + fz * 2.6);
      if (fpRig) fpRig.visible = false;
      return;
    }
    const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
    const rx = -Math.cos(p.yaw), rz = Math.sin(p.yaw);
    if (viewMode === '1P') {
      if (camera.fov !== 68) { camera.fov = 68; camera.updateProjectionMatrix(); }
      camera.position.set(p.x + fx * 0.18, p.feetY + 1.34, p.z + fz * 0.18);
      camera.rotation.set(p.pitch, p.yaw + Math.PI, 0, 'YXZ');
      if (fpRig) fpRig.visible = true;
    } else {
      if (camera.fov !== 58) { camera.fov = 58; camera.updateProjectionMatrix(); }
      const cp = Math.cos(p.pitch), sp = Math.sin(p.pitch);
      const pivX = p.x, pivY = p.feetY + 1.45, pivZ = p.z;
      const el = clamp(0.16 - p.pitch * 0.62, 0.06, 0.92);
      const D = 4.35;
      const dh = D * Math.cos(el), dv = D * Math.sin(el);
      let cx0 = pivX - fx * dh + rx * 0.95;
      let cz0 = pivZ - fz * dh + rz * 0.95;
      let cy0 = pivY + dv;
      cx0 = clamp(cx0, -11.7, 11.7);
      cz0 = clamp(cz0, -15.7, 15.7);
      cy0 = Math.max(cy0, arena.heightAt(cx0, cz0) + 0.35);
      if (snap) camera.position.set(cx0, cy0, cz0);
      else {
        const k = 1 - Math.exp(-dt * 15);
        camera.position.x += (cx0 - camera.position.x) * k;
        camera.position.y += (cy0 - camera.position.y) * k;
        camera.position.z += (cz0 - camera.position.z) * k;
      }
      camera.lookAt(pivX + fx * cp * 10, pivY + sp * 10, pivZ + fz * cp * 10);
      if (fpRig) fpRig.visible = false;
    }
  }

  function updateFighterVisuals(dt, time) {
    const fpActive = state !== 'lobby' && viewMode === '1P' && player && player.alive && !spectating && state !== 'roundOver' && state !== 'paused';
    for (const f of fighters) {
      if (!f.alive) f.deadT += dt;
      f.celebrate = Math.max(0, f.celebrate - dt * 0.75);
      f.rig.root.position.set(f.x, f.feetY, f.z);
      f.rig.root.rotation.y = f.yaw;
      f.rig.update({
        level:mode===3?f.level:1,air:f.feetY,time: time, moving: f.moving, phase: f.phase, kick: f.kick, dizzy: f.dizzy,
        dead: !f.alive, deadT: f.deadT, celebrate: f.celebrate, hitFlash: f.hitFlash,
        aimPitch: f.isPlayer ? -f.pitch * 0.45 : 0,
      });
      const vis = f.alive || f.deadT < .245;
      f.rig.root.visible = vis && !(f === player && fpActive);
    }
    if (fpRig && player) {
      const show = !!fpActive;
      fpRig.visible = show;
      if (show) {
        const reloadK = player.reloadT > 0 ? Math.sin(Math.PI * clamp(1 - player.reloadT / RELOAD_TIME, 0, 1)) : 0;
        fpRig.userData.update({
          level:mode===3?player.level:1,near:blockedSolid(player.x,player.z,1.35)||Math.abs(player.x)>10.5||Math.abs(player.z)>14.5?1:0,
          time: time, moving: player.moving, phase: player.phase, kick: player.kick,
          reload: reloadK, airborne: !player.grounded, pitch: player.pitch, turn: player.turnSm,
        });
      }
    }
  }

  function updatePopups(dt) {
    const w = screen.width, h = screen.height;
    for (let i = popups.length - 1; i >= 0; i--) {
      const p = popups[i];
      p.t -= dt;
      if (p.t <= 0) { popups.splice(i, 1); continue; }
      p.y += dt * 0.7;
      tmpV.set(p.x, p.y, p.z).project(camera);
      p.sx = (tmpV.x * 0.5 + 0.5) * w;
      p.sy = (-tmpV.y * 0.5 + 0.5) * h;
      p.visible = tmpV.z < 1 && tmpV.z > -1;
    }
  }

  // ============================================================ HUD 同步与绘制
  const game = {};
  function hud(force) {
    game.mode=mode;game.settings=settings;
    game.objective=state==='lobby'?'':match.status();
    game.state = state;
    game.viewMode = viewMode;
    game.muted = archive.state.muted;
    game.spectating = spectating && state !== 'lobby';
    game.aliveCount = aliveCount;
    game.player = player;
    game.archive = archive;
    game.run = run;
    game.roundInfo = roundInfo;
    game.lobbyModel = lobbyModel;
    game.lobbyHint = lobbyHint;
    game.lobbyHintT = lobbyHintT;
    game.lobbyPressedKey = lobbyPressedKey;
    game.aimAssistActive = aimAssistActive;
    game.firePulse = firePulse;
    game.hurtFlash = hurtFlash;
    game.overlayBtns = overlayBtns;
    game.overlayPanel = overlayPanel;
    game.nextUnlockText = nextUnlockText;
    game.popups = popups;
    game.pressedBtns = pressedBtns;
    game.joyVec = joyVec;
    engine.markHud(!!force);
  }

  function paint(ctx) {
    const info = Object.assign({}, L, { w: screen.width, h: screen.height, font: engine.font });
    if (state === 'lobby') {
      drawLobbyHud(ctx, info, game);
    } else {
      ctx.save();
      if(engine.rotated){ctx.translate(engine.width,0);ctx.rotate(Math.PI/2);}
      ctx.scale(1/scale,1/scale);
      drawBattleHud(ctx, info, game);
      if (state === 'paused' || state === 'roundOver') drawOverlayHud(ctx, info, game);
      ctx.restore();
    }
  }

  // ============================================================ 输入
  function hitCircle(x, y, b) {
    const r = b.hitR || b.r;
    const dx = x - b.x, dy = y - b.y;
    return dx * dx + dy * dy <= r * r;
  }
  function hitRect(x, y, r) {
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  }

  function clearPointers() {
    input.joyId = null;
    input.lookId = null;
    input.fireId = null;
    input.firing = false;
    input.lookDX = 0;
    input.lookDY = 0;
    input.btnIds = {};
    joyVec.x = 0; joyVec.y = 0; joyVec.active = false;
    for (const k of Array.from(pressedBtns)) {
      if (!k.startsWith('ov:')) pressedBtns.delete(k);
    }
  }

  function updateJoy(x, y) {
    const R = L.joy.r * 0.62;
    let dx = (x - L.joy.x) / R;
    let dy = (y - L.joy.y) / R;
    const len = Math.hypot(dx, dy);
    if (len > 1) { dx /= len; dy /= len; }
    joyVec.x = dx;
    joyVec.y = dy;
    joyVec.active = true;
  }

  function toggleView() {
    viewMode = viewMode === '1P' ? '3P' : '1P';
    clampPitch();
    Sound.play('ui_tap');
    if (player && player.alive && !spectating && state === 'playing') updateCamera(1, true);
    hud(true);
  }

  function toggleMute() {
    const next = !archive.state.muted;
    archive.setMuted(next);
    Sound.setMuted(next);
    if (!next) Sound.play('ui_tap');
    hud(true);
  }

  function pauseGame(byUser) {
    if (state === 'paused') return;
    if (state !== 'playing' && state !== 'intro') return;
    pausedFrom = state;
    pausedByUser = !!byUser;
    state = 'paused';
    clearPointers();
    setupOverlay();
    hud(true);
  }

  function resumeGame() {
    if (state !== 'paused') return;
    state = pausedFrom || 'playing';
    input.lookDX = 0;
    input.lookDY = 0;
    clearPointers();
    Sound.play('ui_tap');
    hud(true);
  }

  function lobbyDown(x, y, event) {
    const button=choices(L,settings).find(r=>hitRect(x,y,r));
    const key=button?button.key:null;
    lobbyPressId = key ? event.pointerId : null;
    lobbyPressedKey = key;
    if (key) hud(true);
  }

  function activateLobby(key) {
    if(key==='gear'||(settings&&key==='start')){settings=!settings;Sound.play('ui_tap');hud(true);return;}
    if(key.startsWith('mode')){mode=+key.slice(4);Sound.play('ui_tap');hud(true);return;}
    if (key === 'start') {
      Sound.unlock();
      Sound.play('ui_tap');
      Sound.startBgm();
      startRun();
      return;
    }
    if (key.startsWith('faction')) {
      const f = key === 'faction0' ? 'CT' : 'T';
      Sound.play('ui_tap');
      if (archive.state.selectedFaction !== f) {
        archive.setFaction(f);
        refreshLobbyModel();
        ensureShowRig();
        showLobbyHint(f === 'CT' ? '已切换：警 · 小鸡毛队（蓝色）' : '已切换：匪 · 小白队（红色）');
      }
      hud(true);
      return;
    }
    if (key.startsWith('skin')) {
      const it = lobbyModel.items[+key.slice(4)];
      if (!it) return;
      if (!it.allowed) {
        Sound.play('ui_tap');
        showLobbyHint(it.skin.tag + ' 是对方阵营的专属小狗');
        hud(true);
        return;
      }
      if (!it.unlocked) {
        Sound.play('ui_tap');
        showLobbyHint('未解锁：' + it.skin.name + ' 需' + it.skin.unlockText);
        hud(true);
        return;
      }
      Sound.play('ui_tap');
      if (archive.selectSkin(it.skin.id)) {
        refreshLobbyModel();
        ensureShowRig();
        showLobbyHint('已换上皮肤：' + it.skin.name);
      }
      hud(true);
    }
  }

  function lobbyUp(x, y, event, type) {
    if (lobbyPressId === null || event.pointerId !== lobbyPressId) return;
    const key = lobbyPressedKey;
    lobbyPressId = null;
    lobbyPressedKey = null;
    const still=type==='pointerup'&&choices(L,settings).some(r=>r.key===key&&hitRect(x,y,r));
    if (still) activateLobby(key);
    else hud(true);
  }

  function overlayDown(x, y, event) {
    let hit = null;
    for (const b of overlayBtns) if (hitRect(x, y, b)) { hit = b; break; }
    overlayPress = hit ? { id: event.pointerId, key: hit.key } : null;
    if (hit) {
      pressedBtns.add('ov:' + hit.key);
      hud(true);
    }
  }

  function activateOverlay(key) {
    if (key === 'resume') { resumeGame(); return; }
    if (key === 'lobby') { Sound.play('ui_tap'); enterLobby(); return; }
    if (key === 'primary') {
      Sound.play('ui_tap');
      const res = roundInfo.result;
      if (res && res.win) startRound(run.round + 1);
      else startRun();
    }
  }

  function overlayUp(x, y, event, type) {
    if (!overlayPress || event.pointerId !== overlayPress.id) return;
    const key = overlayPress.key;
    overlayPress = null;
    pressedBtns.delete('ov:' + key);
    let still = false;
    for (const b of overlayBtns) if (b.key === key) still = hitRect(x, y, b);
    if (type === 'pointerup' && still) {
      activateOverlay(key);
      return;
    }
    hud(true);
  }

  function battleDown(x, y, event) {
    const id = event.pointerId;
    const aux = L.aux;
    if (hitCircle(x, y, aux.view)) { pressedBtns.add('view'); input.btnIds.view = id; toggleView(); return; }
    if (hitCircle(x, y, aux.pause)) { pressedBtns.add('pause'); input.btnIds.pause = id; pauseGame(true); return; }
    if (hitCircle(x, y, aux.mute)) { pressedBtns.add('mute'); input.btnIds.mute = id; toggleMute(); return; }
    if (state !== 'playing') return;
    if (hitCircle(x, y, L.fire)) {
      input.fireId = id;
      if(input.lookId===null){input.lookId=id;input.lookLastX=x;input.lookLastY=y;}
      input.firing = true;
      pressedBtns.add('fire');
      firePulse = 1;
      tryPlayerFire();
      hud(false);
      return;
    }
    if (hitCircle(x, y, L.jump)) { pressedBtns.add('jump'); input.btnIds.jump = id; tryJump(player); return; }
    if (hitCircle(x, y, L.reload)) { pressedBtns.add('reload'); input.btnIds.reload = id; startReload(player); return; }
    if (!player || !player.alive) return;
    if (input.joyId === null && x <= L.cx && y >= L.joyZone.top) {
      input.joyId = id;
      updateJoy(x, y);
      return;
    }
    if (input.lookId === null) {
      input.lookId = id;
      input.lookLastX = x;
      input.lookLastY = y;
    }
  }

  function battleMove(x, y, event) {
    const id = event.pointerId;
    if (id === input.joyId) {
      updateJoy(x, y);
    } else if (id === input.lookId) {
      input.lookDX += x - input.lookLastX;
      input.lookDY += y - input.lookLastY;
      input.lookLastX = x;
      input.lookLastY = y;
    }
  }

  function battleUp(x, y, event) {
    const id = event.pointerId;
    if (id === input.joyId) {
      input.joyId = null;
      joyVec.x = 0; joyVec.y = 0; joyVec.active = false;
    }
    if (id === input.lookId) input.lookId = null;
    if (id === input.fireId) {
      input.fireId = null;
      input.firing = false;
      pressedBtns.delete('fire');
    }
    for (const k of ['jump', 'reload', 'view', 'pause', 'mute']) {
      if (input.btnIds[k] === id) {
        delete input.btnIds[k];
        pressedBtns.delete(k);
      }
    }
  }

  function inputHandler(type, x, y, event) {
    if(engine.rotated) [x,y]=[y,engine.width-x];
    x*=scale; y*=scale;
    if (type === 'pointerdown') {
      Sound.unlock();
      if (state === 'lobby') return lobbyDown(x, y, event);
      if (state === 'paused' || state === 'roundOver') return overlayDown(x, y, event);
      return battleDown(x, y, event);
    }
    if (type === 'pointermove') {
      if (state === 'playing') battleMove(x, y, event);
      return;
    }
    if (type === 'pointercancel') {
      if (state === 'lobby') return lobbyUp(x, y, event, type);
      if (state === 'paused' || state === 'roundOver') return overlayUp(x, y, event, type);
      return battleUp(x, y, event);
    }
    if (type === 'pointerup') {
      if (state === 'lobby') return lobbyUp(x, y, event, type);
      if (state === 'paused' || state === 'roundOver') return overlayUp(x, y, event, type);
      return battleUp(x, y, event);
    }
  }

  // ============================================================ 每帧更新
  function update(time, dt) {
    const step = Math.min(0.05, Math.max(0, dt));
    simTime = time;
    if (state === 'lobby') {
      if (showRig) {
        showRig.root.rotation.y = 0;
        lobbyCheer = Math.max(0, lobbyCheer - step * 1.4);
        showRig.update({ time: time, moving: 0.1, phase: time * 3.4, celebrate: lobbyCheer * 0.8 });
      }
      for (const b of showBubbles) {
        const base = b.userData.base;
        b.position.set(base.x, base.y + Math.sin(time * 1.4 + base.ph) * 0.16, base.z);
      }
      if (lobbyHintT > 0) {
        lobbyHintT = Math.max(0, lobbyHintT - step);
        hintWasActive = true;
        hud(false);
      } else if (hintWasActive) {
        hintWasActive = false;
        hud(true);
      }
      effects.update(step);
      return;
    }
    if (state === 'paused') return;
    if (state === 'intro') {
      roundInfo.introT -= step;
      if (roundInfo.introT <= 0) {
        state = 'playing';
        roundInfo.introT = 0;
        roundInfo.timeLeft = ROUND_TIME;
      }
      updateFighterVisuals(step, time);
      updateCamera(step, false);
      effects.update(step);
      arena.update(time);
      hud(false);
      return;
    }
    if (state === 'playing') {
      roundInfo.timeLeft -= step;
      firePulse = Math.max(0, firePulse - step * 4.2);
      hurtFlash = Math.max(0, hurtFlash - step * 2.6);
      stepPlayer(step);
      if (state === 'playing') stepAI(step);
      separate();
      if(state==='playing')stepBullets(step);
      if(state==='playing'){match.tick(step);separate();recomputeAlive();}
      updateFighterVisuals(step, time);
      updateCamera(step, false);
      effects.update(step);
      arena.update(time);
      updatePopups(step);
      hud(false);
      return;
    }
    if (state === 'roundOver') {
      roundInfo.overT += step;
      firePulse = Math.max(0, firePulse - step * 4.2);
      hurtFlash = Math.max(0, hurtFlash - step * 2.6);
      updateFighterVisuals(step, time);
      updateCamera(step, false);
      effects.update(step);
      arena.update(time);
      updatePopups(step);
      hud(false);
    }
  }

  // ============================================================ 生命周期接口
  function onLayout() {
    orient();
    if (state === 'lobby') frameShowcase();
    if (state === 'paused' || state === 'roundOver') setupOverlay();
    hud(true);
  }

  function mount() {
    for (const g of gameGroups) engine.scene.add(g);
    engine.setPainter(paint);
    orient();
    if (state === 'lobby') {
      enterLobby();
    } else {
      if (state === 'playing' || state === 'intro') pauseGame(false);
      if (state === 'paused' || state === 'roundOver') setupOverlay();
      updateCamera(1, true);
      hud(true);
    }
  }

  function unmount() {
    engine.rotated=false;
    if (state === 'playing' || state === 'intro') pauseGame(false);
    clearPointers();
    if (fpRig) fpRig.visible = false;
    for (const g of gameGroups) engine.scene.remove(g);
    engine.setPainter(null);
  }

  function onHide() {
    if (state === 'playing' || state === 'intro') pauseGame(false);
  }

  function onShow() {
    if (state === 'paused') {
      setupOverlay();
      hud(true);
    }
  }

  function dispose() {
    for (const g of gameGroups) engine.scene.remove(g);
    arena.dispose();
    effects.dispose();
    if (showcase.dispose) showcase.dispose();
    if (fpRig) camera.remove(fpRig);
    for (const f of fighters) fightersGroup.remove(f.rig.root);
    engine.setPainter(null);
  }

  archive.onChange(function () {
    if (state === 'lobby') {
      ensureShowRig();refreshLobbyModel();
      hud(true);
    }
  });

  return {
    mount, unmount, onLayout, onHide, onShow, update,
    input: inputHandler,
    dispose,
    get state() { return state; },
  };
}
