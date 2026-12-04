import { test } from "node:test";
import assert from "node:assert/strict";
import { CloudBubbleQueue, defaultPriority } from "../src/cloudBubbleQueue.ts";

test("连续触发 5 条气泡按顺序完整出队，不覆盖不丢失", () => {
  const queue = new CloudBubbleQueue();
  for (let index = 1; index <= 5; index += 1) {
    queue.enqueue({ title: `t${index}`, body: `b${index}`, bubbleKind: "pet" });
  }
  assert.equal(queue.size, 5);
  const order = [];
  let item = queue.shift();
  while (item) {
    order.push(item.title);
    item = queue.shift();
  }
  assert.deepEqual(order, ["t1", "t2", "t3", "t4", "t5"]);
  assert.equal(queue.size, 0);
});

test("审批/系统气泡插到普通气泡之前，但不挤掉任何一条", () => {
  const queue = new CloudBubbleQueue();
  queue.enqueue({ title: "pet-1", body: "b", bubbleKind: "pet" });
  queue.enqueue({ title: "sys-1", body: "b", bubbleKind: "system" });
  queue.enqueue({ title: "pet-2", body: "b", bubbleKind: "pet" });
  queue.enqueue({ title: "sys-2", body: "b", bubbleKind: "system" });

  const titles = [];
  let item = queue.shift();
  while (item) {
    titles.push(item.title);
    item = queue.shift();
  }
  assert.deepEqual(titles, ["sys-1", "sys-2", "pet-1", "pet-2"]);
});

test("同优先级保持触发顺序，普通气泡默认 normal", () => {
  const queue = new CloudBubbleQueue();
  const first = queue.enqueue({ title: "a", body: "b", bubbleKind: "pet" });
  const second = queue.enqueue({ title: "c", body: "d", bubbleKind: "pet" });
  assert.equal(first.priority, "normal");
  assert.equal(second.id, first.id + 1);
  assert.equal(queue.shift()?.title, "a");
  assert.equal(queue.shift()?.title, "c");
});

test("系统气泡默认 high，clear 清空队列", () => {
  assert.equal(defaultPriority("system"), "high");
  assert.equal(defaultPriority("pet"), "normal");
  const queue = new CloudBubbleQueue();
  queue.enqueue({ title: "a", body: "b", bubbleKind: "pet" });
  queue.enqueue({ title: "c", body: "d", bubbleKind: "system" });
  queue.clear();
  assert.equal(queue.size, 0);
  assert.equal(queue.shift(), undefined);
});
