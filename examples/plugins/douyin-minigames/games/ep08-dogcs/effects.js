// 池化特效：水弹/毛球抛射体、泡泡爆散粒子、水弹烟花与彩纸
import { Group, Mesh, MeshBasicMaterial, SphereGeometry, Sprite, SpriteMaterial } from 'three';
import { getStarTexture } from './dog-parts.js';

const COLORS = {
  blue: 0x7fdcff, pink: 0xffa3c2, yellow: 0xffe27a, white: 0xffffff, mint: 0x9ff5c8, purple: 0xc7b2ff, orange: 0xffb066,
};
const COLOR_KEYS = Object.keys(COLORS);

export function createEffects() {
  const group = new Group();
  const sphereGeo = new SphereGeometry(1, 8, 6);
  const matCache = {};
  function mat(key, opacity) {
    const k = key + ':' + opacity;
    if (!matCache[k]) {
      matCache[k] = new MeshBasicMaterial({ color: COLORS[key], transparent: opacity < 1, opacity: opacity, depthWrite: opacity >= 1 });
    }
    return matCache[k];
  }

  // ---------------- 抛射体（水弹 / 毛球）
  const BULLET_POOL = 44;
  const bullets = [];
  for (let i = 0; i < BULLET_POOL; i++) {
    const g = new Group();
    const core = new Mesh(sphereGeo, mat('white', 0.95));
    core.scale.setScalar(0.115);
    const halo = new Mesh(sphereGeo, mat('blue', 0.55));
    halo.scale.setScalar(0.2);
    g.add(core); g.add(halo);
    g.visible = false;
    group.add(g);
    bullets.push({ g, core, halo, active: false });
  }
  let bulletCursor = 0;

  function acquireBullet(team) {
    let slot = null;
    for (let i = 0; i < BULLET_POOL; i++) {
      const b = bullets[(bulletCursor + i) % BULLET_POOL];
      if (!b.active) { slot = b; bulletCursor = (bulletCursor + i + 1) % BULLET_POOL; break; }
    }
    if (!slot) { slot = bullets[bulletCursor]; bulletCursor = (bulletCursor + 1) % BULLET_POOL; }
    slot.active = true;
    slot.g.visible = true;
    const key = team === 'CT' ? 'blue' : 'pink';
    slot.halo.material = mat(key, 0.55);
    slot.core.material = mat(team === 'CT' ? 'white' : 'yellow', 0.95);
    return slot;
  }
  function placeBullet(slot, x, y, z, scale) {
    slot.g.position.set(x, y, z);
    slot.g.scale.setScalar(scale || 1);
  }
  function releaseBullet(slot) {
    if (!slot) return;
    slot.active = false;
    slot.g.visible = false;
  }
  function clearBullets() {
    for (const b of bullets) { b.active = false; b.g.visible = false; }
  }

  // ---------------- 粒子池
  const PARTICLE_POOL = 130;
  const particles = [];
  for (let i = 0; i < PARTICLE_POOL; i++) {
    const m = new Mesh(sphereGeo, mat('blue', 0.85));
    m.visible = false;
    group.add(m);
    particles.push({ m, active: false, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 1, size: 0.15, grav: 9, drag: 0.985, star: false, spin: 0 });
  }
  // 星星精灵池
  const STAR_POOL = 18;
  const stars = [];
  const starTex = getStarTexture();
  for (let i = 0; i < STAR_POOL; i++) {
    const sm = new SpriteMaterial({ map: starTex, transparent: true, depthWrite: false });
    const sp = new Sprite(sm);
    sp.visible = false;
    group.add(sp);
    stars.push({ sp, active: false, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 1, size: 0.36, grav: 2.5 });
  }
  let pCursor = 0;
  let sCursor = 0;

  function emitParticle(x, y, z, vx, vy, vz, colorKey, size, life, grav, drag) {
    let p = null;
    for (let i = 0; i < PARTICLE_POOL; i++) {
      const q = particles[(pCursor + i) % PARTICLE_POOL];
      if (!q.active) { p = q; pCursor = (pCursor + i + 1) % PARTICLE_POOL; break; }
    }
    if (!p) { p = particles[pCursor]; pCursor = (pCursor + 1) % PARTICLE_POOL; }
    p.active = true;
    p.m.visible = true;
    p.m.material = mat(colorKey, 0.86);
    p.m.position.set(x, y, z);
    p.vx = vx; p.vy = vy; p.vz = vz;
    p.life = 0; p.maxLife = life; p.size = size;
    p.grav = grav === undefined ? 9 : grav;
    p.drag = drag === undefined ? 0.985 : drag;
    p.m.scale.setScalar(0.01);
    return p;
  }
  function emitStar(x, y, z, vx, vy, vz, size, life) {
    let s = null;
    for (let i = 0; i < STAR_POOL; i++) {
      const q = stars[(sCursor + i) % STAR_POOL];
      if (!q.active) { s = q; sCursor = (sCursor + i + 1) % STAR_POOL; break; }
    }
    if (!s) { s = stars[sCursor]; sCursor = (sCursor + 1) % STAR_POOL; }
    s.active = true;
    s.sp.visible = true;
    s.sp.position.set(x, y, z);
    s.vx = vx; s.vy = vy; s.vz = vz;
    s.life = 0; s.maxLife = life; s.size = size;
    s.sp.scale.setScalar(0.01);
    return s;
  }

  // 命中泡泡爆散（健康无血腥）
  function burst(x, y, z, colorKey, count, power) {
    const n = count || 10;
    const pw = power || 2.6;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.5;
      const el = Math.random() * Math.PI - Math.PI * 0.5;
      const sp = pw * (0.45 + Math.random() * 0.75);
      emitParticle(
        x, y, z,
        Math.cos(a) * Math.cos(el) * sp,
        Math.abs(Math.sin(el)) * sp * 0.9 + 0.8,
        Math.sin(a) * Math.cos(el) * sp,
        i % 4 === 0 ? 'white' : colorKey,
        0.075 + Math.random() * 0.085,
        0.34 + Math.random() * 0.32,
        7.5
      );
    }
  }

  // 淘汰：一大团泡泡 + 转圈星星
  function pop(x, y, z, colorKey) {
    burst(x, y, z, colorKey, 22, 4.2);
    for (let i = 0; i < 5; i++) {
      const a = i / 5 * Math.PI * 2;
      emitStar(x, y + 0.2, z, Math.cos(a) * 2.0, 2.4 + Math.random() * 0.8, Math.sin(a) * 2.0, 0.42, 0.75);
    }
  }

  // 水弹烟花（Feed / 胜利庆祝）
  function firework(x, y, z, team) {
    const main = team === 'T' ? 'pink' : 'blue';
    const cols = [main, 'yellow', 'white', 'mint', 'purple'];
    const n = 30;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const b = Math.acos(1 - 2 * ((i * 0.37) % 1));
      const sp = 5.2 + Math.random() * 1.6;
      emitParticle(
        x, y, z,
        Math.sin(b) * Math.cos(a) * sp,
        Math.cos(b) * sp + 1.5,
        Math.sin(b) * Math.sin(a) * sp,
        cols[i % cols.length],
        0.085 + Math.random() * 0.07,
        0.9 + Math.random() * 0.5,
        4.2, 0.972
      );
    }
    for (let i = 0; i < 5; i++) {
      const a = i / 5 * Math.PI * 2 + 0.4;
      emitStar(x, y, z, Math.cos(a) * 2.6, 1.8 + Math.random() * 1.2, Math.sin(a) * 2.6, 0.5, 0.9);
    }
  }

  function update(dt) {
    for (const p of particles) {
      if (!p.active) continue;
      p.life += dt;
      if (p.life >= p.maxLife) { p.active = false; p.m.visible = false; continue; }
      p.vy -= p.grav * dt;
      const d = Math.pow(p.drag, dt * 60);
      p.vx *= d; p.vz *= d;
      p.m.position.x += p.vx * dt;
      p.m.position.y += p.vy * dt;
      p.m.position.z += p.vz * dt;
      const t = p.life / p.maxLife;
      const s = p.size * (t < 0.15 ? t / 0.15 : 1 - (t - 0.15) * 0.55);
      p.m.scale.setScalar(Math.max(0.001, s));
    }
    for (const s of stars) {
      if (!s.active) continue;
      s.life += dt;
      if (s.life >= s.maxLife) { s.active = false; s.sp.visible = false; continue; }
      s.vy -= s.grav * dt;
      s.sp.position.x += s.vx * dt;
      s.sp.position.y += s.vy * dt;
      s.sp.position.z += s.vz * dt;
      const t = s.life / s.maxLife;
      const sc = s.size * (t < 0.2 ? t / 0.2 : 1 - (t - 0.2) * 0.5) * 2.2;
      s.sp.material.rotation = s.life * 3.5;
      s.sp.scale.set(sc, sc, 1);
    }
  }

  function clear() {
    for (const p of particles) { p.active = false; p.m.visible = false; }
    for (const s of stars) { s.active = false; s.sp.visible = false; }
    clearBullets();
  }

  function dispose() {
    sphereGeo.dispose();
    for (const k in matCache) matCache[k].dispose();
    for (const s of stars) s.sp.material.dispose();
  }

  return {
    group, acquireBullet, placeBullet, releaseBullet, clearBullets,
    burst, pop, firework, update, clear, dispose, COLORS,
  };
}
