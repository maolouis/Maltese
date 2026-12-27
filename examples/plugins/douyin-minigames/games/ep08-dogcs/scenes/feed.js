// Feed 场景：小鸡毛警 VS 小白匪在积木箱竞技场中央高台对峙；单击切换 1P/3P 视角并放水弹烟花
import { Group, Vector3 } from 'three';
import { createArena } from '../arena.js';
import { createDog } from '../dog-model.js';
import { createFpRig } from '../fp-rig.js';
import { createEffects } from '../effects.js';
import { Sound } from '../audio.js';
import { centeredBand, isPointInteractive } from '../safe-layout.js';
import { fillRR, circle, label, star, iconPaw, iconEye, iconCrosshair, iconReload } from '../hud-kit.js';

const PLAT_Y = 0.995;
const ORBIT_A = 0;
const ORBIT_SWING = 0.14;
const EYE = { x: -2.45, y: PLAT_Y + 1.32, z: 0.16 };
const TARGET = { x: 0.7, y: PLAT_Y + 0.9, z: 0.14 };

function computeFeedLayout(engine) {
  const regions = engine.regions;
  const safe = regions.safe;
  const y0 = safe.top;
  const band = (a, b) => centeredBand(y0 + a, y0 + b, regions, null, 'feed');
  const title = band(2, 46);
  const sub = band(46, 68);
  const badges = band(72, 104);
  const hint = band(108, 130);
  const viewTag = band(134, 162);
  const badgeW = Math.min(128, Math.max(92, (badges.width - 12) / 2));
  return {
    regions, safe,
    title, sub, badges, hint, viewTag,
    badgeA: { x: badges.cx - badgeW - 6, y: badges.top, w: badgeW, h: badges.bottom - badges.top },
    badgeB: { x: badges.cx + 6, y: badges.top, w: badgeW, h: badges.bottom - badges.top },
    view: { x: viewTag.cx - Math.min(142, viewTag.width / 2 - 2), y: viewTag.top + 1, w: Math.min(284, viewTag.width - 4), h: viewTag.bottom - viewTag.top - 2 },
  };
}

export function createFeed(shared, engine) {
  const camera = engine.camera;
  const group = new Group();
  const arena = createArena();
  const effects = createEffects();
  const dogA = createDog('ct_default');
  const dogB = createDog('t_default');
  dogA.root.position.set(-0.82, PLAT_Y, 0.1);
  dogA.root.rotation.y = 0.45;
  dogB.root.position.set(0.82, PLAT_Y, 0.1);
  dogB.root.rotation.y = -0.48;
  group.add(arena.group, effects.group, dogA.root, dogB.root);
  arena.group.visible = true;
  effects.group.visible = true;

  const fpRig = createFpRig('ct_default');
  fpRig.visible = false;

  let L = null;
  let viewMode = '3P';
  let cheer = 0;
  let fireworkCd = 0;
  let fwToggle = 0;
  let hudDirty = true;
  let mounted = false;
  let press = null;
  const camPos = new Vector3(1.6, 2.8, 5.2);
  const camLook = new Vector3(0, 1.55, 0.1);
  const wantPos = new Vector3();
  const wantLook = new Vector3();
  const tmpV = new Vector3();
  let fov = 60;

  function toggleView() {
    viewMode = viewMode === '1P' ? '3P' : '1P';
    fwToggle = 1 - fwToggle;
    cheer = 1;
    Sound.play('ui_tap');
    // 水弹烟花：两朵一起放
    effects.firework(-0.9 + Math.random() * 0.5, 3.1, -0.3, 'CT');
    effects.firework(0.9 - Math.random() * 0.5, 3.35, -0.3, 'T');
    hudDirty = true;
    engine.markHud(true);
  }

  function input(type, x, y, event) {
    if (type === 'pointerdown') {
      Sound.unlock();
      press = { id: event.pointerId, x: x, y: y, t: performance.now() };
      return;
    }
    if (type === 'pointercancel') { press = null; return; }
    if (type !== 'pointerup' || !press) return;
    if (event.pointerId !== press.id) return;
    const dt = performance.now() - press.t;
    const moved = Math.hypot(x - press.x, y - press.y);
    press = null;
    if (dt <= 700 && moved <= 24 && isPointInteractive({ x: x, y: y }, L ? L.regions : engine.regions, null, 'feed')) {
      toggleView();
    }
  }

  function drawHud(ctx, info) {
    if (!L) L = computeFeedLayout(engine);
    const f = info.font || 'sans-serif';
    const cx = engine.width / 2;
    const cy = engine.height / 2;

    // 标题
    const ty = (L.title.top + L.title.bottom) / 2;
    label(ctx, '小狗CS', cx + 2, ty + 3, { size: 36, weight: '900', color: 'rgba(22,44,96,0.35)', font: f });
    ctx.save();
    ctx.font = '900 36px ' + f;
    const grad = ctx.createLinearGradient(0, ty - 20, 0, ty + 20);
    grad.addColorStop(0, '#fff7c9');
    grad.addColorStop(0.5, '#ffd94a');
    grad.addColorStop(1, '#ff9d2e');
    ctx.lineJoin = 'round';
    ctx.lineWidth = 8;
    ctx.strokeStyle = '#1c3f86';
    ctx.strokeText('小狗CS', cx, ty);
    ctx.fillStyle = grad;
    ctx.fillText('小狗CS', cx, ty);
    ctx.restore();

    // 副标题
    const sy = (L.sub.top + L.sub.bottom) / 2;
    label(ctx, '小鸡毛警 VS 小白匪', cx, sy, { size: 16, weight: '900', color: '#ffffff', stroke: '#1c3f86', strokeW: 5, font: f });

    // 两枚角色徽章
    drawBadge(ctx, L.badgeA, '#2f8cff', '#1b5fc2', '警 · 小鸡毛', 'CT', f);
    drawBadge(ctx, L.badgeB, '#ff5d6c', '#c8324a', '匪 · 小白', 'T', f);

    // 点击提示（呼吸闪烁）
    const hy = (L.hint.top + L.hint.bottom) / 2;
    const pulse = 0.72 + 0.28 * Math.sin(performance.now() / 340);
    ctx.globalAlpha = pulse;
    fillRR(ctx, L.hint.cx - 123, hy - 11, 246, 22, 11, 'rgba(255,255,255,0.88)', 'rgba(28,63,134,0.35)', 1.5);
    iconPaw(ctx, L.hint.cx - 104, hy, 6.5, '#2f8cff');
    label(ctx, viewMode === '1P' ? '1P 第一人称 · 点我切 3P' : '3P 越肩环绕 · 点我切 1P', L.hint.cx + 8, hy + 0.5, { size: 11.5, weight: '800', color: '#1c3f86', font: f });
    ctx.globalAlpha = 1;

    // 1P 中心准星
    if (viewMode === '1P') {
      iconCrosshair(ctx, cx, cy, 22, 'rgba(255,255,255,0.95)', 3);
      iconCrosshair(ctx, cx, cy, 22, '#39d6c2', 1.6);
    }
  }

  function drawBadge(ctx, r, cTop, cBot, text, tag, f) {
    const h = r.h;
    fillRR(ctx, r.x + 1, r.y + 3, r.w, h, h / 2, 'rgba(15,32,70,0.25)');
    fillRR(ctx, r.x, r.y, r.w, h, h / 2, cTop, '#ffffff', 2.5);
    const num = Math.min(22, r.w * 0.24);
    circle(ctx, r.x + 4 + num, r.y + h / 2, num * 0.72, cBot, 'rgba(255,255,255,0.85)', 2);
    label(ctx, tag, r.x + 4 + num, r.y + h / 2 + 0.5, { size: num * 0.66, weight: '900', color: '#ffffff', font: f });
    label(ctx, text, (r.x + 4 + num * 1.8 + r.x + r.w - 4) / 2, r.y + h / 2 + 0.5, { size: Math.min(13.5, r.w * 0.115), weight: '900', color: '#ffffff', font: f });
  }

  function update(time, dt) {
    const step = Math.min(0.05, Math.max(0, dt));
    cheer = Math.max(0, cheer - step * 1.25);
    arena.update(time);
    effects.update(step);
    fwToggle = fwToggle;
    // 两只小狗待机 + 轮流欢呼/轻点枪口
    const kA = Math.max(0, Math.sin(time * 1.5) - 0.9) * 7;
    const kB = Math.max(0, Math.sin(time * 1.5 + 2.2) - 0.9) * 7;
    dogA.update({ time: time, moving: 0.12, phase: time * 2.4, kick: kA, celebrate: cheer, hitFlash: 0 });
    dogB.update({ time: time, moving: 0.12, phase: time * 2.4 + 1.9, kick: kB, celebrate: cheer * 0.9, hitFlash: 0 });

    dogB.root.rotation.y=viewMode==='1P'?-1.57:-0.48;
    if (viewMode === '1P') {
      wantPos.set(EYE.x + Math.sin(time * 1.3) * 0.025, EYE.y + Math.sin(time * 2.1) * 0.016, EYE.z);
      wantLook.set(TARGET.x, TARGET.y + Math.sin(time * 1.7) * 0.02, TARGET.z);
      dogA.root.visible = false;
      fpRig.visible = true;
      fpRig.userData.update({ time: time, moving: 0.1, phase: time * 2.0, kick: kA * 0.25, reload: 0, airborne: false, pitch: 0, turn: 0 });
    } else {
      const a = ORBIT_A + Math.sin(time * 0.3) * ORBIT_SWING;
      const R = 6.35;
      wantPos.set(Math.sin(a) * R, 3.0 + Math.sin(time * 0.42) * 0.12, Math.cos(a) * R + 0.2);
      wantLook.set(0, 1.96, 0.1);
      dogA.root.visible = true;
      fpRig.visible = false;
    }
    const k = 1 - Math.exp(-7.5 * step);
    camPos.lerp(wantPos, k);
    camLook.lerp(wantLook, k);
    const wantFov = viewMode === '1P' ? 68 : 58;
    fov += (wantFov - fov) * Math.min(1, step * 6);
    if (Math.abs(camera.fov - fov) > 0.05) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
    camera.position.copy(camPos);
    camera.lookAt(camLook);
    dogA.root.rotation.y=dogB.root.rotation.y=camera.rotation.y;
    void tmpV;
    void fireworkCd;
  }

  function onLayout() {
    L = computeFeedLayout(engine);
    hudDirty = true;
    engine.markHud(true);
  }

  function mount() {
    mounted = true;
    // 每次回到 Feed 都重置为默认 3P 越肩环绕展示，避免沿用上次 1P 状态飞镜头
    viewMode = '3P';
    cheer = 0;
    press = null;
    fov = 58;
    effects.clear();
    dogA.root.visible = true;
    dogB.root.visible = true;
    fpRig.visible = false;
    engine.scene.add(group);
    camera.add(fpRig);
    engine.setPainter(drawHud);
    L = computeFeedLayout(engine);
    // 立即对齐相机，避免首帧从默认位置飞入
    camPos.set(Math.sin(ORBIT_A) * 6.35, 3.0, Math.cos(ORBIT_A) * 6.35 + 0.2);
    camLook.set(0, 1.96, 0.1);
    camera.position.copy(camPos);
    camera.lookAt(camLook);
    camera.fov = 58;
    camera.updateProjectionMatrix();
    engine.markHud(true);
  }

  function unmount() {
    mounted = false;
    fpRig.visible = false;
    camera.remove(fpRig);
    engine.scene.remove(group);
    engine.setPainter(null);
    press = null;
  }

  function dispose() {
    if (mounted) unmount();
    arena.dispose();
    effects.dispose();
  }

  return {
    label: '小狗CS',
    mount, unmount, onLayout, update, input, dispose,
    drawHud,
    get viewMode() { return viewMode; },
    get hudDirty() { return hudDirty; },
    clearHudDirty() { hudDirty = false; },
  };
}
