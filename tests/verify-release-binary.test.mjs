import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  defaultForbiddenPatterns,
  scanBuffer,
  scanFile,
} from "../scripts/verify-release-binary.mjs";

const script = fileURLToPath(new URL("../scripts/verify-release-binary.mjs", import.meta.url));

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
