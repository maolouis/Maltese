// 可复现构建的 Rust 路径映射（T-33）：
// `cargo build` 会把依赖源码、用户主目录与仓库路径塞进 panic 元数据/调试信息，
// 发布 exe 用 strings 一扫就能看到 `C:\Users\<用户名>\.cargo\...`。
// 这里按**当前环境**计算 `--remap-path-prefix`，不把任何个人用户名写进仓库配置。
//
// 用法（Node 脚本）：
//   import { withReproducibleRustflags } from "./scripts/rust-repro-env.mjs";
//   spawnSync(..., { env: withReproducibleRustflags(process.env, ROOT) });
//
// 手动 cargo 构建（PowerShell）：
//   $env:CARGO_ENCODED_RUSTFLAGS = (node scripts/rust-repro-env.mjs --encode)
//   $env:CFLAGS = (node scripts/rust-repro-env.mjs --cflags)   # 可选，覆盖 C 依赖
//   cargo build --release
//
// 为什么用 CARGO_ENCODED_RUSTFLAGS：路径可能含空格，普通 RUSTFLAGS 按空格拆分会坏；
// 编码版用 \x1f 分隔，Cargo 会按单元原样传给 rustc。

import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

/** 生成需要 remap 的 (from → to) 列表；只包含当前真实存在的环境前缀。 */
export function reproduciblePathPrefixes(root, env = process.env) {
  const prefixes = [];
  const home = env.USERPROFILE || env.HOME || homedir();
  const cargoHome = env.CARGO_HOME || (home ? join(home, ".cargo") : "");
  const rustupHome = env.RUSTUP_HOME || (home ? join(home, ".rustup") : "");
  const targetDir = env.CARGO_TARGET_DIR || "";

  // 用户主目录最优先：命中后 `.cargo` / `.rustup` 都会变成 /build/home/...
  if (home) prefixes.push([home, "/build/home"]);
  if (cargoHome && cargoHome !== home) prefixes.push([cargoHome, "/build/cargo-home"]);
  if (rustupHome && rustupHome !== home) prefixes.push([rustupHome, "/build/rustup-home"]);
  if (targetDir) prefixes.push([targetDir, "/build/target"]);
  if (root) prefixes.push([root, "/build/maltese"]);

  return prefixes;
}

/** 生成 rustc 参数数组（形如 ["--remap-path-prefix=C:\\Users\\x=/build/home"]）。 */
export function reproducibleRustflags(root, env = process.env) {
  return reproduciblePathPrefixes(root, env).map(
    ([from, to]) => `--remap-path-prefix=${from}=${to}`,
  );
}

/**
 * MSVC 的 `/d1trimfile` 会裁掉 C/C++ `__FILE__` / `__FILEW__` 的前缀。
 * aws-lc-sys 等 C 依赖不经过 rustc 的 `--remap-path-prefix`，必须单独处理，
 * 否则默认 `C:\Users\<用户名>\.cargo\registry\...` 会原样进 exe。
 * 这里按环境变量生成前缀，仓库里不写死任何个人路径。
 */
function msvcTrimFileFlags(env) {
  if (process.platform !== "win32") return [];
  const prefixes = new Set();
  for (const value of [env.CARGO_HOME, env.USERPROFILE, env.CARGO_TARGET_DIR]) {
    if (value) prefixes.add(value);
  }
  // C 依赖（aws-lc-sys 等）的 __FILE__ 可能使用 8.3 短路径
  // （例如 C:\Users\ADMINI~1\CARGO~1\...）。只 trim 长路径会漏掉这些串，
  // 因此统一再加一个用户根前缀；它覆盖长用户名、短用户名与不同账号。
  if (env.USERPROFILE) prefixes.add("C:\\Users");
  const flags = [];
  for (const prefix of prefixes) {
    flags.push(`/d1trimfile:${prefix}\\`);
    // CMake 有时把源码路径写成正斜杠，补一份正斜杠前缀。
    flags.push(`/d1trimfile:${prefix.replace(/\\/g, "/")}/`);
  }
  return flags;
}

/**
 * 返回带 `CARGO_ENCODED_RUSTFLAGS` 的环境变量副本。
 * Windows 上同时给 CFLAGS / CXXFLAGS 注入 `/d1trimfile`，覆盖 C 依赖的路径。
 * 若调用方本来就有 RUSTFLAGS，会按空白拆分后一起编码（仅用于无空格的常规参数）。
 */
export function withReproducibleRustflags(env = process.env, root = process.cwd()) {
  const flags = [];
  if (env.CARGO_ENCODED_RUSTFLAGS) {
    flags.push(...env.CARGO_ENCODED_RUSTFLAGS.split("\x1f").filter(Boolean));
  } else if (env.RUSTFLAGS) {
    flags.push(...env.RUSTFLAGS.split(/\s+/).filter(Boolean));
  }
  flags.push(...reproducibleRustflags(root, env));

  const trimFlags = msvcTrimFileFlags(env);
  const cflags = [env.CFLAGS || "", ...trimFlags].filter(Boolean).join(" ").trim();
  const cxxflags = [env.CXXFLAGS || "", ...trimFlags].filter(Boolean).join(" ").trim();

  return {
    ...env,
    CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f"),
    ...(cflags ? { CFLAGS: cflags } : {}),
    ...(cxxflags ? { CXXFLAGS: cxxflags } : {}),
  };
}

/** CLI 入口：输出可直接赋给环境变量的字符串。 */
function main(argv) {
  const rootArg = argv.find((arg) => arg.startsWith("--root="));
  const root = rootArg ? rootArg.slice("--root=".length) : process.cwd();
  const env = withReproducibleRustflags(process.env, root);
  if (argv.includes("--encode")) {
    process.stdout.write(env.CARGO_ENCODED_RUSTFLAGS);
    return 0;
  }
  if (argv.includes("--cflags")) {
    process.stdout.write(env.CFLAGS || "");
    return 0;
  }
  if (argv.includes("--cxxflags")) {
    process.stdout.write(env.CXXFLAGS || "");
    return 0;
  }
  console.error(
    "用法：node scripts/rust-repro-env.mjs --encode|--cflags|--cxxflags [--root=<仓库根>]",
  );
  return 2;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
