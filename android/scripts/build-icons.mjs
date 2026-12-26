#!/usr/bin/env node
/**
 * 从桌面端官方 Maltese 图标 `src-tauri/icons/icon.png` 生成 Android 启动图标与小组件小狗 Logo。
 *
 * 仅使用 Node 内置模块（fs / path / zlib），不依赖 sharp/jimp，也不修改仓库根目录 package.json 或 scripts/。
 * 用法（在仓库根目录或任意目录执行均可）：
 *   node android/scripts/build-icons.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const resDir = path.join(repoRoot, 'android', 'app', 'src', 'main', 'res');
const srcIconPath = path.join(repoRoot, 'src-tauri', 'icons', 'icon.png');

function readPng(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buf.subarray(0, 8).equals(sig)) throw new Error(`Not a PNG: ${filePath}`);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = new Uint8Array(raw.subarray(pos, pos + stride));
    pos += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 1) row[i] = (row[i] + a) & 0xff;
      else if (filter === 2) row[i] = (row[i] + b) & 0xff;
      else if (filter === 3) row[i] = (row[i] + Math.floor((a + b) / 2)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        row[i] = (row[i] + pr) & 0xff;
      }
    }
    for (let x = 0; x < width; x++) {
      const si = x * bpp;
      const di = (y * width + x) * 4;
      rgba[di] = row[si];
      rgba[di + 1] = row[si + 1];
      rgba[di + 2] = row[si + 2];
      rgba[di + 3] = bpp === 4 ? row[si + 3] : 255;
    }
    prev = row;
  }
  return { width, height, rgba };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function writePng(filePath, width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, png);
  console.log(`wrote ${path.relative(repoRoot, filePath)} (${width}x${height}, ${png.length} bytes)`);
}

/** 区域平均（box filter）缩放，支持源矩形裁剪，边缘抗锯齿好。 */
function resampleBox(srcRgba, srcW, srcH, sx0, sy0, sw, sh, outW, outH) {
  const out = new Uint8Array(outW * outH * 4);
  const scaleX = sw / outW;
  const scaleY = sh / outH;
  for (let oy = 0; oy < outH; oy++) {
    const y0 = sy0 + oy * scaleY;
    const y1 = sy0 + (oy + 1) * scaleY;
    const iy0 = Math.max(0, Math.floor(y0));
    const iy1 = Math.min(srcH - 1, Math.ceil(y1) - 1);
    for (let ox = 0; ox < outW; ox++) {
      const x0 = sx0 + ox * scaleX;
      const x1 = sx0 + (ox + 1) * scaleX;
      const ix0 = Math.max(0, Math.floor(x0));
      const ix1 = Math.min(srcW - 1, Math.ceil(x1) - 1);
      let r = 0, g = 0, b = 0, a = 0, weightSum = 0;
      for (let y = iy0; y <= iy1; y++) {
        const wy = Math.min(y1, y + 1) - Math.max(y0, y);
        if (wy <= 0) continue;
        for (let x = ix0; x <= ix1; x++) {
          const wx = Math.min(x1, x + 1) - Math.max(x0, x);
          if (wx <= 0) continue;
          const w = wx * wy;
          const si = (y * srcW + x) * 4;
          const sa = srcRgba[si + 3] / 255;
          r += srcRgba[si] * sa * w;
          g += srcRgba[si + 1] * sa * w;
          b += srcRgba[si + 2] * sa * w;
          a += sa * w;
          weightSum += w;
        }
      }
      const di = (oy * outW + ox) * 4;
      if (a > 0.00001 && weightSum > 0) {
        const alphaNorm = a / weightSum;
        out[di] = Math.round(r / a);
        out[di + 1] = Math.round(g / a);
        out[di + 2] = Math.round(b / a);
        out[di + 3] = Math.round(alphaNorm * 255);
      }
    }
  }
  return out;
}

/** 把 src 的 RGBA 以 alpha 混合到白底（opaque=true）或透明底（opaque=false）目标画布上。 */
function composite(srcRgba, srcW, srcH, dstW, dstH, offsetX, offsetY, opaque) {
  const out = new Uint8Array(dstW * dstH * 4);
  if (opaque) out.fill(255);
  for (let y = 0; y < srcH; y++) {
    const dy = y + offsetY;
    if (dy < 0 || dy >= dstH) continue;
    for (let x = 0; x < srcW; x++) {
      const dx = x + offsetX;
      if (dx < 0 || dx >= dstW) continue;
      const si = (y * srcW + x) * 4;
      const di = (dy * dstW + dx) * 4;
      const sa = srcRgba[si + 3] / 255;
      const da = out[di + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) {
        out[di + 3] = 0;
        continue;
      }
      out[di] = Math.round((srcRgba[si] * sa + out[di] * da * (1 - sa)) / outA);
      out[di + 1] = Math.round((srcRgba[si + 1] * sa + out[di + 1] * da * (1 - sa)) / outA);
      out[di + 2] = Math.round((srcRgba[si + 2] * sa + out[di + 2] * da * (1 - sa)) / outA);
      out[di + 3] = Math.round(outA * 255);
    }
  }
  return out;
}

function applyCircleMask(rgba, size) {
  const out = new Uint8Array(rgba);
  const c = size / 2;
  const r = size / 2 - 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      if (dist > r + 0.5) {
        out[(y * size + x) * 4 + 3] = 0;
      } else if (dist > r - 0.5) {
        const coverage = Math.max(0, r - dist + 0.5);
        const di = (y * size + x) * 4 + 3;
        out[di] = Math.round(out[di] * coverage);
      }
    }
  }
  return out;
}

const source = readPng(srcIconPath);
console.log(`source ${srcIconPath}: ${source.width}x${source.height}`);

const densities = [
  { dir: 'mipmap-mdpi', launcher: 48, fg: 108 },
  { dir: 'mipmap-hdpi', launcher: 72, fg: 162 },
  { dir: 'mipmap-xhdpi', launcher: 96, fg: 216 },
  { dir: 'mipmap-xxhdpi', launcher: 144, fg: 324 },
  { dir: 'mipmap-xxxhdpi', launcher: 192, fg: 432 },
];

for (const d of densities) {
  // 1) 方形/普通启动图标（白底不透明，保留原图圆角白卡与线条小狗）
  const squareSmall = resampleBox(source.rgba, source.width, source.height, 0, 0, source.width, source.height, d.launcher, d.launcher);
  const squareOpaque = composite(squareSmall, d.launcher, d.launcher, d.launcher, d.launcher, 0, 0, true);
  writePng(path.join(resDir, d.dir, 'ic_launcher.png'), d.launcher, d.launcher, squareOpaque);

  // 2) 圆形启动图标（圆形裁切 + 透明外圈）
  const roundIcon = applyCircleMask(squareOpaque, d.launcher);
  writePng(path.join(resDir, d.dir, 'ic_launcher_round.png'), d.launcher, d.launcher, roundIcon);

  // 3) 自适应图标前景：108x108 画布，图标主体缩放到 72%（约 78dp）居中，落在 66dp 安全区内
  const fgIconSize = Math.round(d.fg * 0.66);
  const fgInner = resampleBox(source.rgba, source.width, source.height, 0, 0, source.width, source.height, fgIconSize, fgIconSize);
  const fgCanvas = composite(fgInner, fgIconSize, fgIconSize, d.fg, d.fg, Math.floor((d.fg - fgIconSize) / 2), Math.floor((d.fg - fgIconSize) / 2), false);
  writePng(path.join(resDir, d.dir, 'ic_launcher_foreground.png'), d.fg, d.fg, fgCanvas);
}

// 4) 小组件顶部小狗图标 ic_widget_dog：直接复用 assets/pets/avatars/duo.png（160x160 真透明底牵手双狗原图）
const duoDogSrc = path.join(repoRoot, 'assets', 'pets', 'avatars', 'duo.png');
const dogOut = path.join(resDir, 'drawable-nodpi', 'ic_widget_dog.png');
fs.mkdirSync(path.dirname(dogOut), { recursive: true });
fs.copyFileSync(duoDogSrc, dogOut);
console.log(`copied ${path.relative(repoRoot, duoDogSrc)} -> ${path.relative(repoRoot, dogOut)}`);
// 5) 保留一份 drawable-nodpi/ic_launcher.png 以便任何旧引用（若有）也使用 Maltese 官方图标而非几何占位
const fallback192 = resampleBox(source.rgba, source.width, source.height, 0, 0, source.width, source.height, 192, 192);
writePng(path.join(resDir, 'drawable-nodpi', 'ic_launcher.png'), 192, 192, composite(fallback192, 192, 192, 192, 192, 0, 0, true));
