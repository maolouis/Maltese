import assert from "node:assert/strict";
import test from "node:test";

import {
  applyProbeResult,
  isAgentPermissionStatus,
  probeIsAutoOnly,
  tierSupported,
} from "../src/agentPermissionProbe.ts";

const base = {
  cliId: "doubao",
  tier: "read_only",
  supportedTiers: ["strict", "read_only", "read_write"],
  allTierEnabled: false,
  workspace: "C:\\data\\doubao-chat",
  readRoots: ["C:\\data\\read"],
  reason: null,
  updatedAt: null,
  probe: null,
};

test("probe 只返回 ProbeSnapshot 时仅合并 probe，不把残缺对象当完整状态", () => {
  const snapshot = {
    currentMode: "auto",
    availableModes: ["auto"],
    probedAt: "2026-12-10T12:00:00Z",
  };
  assert.equal(isAgentPermissionStatus(snapshot), false);
  const next = applyProbeResult(base, snapshot);
  assert.equal(next.probe.currentMode, "auto");
  assert.deepEqual(next.supportedTiers, base.supportedTiers);
  assert.deepEqual(next.readRoots, base.readRoots);
  assert.equal(probeIsAutoOnly(next.probe), true);
  assert.doesNotThrow(() => next.readRoots.length);
});

test("probe 返回完整 AgentPermissionStatus 时直接采用", () => {
  const status = {
    ...base,
    tier: "strict",
    supportedTiers: ["strict"],
    reason: "auto_only",
    probe: { currentMode: "auto", availableModes: ["auto"], probedAt: "now" },
  };
  const next = applyProbeResult(base, status);
  assert.equal(next.tier, "strict");
  assert.deepEqual(next.supportedTiers, ["strict"]);
  assert.equal(next.reason, "auto_only");
});

test("异常返回不会把状态清空或抛错", () => {
  assert.equal(applyProbeResult(null, { currentMode: "auto", availableModes: ["auto"] }), null);
  assert.equal(applyProbeResult(base, undefined), base);
  assert.equal(applyProbeResult(base, { availableModes: ["auto"] }), base);
  assert.equal(probeIsAutoOnly({ currentMode: "auto", availableModes: null }), false);
});


test("auto-only 时前端只读/读写按钮禁用，严格档仍可用", () => {
  const auto = {
    ...base,
    probe: { currentMode: "auto", availableModes: ["auto"] },
  };
  assert.equal(tierSupported(auto, "strict"), true);
  assert.equal(tierSupported(auto, "read_only"), false);
  assert.equal(tierSupported(auto, "read_write"), false);
  const normal = {
    ...base,
    probe: { currentMode: "default", availableModes: ["default"] },
  };
  assert.equal(tierSupported(normal, "read_only"), true);
  assert.equal(tierSupported(normal, "all"), false);
});
