// 渲染引擎：WebGL 3D 场景 + 独立 HUD 离屏 Canvas（CanvasTexture 叠加），安全区布局与坐标换算
import {
  Matrix4, CanvasTexture, Color, Fog, LinearFilter, Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera,
  PlaneGeometry, Scene, SRGBColorSpace, WebGLRenderer,
} from 'three';
import { resolveSafeRegions, safeBox as computeSafeBox } from './safe-layout.js';

const HUD_MIN_INTERVAL = 42;

export function createEngine(canvas) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  renderer.autoClear = false;

  const turn = new Matrix4().makeRotationZ(-Math.PI/2);
  const normal = new Matrix4();
  const scene = new Scene();
  scene.background = new Color(0xa6e2ff);
  scene.fog = new Fog(0xc6eeff, 46, 98);
  const camera = new PerspectiveCamera(58, 1, 0.08, 170);
  scene.add(camera);

  function makeHudTexture(src) {
    const t = new CanvasTexture(src);
    t.colorSpace = SRGBColorSpace;
    t.minFilter = LinearFilter;
    t.magFilter = LinearFilter;
    t.generateMipmaps = false;
    return t;
  }

  const hudCanvas = document.createElement('canvas');
  hudCanvas.width = 720;
  hudCanvas.height = 1560;
  const hudCtx = hudCanvas.getContext('2d', { alpha: true });
  let hudTex = makeHudTexture(hudCanvas);

  const overlay = new Scene();
  const overlayCam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 5);
  overlayCam.position.z = 1;
  const overlayGeo = new PlaneGeometry(2, 2);
  const overlayMat = new MeshBasicMaterial({ map: hudTex, transparent: true, depthTest: false, depthWrite: false });
  const overlayMesh = new Mesh(overlayGeo, overlayMat);
  overlay.add(overlayMesh);

  let width = 1;
  let height = 1;
  let ratio = 1;
  let regions = null;
  let box = null;
  let sceneName = 'feed';
  let font = 'sans-serif';
  let painter = null;
  let dirty = true;
  let forceNext = true;
  let lastPaintAt = 0;
  let contextLost = false;

  function resizeHud() {
    const w = Math.min(2048, Math.max(1, Math.round(width * ratio)));
    const h = Math.min(2048, Math.max(1, Math.round(height * ratio)));
    if (hudCanvas.width === w && hudCanvas.height === h) return;
    hudTex.dispose();
    hudCanvas.width = w;
    hudCanvas.height = h;
    hudTex = makeHudTexture(hudCanvas);
    overlayMat.map = hudTex;
    overlayMat.needsUpdate = true;
  }

  function paintNow() {
    if (!painter || !regions) return;
    const sx = hudCanvas.width / width;
    const sy = hudCanvas.height / height;
    hudCtx.setTransform(1, 0, 0, 1, 0, 0);
    hudCtx.clearRect(0, 0, hudCanvas.width, hudCanvas.height);
    hudCtx.setTransform(sx, 0, 0, sy, 0, 0);
    const info = { w: width, h: height, box: box, regions: regions, safe: regions.safe, avoids: regions.avoids, font: font };
    try {
      painter(hudCtx, info);
    } catch (e) {
      console.warn('[engine] hud paint error', e);
    }
    hudTex.needsUpdate = true;
    dirty = false;
    forceNext = false;
    lastPaintAt = performance.now();
  }

  const onLost = (event) => {
    try { event.preventDefault(); } catch (e) {}
    contextLost = true;
  };
  const onRestored = () => {
    contextLost = false;
    dirty = true;
    forceNext = true;
  };
  canvas.addEventListener('webglcontextlost', onLost, false);
  canvas.addEventListener('webglcontextrestored', onRestored, false);

  return {
    canvas: canvas,
    renderer: renderer,
    scene: scene,
    camera: camera,
    get width() { return width; },
    get height() { return height; },
    get pixelRatio() { return ratio; },
    get regions() { return regions; },
    get box() { return box; },
    get font() { return font; },
    get sceneName() { return sceneName; },
    get contextLost() { return contextLost; },

    setFont(value) {
      font = value || 'sans-serif';
      dirty = true;
      forceNext = true;
    },

    setPainter(fn) {
      painter = fn;
      dirty = true;
      forceNext = true;
    },

    markHud(force) {
      dirty = true;
      if (force) forceNext = true;
    },

    // 每帧调用：节流上传 HUD CanvasTexture
    flushHud(now) {
      if (!dirty) return;
      if (!forceNext && now - lastPaintAt < HUD_MIN_INTERVAL) return;
      paintNow();
    },

    paintHudNow() {
      paintNow();
    },

    layout(snapshot, scene) {
      const w = Math.max(1, window.innerWidth || 1);
      const h = Math.max(1, window.innerHeight || 1);
      const r = Math.min(window.devicePixelRatio || 1, 1.5);
      if (width !== w || height !== h || ratio !== r) {
        width = w;
        height = h;
        ratio = r;
        renderer.setPixelRatio(ratio);
        renderer.setSize(width, height, false);
        resizeHud();
      }
      const vp = { left: 0, top: 0, right: width, bottom: height };
      regions = resolveSafeRegions(vp, snapshot || null, scene || 'feed');
      box = computeSafeBox(regions, null, scene || 'feed', {
        minWidth: Math.min(160, width * 0.45),
        minHeight: Math.min(140, height * 0.45),
        fallbackToSafe: true,
      });
      sceneName = scene || 'feed';
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      dirty = true;
      forceNext = true;
    },

    render() {
      if (contextLost) return;
      const now = performance.now();
      renderer.clear();
      if (this.rotated) {
        normal.copy(camera.projectionMatrix);
        camera.projectionMatrix.premultiply(turn);
      }
      renderer.render(scene, camera);
      if (this.rotated) camera.projectionMatrix.copy(normal);
      renderer.clearDepth();
      renderer.render(overlay, overlayCam);
      void now;
    },

    // 屏幕坐标 → 画布内 CSS 像素（超界返回 null 之外仍给数值，由场景判定）
    toCanvasPos(uv) {
      return { x: uv.x * width, y: uv.y * height };
    },

    dispose() {
      canvas.removeEventListener('webglcontextlost', onLost, false);
      canvas.removeEventListener('webglcontextrestored', onRestored, false);
      hudTex.dispose();
      overlayGeo.dispose();
      overlayMat.dispose();
      renderer.dispose();
    },
  };
}
