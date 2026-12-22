import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { characterFramesForState, type PetCharacterId } from "./petCharacters";
import { clearDuoSceneEmotion, publishDuoSceneEmotion } from "./petDuoSceneEmotion";
import { moodToDuoEmotion } from "./petEmotion";
import type { PetBubbleQueue } from "./petBubbleQueue";
import type { PetState } from "./petTypes";
import {
  buildVideoCommentBubbleActions,
  createCommentProposalMachine,
  resolveVideoMoodOverlay,
  resolveVideoProposalMood,
  type VideoMoodOverlay,
  type VideoMoodSignalPayload,
  type VideoProposalPayload,
} from "./videoCommentFlow";
import {
  COMMENT_PROPOSAL_TTL_MS,
  canShowCommentProposal,
  commentProposalBubbleTitle,
  commentProposalCancelledBubble,
  shouldShowCommentCancelledBubble,
} from "./plugins/video/commentPolicy";

export type VideoCommentIntegrationOptions = {
  proactiveCharacter: PetCharacterId;
  quietHours: readonly [number, number] | null;
  bubbleOn: boolean;
  mode: string;
  isTucked: boolean;
  pluginEnabled: boolean;
  bubbleQueue: PetBubbleQueue;
  showCloudBubble: (
    title: string,
    body: string,
    image?: string,
    bubbleKind?: "pet" | "system",
    force?: boolean,
    source?: string,
  ) => void;
  startPetInteraction: (kind: "celebrate", emotion?: "happy") => void;
};

/**
 * T-62 S3：视频内容情绪 → PetMood 表情 overlay，以及「提案 → 确认 → 才发送」气泡状态机。
 * 红线：气泡按钮直接调用 `decide_video_comment`（只认 proposalId，不认任意文本/URL），
 * 不经过 chat/agent 工具权限层；取消/过期/切走/停止/关闭一律不提交。
 * 独立成 hook，避免继续膨胀 App.tsx。
 */
export function useVideoCommentIntegration(
  options: VideoCommentIntegrationOptions,
): { videoEmotionOverlay: VideoMoodOverlay | null } {
  const {
    proactiveCharacter,
    quietHours,
    bubbleOn,
    mode,
    isTucked,
    pluginEnabled,
    bubbleQueue,
    showCloudBubble,
    startPetInteraction,
  } = options;

  const [videoEmotionOverlay, setVideoEmotionOverlay] = useState<VideoMoodOverlay | null>(null);
  const videoEmotionOverlayRef = useRef<VideoMoodOverlay | null>(null);
  const videoEmotionTimerRef = useRef<number | null>(null);
  const videoMoodSeenRef = useRef<Set<string>>(new Set());
  // 提案门控计数（10 分钟间隔 / 每日 10 条 / 同视频只弹一次 / 单 pending 槽位）。
  const videoProposalGateRef = useRef({
    sessionId: "",
    sessionCount: 0,
    lastProposalAt: 0,
    dayKey: "",
    todayProposalCount: 0,
    seenUrls: new Set<string>(),
  });
  const videoCommentGateCtxRef = useRef({
    quietHours: null as readonly [number, number] | null,
    bubbleOn: true,
    pluginEnabled: true,
  });
  const videoProposalMachineRef = useRef<ReturnType<typeof createCommentProposalMachine> | null>(null);
  if (!videoProposalMachineRef.current) {
    videoProposalMachineRef.current = createCommentProposalMachine({
      // 只有用户 approve 才会走到这里；命令只接受 proposalId，不暴露任意评论文本/URL。
      submit: (proposal) => {
        if (!isTauri()) return undefined;
        return invoke("decide_video_comment", { proposalId: proposal.proposalId, approve: true });
      },
      // 取消/过期/关闭只通知 Rust 释放 pending 槽位；Rust 侧未确认绝不提交。
      release: (proposalId, reason) => {
        console.debug("[comment-proposal] release", proposalId, reason);
        if (!isTauri()) return undefined;
        return invoke("decide_video_comment", { proposalId, approve: false }).catch(() => undefined);
      },
      onDecision: (record) => {
        try {
          window.localStorage.setItem(
            "maltese-last-comment-proposal",
            JSON.stringify({
              at: Date.now(),
              proposalId: record.proposal.proposalId,
              status: record.status,
              reason: record.reason ?? "",
              url: record.proposal.url,
              title: record.proposal.title,
              mood: record.proposal.mood ?? "neutral",
              verified: record.verified ?? null,
            }),
          );
        } catch {
          // 忽略取证写入失败
        }
      },
      log: (entry) => {
        console.debug("[comment-proposal]", entry);
        try {
          window.localStorage.setItem(
            "maltese-last-comment-proposal-log",
            JSON.stringify({ ...entry, at: entry.at ?? Date.now() }),
          );
        } catch {
          // 忽略
        }
      },
    });
  }

  // 视频/提案情绪 overlay。超时、切走、会话结束、提案决策后都回到默认待机降级。
  const writeVideoEmotionEvidence = useCallback((payload: Record<string, unknown>) => {
    try {
      window.localStorage.setItem(
        "maltese-last-emotion-overlay",
        JSON.stringify({ at: Date.now(), ...payload }),
      );
    } catch {
      // 忽略取证写入失败
    }
  }, []);
  const clearVideoEmotionOverlay = useCallback((reason: string, log = true) => {
    if (videoEmotionTimerRef.current !== null) {
      window.clearTimeout(videoEmotionTimerRef.current);
      videoEmotionTimerRef.current = null;
    }
    const previous = videoEmotionOverlayRef.current;
    videoEmotionOverlayRef.current = null;
    setVideoEmotionOverlay(null);
    if (proactiveCharacter === "duo") {
      clearDuoSceneEmotion();
    }
    if (log && previous) {
      writeVideoEmotionEvidence({
        event: "emotion-overlay",
        phase: "clear",
        reason,
        mood: previous.mood,
        state: previous.state,
        source: previous.source,
        key: previous.key,
      });
    }
  }, [proactiveCharacter, writeVideoEmotionEvidence]);
  const showVideoEmotionOverlay = useCallback((overlay: VideoMoodOverlay, reason: string) => {
    if (!overlay || overlay.mood === "neutral" || overlay.state === "idle") {
      return;
    }
    if (videoEmotionTimerRef.current !== null) {
      window.clearTimeout(videoEmotionTimerRef.current);
      videoEmotionTimerRef.current = null;
    }
    videoEmotionOverlayRef.current = overlay;
    setVideoEmotionOverlay(overlay);
    if (proactiveCharacter === "duo") {
      const duo = moodToDuoEmotion(overlay.mood);
      if (duo) publishDuoSceneEmotion(duo, overlay.durationMs);
    }
    writeVideoEmotionEvidence({
      event: "emotion-overlay",
      phase: "show",
      mood: overlay.mood,
      state: overlay.state,
      durationMs: overlay.durationMs,
      source: overlay.source,
      key: overlay.key,
      reason,
    });
    const shownKey = overlay.key;
    videoEmotionTimerRef.current = window.setTimeout(() => {
      videoEmotionTimerRef.current = null;
      const current = videoEmotionOverlayRef.current;
      if (!current || current.key !== shownKey) return;
      videoEmotionOverlayRef.current = null;
      setVideoEmotionOverlay(null);
      if (proactiveCharacter === "duo") clearDuoSceneEmotion();
      writeVideoEmotionEvidence({
        event: "emotion-overlay",
        phase: "expire",
        reason: "timeout",
        mood: current.mood,
        state: current.state,
        source: current.source,
        key: current.key,
      });
    }, overlay.durationMs);
  }, [proactiveCharacter, writeVideoEmotionEvidence]);
  useEffect(() => () => {
    if (videoEmotionTimerRef.current !== null) {
      window.clearTimeout(videoEmotionTimerRef.current);
      videoEmotionTimerRef.current = null;
    }
    videoProposalMachineRef.current?.dispose();
  }, []);

  // 视频自动评论气泡（N11/N12）：预演与真实发布共用同一气泡组件显示文本。
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void listen<{ kind?: string; text?: string; proposalId?: string; reason?: string }>("video-comment-bubble", (event) => {
      console.debug("[video-comment-bubble]", event.payload);
      const text = event.payload?.text?.trim();
      const eventKind = event.payload?.kind ?? "";
      const proposalId = event.payload?.proposalId ?? "";
      const resultReason = event.payload?.reason ?? "";
      // 事件到达取证：无论气泡是否显示，都把 payload 写进 localStorage。
      try {
        window.localStorage.setItem(
          "maltese-last-comment-bubble",
          JSON.stringify({
            at: Date.now(),
            eventKind,
            eventText: text ?? "",
            proposalId,
            reason: resultReason,
            mode,
            isTucked,
            bubbleOn,
          }),
        );
      } catch {
        // 忽略
      }
      // T-62 S3：提案结果回执同步状态机；只有 posted 才播庆祝，取消/失败一律清理并回待机。
      if (proposalId) {
        const verified = eventKind === "posted";
        videoProposalMachineRef.current?.settle(proposalId, verified, resultReason || eventKind);
        if (verified) {
          startPetInteraction("celebrate", "happy");
        }
        clearVideoEmotionOverlay(`result:${resultReason || eventKind}`, false);
      }
      // F2：门控拒绝/过期/关闭/停止等取消回执一律静默；用户主动取消的气泡由
      // maltese-video-comment-decision 处理器在允许显示时给出，避免 force 旁路免打扰/总开关。
      if (eventKind === "cancelled") return;
      if (!text) return;
      const title = eventKind === "dry-run" || eventKind === "selftest"
        ? "小狗评论（预演）"
        : "小狗评论";
      // 评论直接进 petBubbleQueue 的有序待播队列：展开态由队列暂停并保留全部 5 条，
      // 岛收起后按到达顺序逐条弹出；不再用单槽 pendingCommentBubble 覆盖前一条。
      showCloudBubble(title, text, undefined, "pet", true, "video-comment");
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [showCloudBubble, mode, isTucked, bubbleOn, clearVideoEmotionOverlay, startPetInteraction]);

  // 视频内容情绪 → PetMood 表情 overlay，以及「提案 → 确认 → 才发送」气泡与状态机。
  videoCommentGateCtxRef.current = { quietHours, bubbleOn, pluginEnabled };
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const cleanups: Array<() => void> = [];
    const register = <T,>(eventName: string, handler: (payload: T) => void) => {
      void listen<T>(eventName, (event) => {
        if (!cancelled) handler(event.payload);
      }).then((cleanup) => {
        if (cancelled) cleanup();
        else cleanups.push(cleanup);
      });
    };
    const hasFrames = (state: PetState) => characterFramesForState(proactiveCharacter, state).length > 0;
    const resolveOverlayOptions = (source: "video" | "proposal", durationMs?: number) => ({
      source,
      durationMs,
      character: proactiveCharacter,
      hasFrames,
    });
    register<VideoMoodSignalPayload>("video-content-mood-input", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const now = Date.now();
      const key = (payload.itemKey ?? payload.url ?? payload.title ?? "").trim();
      if (key && videoMoodSeenRef.current.has(key)) return;
      const resolution = resolveVideoMoodOverlay(payload, {
        now,
        ...resolveOverlayOptions("video"),
      });
      if (key) videoMoodSeenRef.current.add(key);
      if (resolution.accepted) {
        showVideoEmotionOverlay(resolution.overlay, resolution.reason);
        return;
      }
      if (resolution.invalidMood) {
        const invalidKey = `invalid-mood:${String(payload.mood ?? "")}`;
        if (!videoMoodSeenRef.current.has(invalidKey)) {
          videoMoodSeenRef.current.add(invalidKey);
          writeVideoEmotionEvidence({
            event: "emotion-overlay",
            phase: "invalid-mood",
            reason: "invalid-mood",
            mood: "neutral",
            state: "idle",
            source: "video",
            key,
            rawMood: String(payload.mood ?? ""),
          });
        }
        return;
      }
      writeVideoEmotionEvidence({
        event: "emotion-overlay",
        phase: "neutral",
        reason: resolution.reason,
        mood: "neutral",
        state: "idle",
        source: "video",
        key,
      });
    });
    register<{ sessionId?: string; reason?: string }>("video-content-mood-clear", (payload) => {
      // 会话/本轮观看结束：无论当前是视频内容情绪还是提案情绪，一并清理回待机。
      clearVideoEmotionOverlay(payload?.reason || "session-cleared");
    });
    register<VideoProposalPayload>("video-comment-proposal", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const proposalId = typeof payload.proposalId === "string" ? payload.proposalId.trim() : "";
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!proposalId || !text) return;
      const now = Date.now();
      const machine = videoProposalMachineRef.current;
      if (!machine) return;
      const gate = videoProposalGateRef.current;
      const ctx = videoCommentGateCtxRef.current;
      const sessionId = payload.sessionId ?? "";
      if (gate.sessionId !== sessionId) {
        gate.sessionId = sessionId;
        gate.sessionCount = 0;
        gate.seenUrls.clear();
      }
      const dayKey = new Date(now).toDateString();
      if (gate.dayKey !== dayKey) {
        gate.dayKey = dayKey;
        gate.todayProposalCount = 0;
      }
      const moodResolution = resolveVideoProposalMood(payload, {
        now,
        ...resolveOverlayOptions(
          "proposal",
          Math.min(8_000, Math.max(4_000, (payload.expiresAt ?? now + COMMENT_PROPOSAL_TTL_MS) - now)),
        ),
      });
      const gateDecision = canShowCommentProposal({
        enabled: true,
        pluginEnabled: ctx.pluginEnabled,
        bubbleOn: ctx.bubbleOn,
        quietHours: ctx.quietHours,
        lastProposalAt: gate.lastProposalAt,
        todayProposalCount: gate.todayProposalCount,
        sessionCount: gate.sessionCount,
        seenUrls: [...gate.seenUrls],
        currentUrl: payload.url ?? "",
        pendingProposalId: machine.getPendingId(),
        expiresAt: payload.expiresAt,
      }, now);
      if (!gateDecision.allowed) {
        console.debug("[comment-proposal-declined]", proposalId, gateDecision.reason);
        writeVideoEmotionEvidence({
          event: "COMMENT_DECLINED",
          phase: "gate",
          proposalId,
          reason: gateDecision.reason,
          url: payload.url ?? "",
        });
        // 门控拒绝必须同步释放 Rust 的 pending 槽位，未确认绝不提交。
        void invoke("decide_video_comment", { proposalId, approve: false }).catch(() => undefined);
        return;
      }
      const expiresAt = typeof payload.expiresAt === "number" && Number.isFinite(payload.expiresAt)
        ? payload.expiresAt
        : now + COMMENT_PROPOSAL_TTL_MS;
      const offered = machine.offer({
        proposalId,
        sessionId,
        url: payload.url ?? "",
        title: payload.title ?? "",
        text,
        mood: moodResolution.accepted ? moodResolution.mood : (moodResolution.candidateMood ?? "neutral"),
        expiresAt,
        previewOnly: payload.previewOnly === true,
        receivedAt: now,
      });
      if (!offered.accepted) {
        writeVideoEmotionEvidence({
          event: "COMMENT_DECLINED",
          phase: "offer",
          proposalId,
          reason: offered.reason,
          url: payload.url ?? "",
        });
        void invoke("decide_video_comment", { proposalId, approve: false }).catch(() => undefined);
        return;
      }
      gate.lastProposalAt = now;
      gate.todayProposalCount += 1;
      gate.sessionCount += 1;
      if (payload.url) gate.seenUrls.add(payload.url);
      if (moodResolution.accepted) {
        showVideoEmotionOverlay(moodResolution.overlay, "proposal");
      }
      const actions = buildVideoCommentBubbleActions(proposalId, payload.previewOnly === true);
      const enqueuedId = bubbleQueue.enqueue({
        title: commentProposalBubbleTitle(payload.title ?? ""),
        body: text,
        bubbleKind: "pet",
        priority: "high",
        source: "video-comment-proposal",
        trigger: "video-comment-proposal",
        sticky: true,
        expiresAt,
        ttlMs: Math.max(1, expiresAt - now),
        actions,
        onExpire: () => {
          const outcome = videoProposalMachineRef.current?.expire(proposalId);
          writeVideoEmotionEvidence({
            event: "COMMENT_DECLINED",
            phase: "expire",
            proposalId,
            reason: outcome?.accepted ? "expired" : (outcome?.reason ?? "already-decided"),
            url: payload.url ?? "",
          });
          const current = videoEmotionOverlayRef.current;
          if (!current || current.source === "proposal") clearVideoEmotionOverlay("proposal-expired", false);
        },
        onDismiss: (trigger) => {
          const mappedReason = trigger === "native-close"
            ? (now >= expiresAt ? "expired" : "dismissed")
            : trigger === "disabled" || trigger === "bubble-on-off"
              ? "bubble-off"
              : trigger === "preempted"
                ? "preempted"
                : trigger;
          const outcome = videoProposalMachineRef.current?.decline(proposalId, mappedReason);
          writeVideoEmotionEvidence({
            event: "COMMENT_DECLINED",
            phase: "dismiss",
            proposalId,
            reason: outcome?.accepted ? mappedReason : (outcome?.reason ?? "already-decided"),
            trigger,
            url: payload.url ?? "",
          });
          const current = videoEmotionOverlayRef.current;
          if (!current || current.source === "proposal") clearVideoEmotionOverlay(`proposal:${mappedReason}`, false);
        },
      });
      if (enqueuedId === -1) {
        console.debug("[comment-proposal] bubble enqueue rejected", proposalId);
      }
    });
    register<{ proposalId?: string; approve?: boolean; accepted?: boolean; reason?: string | null }>(
      "maltese-video-comment-decision",
      (payload) => {
        const proposalId = typeof payload?.proposalId === "string" ? payload.proposalId : "";
        if (!proposalId) return;
        const approve = payload?.approve === true;
        const accepted = payload?.accepted === true;
        const reason = typeof payload?.reason === "string" && payload.reason ? payload.reason : undefined;
        const outcome = videoProposalMachineRef.current?.noteExternalDecision(proposalId, approve, accepted, reason);
        // F2：用户主动点「不发了」且 Rust 接受后，仅在允许显示气泡（bubbleOn、非免打扰、
        // 插件启用）时用非 force 气泡反馈；门控拒绝/过期不会走到这里。
        if (!approve && accepted) {
          const ctx = videoCommentGateCtxRef.current;
          if (shouldShowCommentCancelledBubble({
            reason: "declined",
            userCancelled: true,
            bubbleOn: ctx.bubbleOn,
            pluginEnabled: ctx.pluginEnabled,
            quietHours: ctx.quietHours,
          })) {
            showCloudBubble(
              "小狗评论",
              commentProposalCancelledBubble("declined"),
              undefined,
              "pet",
              false,
              "video-comment",
            );
          }
        }
        writeVideoEmotionEvidence({
          event: approve ? "COMMENT_CONFIRMED" : "COMMENT_DECLINED",
          phase: "decision",
          proposalId,
          reason: accepted ? (approve ? "approved" : (reason ?? "declined")) : (reason ?? "rejected"),
          accepted,
          outcome: outcome?.accepted ?? false,
        });
        if (!(approve && accepted)) {
          const current = videoEmotionOverlayRef.current;
          if (!current || current.source === "proposal") clearVideoEmotionOverlay("proposal-decided", false);
        }
        // 决定已同步到状态机：静默消费当前提案气泡，不触发 onDismiss 二次取消。
        bubbleQueue.dismissSilently("decision");
      },
    );
    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [proactiveCharacter, bubbleQueue, clearVideoEmotionOverlay, showCloudBubble, showVideoEmotionOverlay, writeVideoEmotionEvidence]);
  useEffect(() => {
    if (!bubbleOn) {
      videoProposalMachineRef.current?.cancelActive("bubble-off");
      const current = videoEmotionOverlayRef.current;
      if (current?.source === "proposal") clearVideoEmotionOverlay("bubble-off", false);
    }
  }, [bubbleOn, clearVideoEmotionOverlay]);

  return { videoEmotionOverlay };
}