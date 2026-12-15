import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { channelMatrixLabel } from "../src/plugins/video/videoChannelLabels.ts";

test("抖音自检矩阵直接呈现真实通道和能力", () => {
  const types = ["cdp", "extension", "uia", "smtc", "windowTitle"];
  assert.deepEqual(types.map((type, i) => channelMatrixLabel({ type, capability: i ? "basic" : "full" })),
    ["CDP：完整", "扩展：基础", "UIA：基础", "SMTC：基础", "窗口标题：基础"]);
  assert.equal(channelMatrixLabel({ type: "uia", capability: "enhanced" }), "UIA：增强");
  const card = readFileSync(new URL("../src/plugins/video/VideoChannelCard.tsx", import.meta.url), "utf8");
  assert.match(card, /channelMatrixLabel\(item\)/);
  const store = readFileSync(new URL("../src/plugins/video/videoStateStore.ts", import.meta.url), "utf8");
  assert.match(store, /Date\.now\(\) >= diagnosticsProbeUntil/);
  assert.match(store, /probeMatrix: \{ platform: selected, channels: result \}/);
});
