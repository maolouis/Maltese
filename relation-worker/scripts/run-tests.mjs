import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function nodeSupportsTypeStripping(binary) {
  const probe = spawnSync(binary, ["-p", "process.features.typescript ?? ''"], {
    encoding: "utf8",
  });
  return probe.status === 0 && probe.stdout.trim() === "strip";
}

function resolveNode() {
  if (nodeSupportsTypeStripping(process.execPath)) return process.execPath;
  const candidates = [
    process.env.MALTESE_NODE,
    "E:\\node.js\\node.exe",
    "C:\\Program Files\\nodejs\\node.exe",
  ].filter((value) => typeof value === "string" && value.length > 0);
  for (const candidate of candidates) {
    if (nodeSupportsTypeStripping(candidate)) return candidate;
  }
  console.error(
    "run-tests: 当前 node 不支持 TS type-stripping（需要 >=22.6），且未找到可用替代。\n" +
      `当前 node: ${process.execPath} (${process.version})\n` +
      "可用 MALTESE_NODE 环境变量指定 node 可执行文件。",
  );
  process.exit(2);
}

const node = resolveNode();
const testDir = path.join(root, "tests");
const files = readdirSync(testDir)
  .filter((file) => file.endsWith(".test.ts"))
  .sort()
  .map((file) => path.join("tests", file));

if (files.length === 0) {
  console.error(`run-tests: ${testDir} 下没有 *.test.ts`);
  process.exit(2);
}

const result = spawnSync(node, ["--test", ...files], {
  cwd: root,
  stdio: "inherit",
  env: process.env,
});

process.exit(result.status === null ? 1 : result.status);
