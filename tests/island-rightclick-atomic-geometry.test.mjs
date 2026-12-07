import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const libSource = fs.readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
const appSource = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const fixture = JSON.parse(
  fs.readFileSync(
    path.join(root, "tests/fixtures/rightclick-atomic-geometry.json"),
    "utf8",
  ),
);

function stageGeometryBody() {
  const start = libSource.indexOf("fn apply_stage_geometry(");
  const end = libSource.indexOf("fn expanded_panel_vertical(", start);
  assert.ok(start > 0 && end > start, "apply_stage_geometry should exist");
  return libSource.slice(start, end);
}

function assertRectNear(actual, expected, message) {
  for (const edge of ["left", "top", "right", "bottom"]) {
    assert.ok(
      Math.abs(actual[edge] - expected[edge]) <= 2,
      `${message}: ${edge} ${actual[edge]} vs ${expected[edge]}`,
    );
  }
}

function anchor(rect, petEdge) {
  return petEdge === "left" ? [rect.left, rect.bottom] : [rect.right, rect.bottom];
}

function assertAnchorStable(frames, r0, petEdge, message) {
  const [expectedX, expectedY] = anchor(r0, petEdge);
  for (const frame of frames) {
    const [x, y] = anchor(frame.rect, petEdge);
    assert.ok(
      Math.abs(x - expectedX) <= 2 && Math.abs(y - expectedY) <= 2,
      `${message}: frame at ${frame.t}ms moved dog anchor to ${x},${y} (expected ${expectedX},${expectedY})`,
    );
  }
}

test("apply_stage_geometry 用一次 SetWindowPos 同时应用展开/收起的位置和尺寸", () => {
  const body = stageGeometryBody();
  const beforeAnchor = body.slice(0, body.indexOf("let (mut x, mut y,"));
  assert.doesNotMatch(
    beforeAnchor,
    /\.set_size\(/,
    "锚点算完前不能再 set_size：会先在旧原点变大，产生一帧跳动",
  );
  assert.match(
    body,
    /if !animate_position \{[\s\S]*set_window_rect_atomic\(window, x, y, target_w, target_h, scale\)/,
    "非动画展开/收起必须走 set_window_rect_atomic",
  );
  assert.match(
    libSource,
    /SWP_NOZORDER \| SWP_NOACTIVATE \| SWP_NOOWNERZORDER \| SWP_NOCOPYBITS/,
    "原子 SetWindowPos 必须带 SWP_NOCOPYBITS，避免旧位图残影",
  );
});

test("右键直接展开显式关闭位移动画，避免从缩边/唤醒/闲逛过渡帧动画到终点", () => {
  assert.match(
    appSource,
    /directExpandRef\.current = true/,
    "openIslandPage 从收起态展开时应置 directExpandRef",
  );
  assert.match(
    appSource,
    /directTuckRef\.current \|\| directExpandRef\.current \? false/,
    "syncNativeInteraction 应对直接展开传 animatePosition=false",
  );
});

test("右键展开/收起的逐帧几何不出现中间尺寸或小狗锚点漂移", () => {
  for (const item of fixture.cases) {
    assertAnchorStable(item.fixedOpen, item.r0, item.petEdge, `${item.name} open`);
    assertAnchorStable(item.fixedClose, item.r0, item.petEdge, `${item.name} close`);
    assertRectNear(item.r2, item.r0, `${item.name} R2`);

    const openFrames = new Set(item.fixedOpen.map((frame) => JSON.stringify(frame.rect)));
    assert.deepEqual(
      [...openFrames].sort(),
      [JSON.stringify(item.r0), JSON.stringify(item.r1)].sort(),
      `${item.name} 展开过程只能出现 R0 和 R1 两帧`,
    );
  }
});

test("夹具保留旧的 set_size→set_position 中间帧，证明回归用例能抓到原 bug", () => {
  for (const item of fixture.cases) {
    assert.throws(
      () => assertAnchorStable(item.baselineOpen, item.r0, item.petEdge, `${item.name} baseline`),
      /moved dog anchor/,
      `${item.name} baseline 应包含小狗锚点跳动的中间帧`,
    );
  }
});
