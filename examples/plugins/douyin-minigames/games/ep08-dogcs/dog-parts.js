// 小狗部件共享几何体、材质缓存与小工具
import {
  BoxGeometry, CanvasTexture, ConeGeometry, CylinderGeometry, LinearFilter, Mesh, MeshBasicMaterial,
  MeshLambertMaterial, RingGeometry, SphereGeometry, SRGBColorSpace, TorusGeometry,
} from 'three';

// Flatten the chin and widen the cheeks on a continuous surface.
export const G = {
  barrel: new CylinderGeometry(0.075, 0.09, 0.52, 10),
  barrelLong: new CylinderGeometry(0.06, 0.08, 0.86, 10),
  tank: new SphereGeometry(0.15, 12, 10),
  grip: new BoxGeometry(0.1, 0.2, 0.13),
  nozzle: new CylinderGeometry(0.06, 0.045, 0.08, 10),
  ball: new SphereGeometry(0.115, 12, 10),
  ring: new RingGeometry(0.56, 0.72, 28),
};

const MAT_CACHE = {};
export function lam(key, color) {
  const k = key + ':' + color;
  if (!MAT_CACHE[k]) MAT_CACHE[k] = new MeshLambertMaterial({ color: color });
  return MAT_CACHE[k];
}
export function basic(key, color, opacity) {
  const k = key + ':' + color + ':' + (opacity === undefined ? 1 : opacity);
  if (!MAT_CACHE[k]) MAT_CACHE[k] = new MeshBasicMaterial({ color: color, transparent: opacity !== undefined && opacity < 1, opacity: opacity === undefined ? 1 : opacity });
  return MAT_CACHE[k];
}

let starTexture = null;
export function getStarTexture() {
  if (starTexture) return starTexture;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const x = c.getContext('2d');
  x.translate(32, 32);
  x.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? 29 : 13;
    const a = -Math.PI / 2 + i * Math.PI / 5;
    if (i === 0) x.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else x.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  x.closePath();
  x.fillStyle = '#ffe14d';
  x.fill();
  x.lineWidth = 4;
  x.strokeStyle = '#ff9f1c';
  x.stroke();
  starTexture = new CanvasTexture(c);
  starTexture.colorSpace = SRGBColorSpace;
  starTexture.generateMipmaps = false;
  starTexture.minFilter = LinearFilter;
  return starTexture;
}

export function add(parent, geo, mat, x, y, z, rx, ry, rz, sx, sy, sz) {
  const m = new Mesh(geo, mat);
  m.position.set(x || 0, y || 0, z || 0);
  if (rx || ry || rz) m.rotation.set(rx || 0, ry || 0, rz || 0);
  if (sx !== undefined) m.scale.set(sx, sy === undefined ? sx : sy, sz === undefined ? sx : sz);
  parent.add(m);
  return m;
}
