// 发布产物字符串扫描：确认 exe/安装包里没有本机私有路径。
//
// 用法：
//   node scripts/verify-release-binary.mjs <file> [<file> ...]
//   node scripts/verify-release-binary.mjs --extra "私有字面量" <file>
//
// 扫描方式：
//   - ASCII/UTF-8：按 latin1 逐字节解码（ASCII 在 UTF-8 中字节一致），大小写不敏感；
//   - UTF-16LE：分别按 offset 0 / 1 两种对齐解码，覆盖 Windows 宽字符常量。
//
// 默认黑名单（全部按环境计算，不写死具体用户名）：
//   - F:\Strata（忽略大小写）
//   - C:\Users\<当前用户名>
//   - C:\Users\Administrator
//   - %USERPROFILE%\Desktop（桌面快捷方式绝对路径前缀）
//   - F:\temp\maltese-t33（本次验收用的构建临时目录）
//
// 退出码：0 = 全部 0 命中；1 = 命中或参数/文件错误。

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";

const MAX_OFFSETS_PER_ENCODING = 5;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 默认黑名单：优先用系统/环境变量推导当前用户名，绝不写死某个账号。 */
export function defaultForbiddenPatterns(env = process.env, userInfoImpl = userInfo) {
  const patterns = [{ label: "Strata 私有目录", needle: "F:\\Strata" }];

  let username = "";
  try {
    username = userInfoImpl().username || "";
  } catch {
    username = "";
  }
  if (!username) username = env.USERNAME || "";
  if (username) {
    patterns.push({ label: `当前用户目录（${username}）`, needle: `C:\\Users\\${username}` });
  }

  patterns.push({ label: "Administrator 用户目录", needle: "C:\\Users\\Administrator" });
  // 任意用户目录：覆盖 8.3 短路径（C:\Users\ADMINI~1\...）与其它账号，
  // 避免发布包里漏出构建机用户名。
  patterns.push({ label: "任意用户目录", needle: "C:\\Users\\" });

  if (env.USERPROFILE) {
    patterns.push({ label: "桌面快捷方式目录", needle: `${env.USERPROFILE}\\Desktop` });
  }

  patterns.push({ label: "T-33 构建临时目录", needle: "F:\\temp\\maltese-t33" });
  return patterns;
}

function collectMatches(text, needle) {
  if (!text || !needle) return { count: 0, offsets: [] };
  const regex = new RegExp(escapeRegExp(needle), "gi");
  const offsets = [];
  let count = 0;
  for (const match of text.matchAll(regex)) {
    count += 1;
    if (offsets.length < MAX_OFFSETS_PER_ENCODING) offsets.push(match.index ?? 0);
  }
  return { count, offsets };
}

/**
 * 扫描一个 Buffer。
 * @returns {{pattern: string, label: string, asciiUtf8: {count: number, offsets: number[]},
 *            utf16le: {count: number, offsets: number[]}}[]}
 */
export function scanBuffer(buffer, patterns = defaultForbiddenPatterns()) {
  const asciiText = buffer.toString("latin1");
  const evenLength = buffer.length - (buffer.length % 2);
  const utf16Even = buffer.subarray(0, evenLength).toString("utf16le");
  const oddLength = buffer.length > 1 ? buffer.length - 1 - ((buffer.length - 1) % 2) : 0;
  const utf16Odd = oddLength > 0 ? buffer.subarray(1, 1 + oddLength).toString("utf16le") : "";

  const results = [];
  for (const { label, needle } of patterns) {
    const ascii = collectMatches(asciiText, needle);
    const even = collectMatches(utf16Even, needle);
    const odd = collectMatches(utf16Odd, needle);
    const utf16Offsets = [];
    for (const offset of even.offsets.slice(0, MAX_OFFSETS_PER_ENCODING)) {
      utf16Offsets.push(offset * 2);
    }
    for (const offset of odd.offsets.slice(0, MAX_OFFSETS_PER_ENCODING)) {
      utf16Offsets.push(1 + offset * 2);
    }
    const utf16count = even.count + odd.count;
    results.push({
      label,
      pattern: needle,
      asciiUtf8: ascii,
      utf16le: {
        count: utf16count,
        offsets: utf16Offsets.slice(0, MAX_OFFSETS_PER_ENCODING),
      },
    });
  }
  return results;
}

/** 扫描单个文件；返回 {hits, size}。 */
export function scanFile(filePath, patterns = defaultForbiddenPatterns()) {
  const stats = statSync(filePath);
  if (!stats.isFile()) throw new Error(`不是文件：${filePath}`);
  const buffer = readFileSync(filePath);
  const results = scanBuffer(buffer, patterns);
  const hits = results.filter((item) => item.asciiUtf8.count > 0 || item.utf16le.count > 0);
  return { hits, size: stats.size, total: buffer.length };
}

function formatBytes(size) {
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${size} B`;
}

function printUsage() {
  console.error(
    [
      "用法：node scripts/verify-release-binary.mjs <file> [<file> ...] [--extra <字面量>]",
      "",
      "同时扫描 ASCII/UTF-8 与 UTF-16LE（两种对齐），大小写不敏感。",
      "命中任一黑名单字面量时退出码为 1。",
    ].join("\n"),
  );
}

function main(argv) {
  const files = [];
  const extra = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--extra") {
      const value = argv[index + 1];
      if (!value) {
        console.error("[verify-release-binary] --extra 缺少值");
        return 2;
      }
      extra.push(value);
      index += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      printUsage();
      return 0;
    }
    if (arg.startsWith("--")) {
      console.error(`[verify-release-binary] 未知参数：${arg}`);
      printUsage();
      return 2;
    }
    files.push(arg);
  }

  if (files.length === 0) {
    printUsage();
    return 2;
  }

  const patterns = [
    ...defaultForbiddenPatterns(),
    ...extra.map((needle) => ({ label: `自定义：${needle}`, needle })),
  ];

  let failed = false;
  console.log(`[verify-release-binary] 扫描 ${files.length} 个文件，黑名单 ${patterns.length} 条`);
  for (const file of files) {
    const absolute = resolve(file);
    if (!existsSync(absolute)) {
      console.error(`  ✗ 找不到文件：${absolute}`);
      failed = true;
      continue;
    }
    const { hits, size } = scanFile(absolute, patterns);
    console.log(`  ${basename(absolute)} (${formatBytes(size)})`);
    if (hits.length === 0) {
      console.log("    ASCII/UTF-8: 0 命中；UTF-16LE: 0 命中");
      continue;
    }
    failed = true;
    for (const hit of hits) {
      console.error(
        `    ✗ [${hit.label}] ${hit.pattern} → ASCII/UTF-8 ${hit.asciiUtf8.count} 次` +
          `（偏移 ${hit.asciiUtf8.offsets.join(", ") || "-"}），` +
          `UTF-16LE ${hit.utf16le.count} 次（偏移 ${hit.utf16le.offsets.join(", ") || "-"}）`,
      );
    }
  }

  if (failed) {
    console.error("[verify-release-binary] 失败：发现本机私有路径残留");
    return 1;
  }
  console.log("[verify-release-binary] 通过：0 命中");
  return 0;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
