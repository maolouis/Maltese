#!/usr/bin/env node
// T-33 发布验收：扫描发布 exe，确认没有写死开发机的本机路径 / 用户名。
//
// 用法：node scripts/verify-portable-strings.mjs [exe 路径]
// 默认查 release 目录里的 maltese-assistant.exe。
// 命中任何一条即以非零码退出，发版流程必须停。
import fs from "node:fs";
import path from "node:path";

const DEFAULT_EXE = path.resolve("release", "maltese-assistant.exe");
const exe = path.resolve(process.argv[2] || DEFAULT_EXE);
if (!fs.existsSync(exe)) {
  console.error(`[portable] 找不到 exe：${exe}`);
  process.exit(2);
}

// UTF-8 / ASCII 与 UTF-16LE 两种编码都要查：Rust 字符串常量在 PE 里两种都可能出现。
const NEEDLES = [
  "F:\\Strata",
  "F:/Strata",
  "C:\\Users\\",
  "C:/Users/",
  "\\Users\\Administrator",
];

const buffer = fs.readFileSync(exe);
const haystacks = [buffer.toString("latin1"), buffer.toString("utf16le")];
// Rust 把依赖源码路径（C:\Users\<user>\.cargo\registry\...）编进 panic location，
// 这是工具链产物、不是产品写死的路径；扫描时跳过这类上下文。
const TOOLCHAIN_CONTEXT = [
  ".cargo\\registry",
  ".cargo/registry",
  "\\registry\\src\\",
  "/registry/src/",
  "\\rustc\\",
  "/rustc/",
];
const hits = [];
for (const needle of NEEDLES) {
  for (const text of haystacks) {
    let index = text.indexOf(needle);
    while (index !== -1) {
      const context = text.slice(Math.max(0, index - 80), index + needle.length + 120);
      if (!TOOLCHAIN_CONTEXT.some((marker) => context.includes(marker))) {
        hits.push(needle);
        break;
      }
      index = text.indexOf(needle, index + 1);
    }
    if (hits.includes(needle)) break;
  }
}

if (hits.length > 0) {
  console.error(`[portable] ${path.basename(exe)} 仍包含本机路径：${hits.join(", ")}`);
  process.exit(1);
}
console.log(`[portable] ${path.basename(exe)} 未发现本机路径 / 用户名，通过。`);
