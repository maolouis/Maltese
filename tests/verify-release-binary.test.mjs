import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  KNOWN_REDACTION_CONSTANTS,
  defaultForbiddenPatterns,
  scanBuffer,
  scanFile,
} from "../scripts/verify-release-binary.mjs";

const script = fileURLToPath(new URL("../scripts/verify-release-binary.mjs", import.meta.url));
// `src-tauri/src/agent_tools.rs` 的 `redact_user_home()` 编译后字符串池相邻片段。
const REDACTION_CONSTANT_CONTEXT = "<user>C:\\Users\\C:/Users/";
const noDesktopEnv = {};

function testUser() {
  return { username: "alice" };
}

function utf16le(text) {
  return Buffer.from(text, "utf16le");
}

test("ASCII/UTF-8 扫描命中 F:\\Strata 且忽略大小写", () => {
  const buffer = Buffer.from("prefix f:\\strata\\bin\\strata.cmd suffix", "utf8");
  const results = scanBuffer(buffer, [{ label: "strata", needle: "F:\\Strata" }]);
  assert.equal(results[0].asciiUtf8.count, 1);
  assert.equal(results[0].utf16le.count, 0);
});

test("UTF-16LE 扫描在奇偶两种对齐下都能命中用户目录", () => {
  const text = "C:\\Users\\Administrator\\Desktop\\Maltese.lnk";
  const even = Buffer.concat([Buffer.from([0x41, 0x42]), utf16le(text)]);
  const odd = Buffer.concat([Buffer.from([0x41]), utf16le(text)]);
  const patterns = [{ label: "admin", needle: "C:\\Users\\Administrator" }];
  assert.equal(scanBuffer(even, patterns)[0].utf16le.count, 1);
  assert.equal(scanBuffer(odd, patterns)[0].utf16le.count, 1);
});

test("干净二进制 0 命中，默认黑名单由环境推导而不是写死", () => {
  const clean = Buffer.from("Maltese assistant build with no private paths", "utf8");
  const results = scanBuffer(clean, defaultForbiddenPatterns({ USERPROFILE: "D:\\Users\\alice" }, () => ({
    username: "alice",
  })));
  assert.deepEqual(
    results.map((item) => item.asciiUtf8.count + item.utf16le.count),
    results.map(() => 0),
  );
  const labels = defaultForbiddenPatterns({ USERPROFILE: "D:\\Users\\alice" }, () => ({
    username: "alice",
  })).map((item) => item.needle);
  assert.ok(labels.includes("C:\\Users\\alice"));
  assert.ok(labels.includes("C:\\Users\\Administrator"));
  assert.ok(labels.includes("F:\\Strata"));
});

test("CLI 对命中文件返回 1，对干净文件返回 0", () => {
  const root = mkdtempSync(join(tmpdir(), "maltese-binary-scan-"));
  try {
    const dirty = join(root, "dirty.bin");
    const clean = join(root, "clean.bin");
    writeFileSync(dirty, Buffer.from("...F:\\Strata\\bin\\strata.cmd...", "utf8"));
    writeFileSync(clean, Buffer.from("Maltese release", "utf8"));

    const dirtyRun = spawnSync(process.execPath, [script, dirty], { encoding: "utf8" });
    assert.equal(dirtyRun.status, 1, dirtyRun.stderr);
    assert.match(dirtyRun.stderr, /Strata 私有目录/);

    const cleanRun = spawnSync(process.execPath, [script, clean], { encoding: "utf8" });
    assert.equal(cleanRun.status, 0, cleanRun.stderr);
    assert.match(cleanRun.stdout, /0 命中/);

    const scan = scanFile(clean);
    assert.equal(scan.hits.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function hitsFor(results, pattern) {
  return results.find((item) => item.pattern === pattern);
}

test("redact_user_home 脱敏常量精确上下文豁免 1 处，0 阻塞命中", () => {
  const buffer = Buffer.from(
    `prefix\u0000USERPROFILEHOME%USERPROFILE%${REDACTION_CONSTANT_CONTEXT}\u0000suffix`,
    "utf8",
  );
  const results = scanBuffer(buffer, defaultForbiddenPatterns(noDesktopEnv, testUser));
  const userDir = hitsFor(results, "C:\\Users\\");
  assert.equal(userDir.asciiUtf8.count, 0);
  assert.equal(userDir.asciiUtf8.exempted, 1);
  assert.deepEqual(userDir.asciiUtf8.exemptedLabels, ["redact_user_home 脱敏常量"]);
  assert.equal(
    results.every((item) => item.asciiUtf8.count === 0 && item.utf16le.count === 0),
    true,
  );
  assert.deepEqual(
    KNOWN_REDACTION_CONSTANTS.map((item) => item.context),
    [REDACTION_CONSTANT_CONTEXT],
  );
});

test("真实用户路径与孤立 C:\\Users\\ 仍然拦截", () => {
  const patterns = defaultForbiddenPatterns(noDesktopEnv, testUser);

  const realPath = scanBuffer(Buffer.from("C:\\Users\\alice\\AppData\\Local\\Maltese", "utf8"), patterns);
  assert.equal(hitsFor(realPath, "C:\\Users\\").asciiUtf8.count, 1);
  assert.equal(hitsFor(realPath, "C:\\Users\\alice").asciiUtf8.count, 1);

  const orphanPrefix = scanBuffer(Buffer.from("... <user> C:\\Users\\ ...", "utf8"), patterns);
  assert.equal(hitsFor(orphanPrefix, "C:\\Users\\").asciiUtf8.count, 1);

  const administrator = scanBuffer(Buffer.from("C:\\Users\\Administrator\\Desktop", "utf8"), patterns);
  assert.equal(hitsFor(administrator, "C:\\Users\\Administrator").asciiUtf8.count, 1);
});

test("不完整/非相邻的脱敏片段不被豁免", () => {
  const patterns = defaultForbiddenPatterns(noDesktopEnv, testUser);
  const incomplete = [
    "<user>C:\\Users\\", // 缺 C:/Users/
    "C:\\Users\\C:/Users/", // 缺 <user>
    "<user> C:\\Users\\ C:/Users/", // 三段不相邻
  ];
  for (const text of incomplete) {
    const results = scanBuffer(Buffer.from(text, "utf8"), patterns);
    assert.equal(hitsFor(results, "C:\\Users\\").asciiUtf8.count, 1, `应拦截：${text}`);
    assert.equal(hitsFor(results, "C:\\Users\\").asciiUtf8.exempted, 0, `不应豁免：${text}`);
  }

  // 常量片段前后有其它字节不影响豁免判定（只看三段是否完整相邻）。
  const padded = scanBuffer(Buffer.from(`X${REDACTION_CONSTANT_CONTEXT}Y`, "utf8"), patterns);
  assert.equal(hitsFor(padded, "C:\\Users\\").asciiUtf8.count, 0);
  assert.equal(hitsFor(padded, "C:\\Users\\").asciiUtf8.exempted, 1);
});

test("UTF-16LE 宽字符脱敏常量同样豁免，真实宽字符路径仍拦截", () => {
  const patterns = defaultForbiddenPatterns(noDesktopEnv, testUser);

  for (const padding of [2, 1]) {
    const constant = Buffer.concat([
      Buffer.alloc(padding, 0x41),
      utf16le(`%USERPROFILE%${REDACTION_CONSTANT_CONTEXT}`),
    ]);
    const results = scanBuffer(constant, patterns);
    assert.equal(hitsFor(results, "C:\\Users\\").utf16le.count, 0);
    assert.equal(hitsFor(results, "C:\\Users\\").utf16le.exempted, 1);
  }

  const realPath = scanBuffer(utf16le("C:\\Users\\alice\\Desktop"), patterns);
  assert.equal(hitsFor(realPath, "C:\\Users\\").utf16le.count, 1);
  assert.equal(hitsFor(realPath, "C:\\Users\\").utf16le.exempted, 0);
});

test("scanFile 默认规则继承脱敏常量例外（build-windows 同一入口）", () => {
  const root = mkdtempSync(join(tmpdir(), "maltese-scanfile-exempt-"));
  try {
    const file = join(root, "redaction-constant.bin");
    writeFileSync(file, Buffer.from(`%USERPROFILE%${REDACTION_CONSTANT_CONTEXT}`, "utf8"));
    const scan = scanFile(file, defaultForbiddenPatterns(noDesktopEnv, testUser));
    assert.equal(scan.hits.length, 0);
    assert.equal(scan.exemptions.asciiUtf8, 1);
    assert.equal(scan.exemptions.utf16le, 0);
    assert.deepEqual(scan.exemptions.labels, ["redact_user_home 脱敏常量"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI：仅含脱敏常量精确上下文的文件 exit 0 并明示豁免 1 处", () => {
  const root = mkdtempSync(join(tmpdir(), "maltese-redaction-exempt-"));
  try {
    const constant = join(root, "redaction-constant.bin");
    writeFileSync(
      constant,
      Buffer.from(`USERPROFILEHOME%USERPROFILE%${REDACTION_CONSTANT_CONTEXT}\u0000`, "utf8"),
    );

    const run = spawnSync(process.execPath, [script, constant], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /豁免 1 处已知脱敏常量（redact_user_home 脱敏常量）/);
    assert.match(run.stdout, /通过：0 命中（豁免 1 处已知脱敏常量）/);

    const real = join(root, "real-path.bin");
    writeFileSync(real, Buffer.from("C:\\Users\\alice\\foo", "utf8"));
    const realRun = spawnSync(process.execPath, [script, real], { encoding: "utf8" });
    assert.equal(realRun.status, 1, realRun.stderr);
    assert.match(realRun.stderr, /任意用户目录/);

    const orphan = join(root, "orphan-prefix.bin");
    writeFileSync(orphan, Buffer.from("C:\\Users\\", "utf8"));
    const orphanRun = spawnSync(process.execPath, [script, orphan], { encoding: "utf8" });
    assert.equal(orphanRun.status, 1, orphanRun.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
