// 剧本场景情绪覆盖（T-18）：IslandApp 触发场景，IslandShell 负责渲染，
// 两者在同一个主窗口里但不是同一个组件，所以用模块级订阅传递「当前场景情绪」。
//
// 只在 duo 形象下发布；场景结束后自动清除，避免把临时情绪带到下一次待机。

import { useEffect, useState } from "react";
import type { DuoEmotion } from "./petDuoEmotionTags";

let current: DuoEmotion | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function getDuoSceneEmotion(): DuoEmotion | null {
  return current;
}

export function subscribeDuoSceneEmotion(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishDuoSceneEmotion(emotion: DuoEmotion, durationMs: number): void {
  current = emotion;
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    current = null;
    notify();
  }, Math.max(500, durationMs));
  notify();
}

export function clearDuoSceneEmotion(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  if (current === null) return;
  current = null;
  notify();
}

/** 场景情绪变化时触发重渲染；没有场景覆盖时返回 null。 */
export function useDuoSceneEmotion(): DuoEmotion | null {
  const [value, setValue] = useState<DuoEmotion | null>(getDuoSceneEmotion());
  useEffect(() => subscribeDuoSceneEmotion(() => setValue(getDuoSceneEmotion())), []);
  return value;
}
