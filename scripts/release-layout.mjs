// Shared paths for the release scripts.
//
// `CARGO_TARGET_DIR` is honoured so a build can keep its artifacts outside the
// repository (the 2026-12-04 rule: build caches never live in F:\temp and the
// checkout stays clean). Without it the layout matches a plain `tauri build`.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Official host plugins ship as bundled presets (`plugins/<id>` + `preset-baseline.json`
// inside NSIS resources and the portable zip), never as local-install ZIP assets.
// Item #138: billiards and hello-world stay in examples/plugins for source reference
// and must never ship in the preset set or release assets (2.1.1 hotfix keeps this rule).
export const RELEASE_PRESET_PLUGINS = ["video-automation", "relation", "orca-monitor", "douyin-open-cli", "sticker-pack", "douyin-minigames"];
export const RELEASE_EXCLUDED_PLUGINS = ["billiards", "hello-world"];
// Retired legacy id (superseded by relation); also excluded from presets.
export const RELEASE_RETIRED_PLUGINS = ["relationship"];

export function resolveReleaseLayout({ root = process.cwd(), env = process.env } = {}) {
  const cargoTarget = env.CARGO_TARGET_DIR?.trim();
  const targetRoot = cargoTarget ? resolve(cargoTarget) : join(root, "src-tauri", "target");
  const releaseDir = join(targetRoot, "release");
  return {
    root,
    targetRoot,
    releaseDir,
    nsisDir: join(releaseDir, "bundle", "nsis"),
    msiDir: join(releaseDir, "bundle", "msi"),
    appExe: join(releaseDir, "maltese-assistant.exe"),
    configPath: join(root, "src-tauri", "tauri.conf.json"),
    overlayPath: join(root, "src-tauri", "tauri.release.conf.json"),
    releaseNotesDir: join(root, "docs", "releases"),
  };
}

export function readAppVersion(layout = resolveReleaseLayout()) {
  return JSON.parse(readFileSync(layout.configPath, "utf8")).version;
}

export function readOverlay(layout = resolveReleaseLayout()) {
  return JSON.parse(readFileSync(layout.overlayPath, "utf8"));
}
