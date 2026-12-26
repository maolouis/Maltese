import { useEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { supportsOrcaMonitor } from "./platformCapabilities.ts";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { PetBubbleQueue } from "./petBubbleQueue";
import {
  createOrcaBubbleWatcher,
  normalizeOrcaNotifications,
  type OrcaBubbleClickPayload,
  type OrcaBubbleNotice,
  type OrcaBubbleTracker,
  type OrcaBubbleWatcher,
} from "./orcaBubbleNotifications";
import {
  shouldShowOrcaBubble,
  type OrcaBubbleSwitchSettings,
} from "./orcaBubbleSwitches";

/**
 * T-15：把 Orca 需要用户关注的消息接入 T-34 气泡队列。
 *
 * 单独放 Hook 里，避免继续把 App.tsx 撑大；主窗口只负责把新消息塞进队列，
 * 点击气泡时标记已读并打开对应会话/监控页。
 */
export function useOrcaBubbleNotifications(
  bubbleQueue: PetBubbleQueue,
  openMonitorPage: () => void,
  switches: OrcaBubbleSwitchSettings,
): void {
  const watcherRef = useRef<OrcaBubbleWatcher | null>(null);
  const trackerRef = useRef<OrcaBubbleTracker | null>(null);
  const openMonitorRef = useRef(openMonitorPage);
  openMonitorRef.current = openMonitorPage;
  const switchesRef = useRef(switches);
  switchesRef.current = switches;

  useEffect(() => {
    // 只有主窗口负责轮询和入队：设置/插件等子窗口也会加载同一份 App，
    // 若它们一起轮询，会先写共享 localStorage 的 seen，导致桌宠窗口不再弹。
    if (!isTauri() || !supportsOrcaMonitor || getCurrentWindow().label !== "main") return;
    const watcher = createOrcaBubbleWatcher({
      fetch: async () => {
        const raw = await invoke("orca_notifications");
        return normalizeOrcaNotifications(raw);
      },
      enqueue: (notice: OrcaBubbleNotice) => {
        bubbleQueue.enqueue({
          title: notice.title,
          body: notice.body,
          priority: notice.priority,
          source: "orca",
          trigger: `orca-${notice.kind}`,
          ttlMs: 9_000,
          action: {
            kind: "orca",
            payload: {
              id: notice.id,
              kind: notice.kind,
              chatId: notice.chatId,
              botName: notice.botName,
              orcaSessionId: notice.orcaSessionId,
            },
          },
        });
      },
      filter: (notice: OrcaBubbleNotice) => shouldShowOrcaBubble(notice.kind, switchesRef.current),
      storage: window.localStorage,
      intervalMs: 30_000,
    });
    watcherRef.current = watcher;
    trackerRef.current = watcher.getTracker();
    watcher.start();
    return () => {
      watcher.stop();
      if (watcherRef.current === watcher) watcherRef.current = null;
      if (trackerRef.current === watcher.getTracker()) trackerRef.current = null;
    };
  }, [bubbleQueue]);

  useEffect(() => {
    if (!isTauri() || !supportsOrcaMonitor || getCurrentWindow().label !== "main") return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<OrcaBubbleClickPayload>("maltese-orca-bubble-click", (event) => {
      if (cancelled) return;
      const payload = event.payload;
      const id = typeof payload?.id === "string" ? payload.id : "";
      if (!id) return;
      // 点开即已读：先落本地去重。打开动作由气泡窗口直接执行，避免跨窗口事件失败时点不动。
      trackerRef.current?.markRead(id);
      const botName = typeof payload?.botName === "string" ? payload.botName : "";
      const chatId = typeof payload?.chatId === "string" ? payload.chatId : "";
      if (!botName || !chatId) {
        void invoke("orca_open").catch(() => undefined);
        openMonitorRef.current();
      }
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
