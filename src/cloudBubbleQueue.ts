/**
 * 云朵气泡的串行队列（T-34）。
 *
 * 旧实现每次触发都直接 `invoke("show_pet_bubble")`，后到的气泡会覆盖先到的，
 * 只保留一个 overlayHideTimer，连续触发时前面的气泡直接丢失。这里把「排队」
 * 抽成不依赖 DOM 的纯逻辑，便于单测覆盖；App.tsx 只负责按顺序播放与计时。
 */
export type CloudBubbleKind = "pet" | "system";
export type CloudBubblePriority = "normal" | "high";

export interface CloudBubbleInput {
  title: string;
  body: string;
  image?: string;
  bubbleKind: CloudBubbleKind;
  /** 审批 / 系统提示用 high，保证排在普通气泡前面但不挤掉它们。 */
  priority?: CloudBubblePriority;
}

export interface CloudBubbleItem extends CloudBubbleInput {
  id: number;
  priority: CloudBubblePriority;
}

export function defaultPriority(kind: CloudBubbleKind): CloudBubblePriority {
  return kind === "system" ? "high" : "normal";
}

export class CloudBubbleQueue {
  private items: CloudBubbleItem[] = [];
  private nextId = 1;

  get size(): number {
    return this.items.length;
  }

  /** 入队。high 插到所有 normal 之前，同级保持触发顺序（FIFO）；不丢弃任何一条。 */
  enqueue(input: CloudBubbleInput): CloudBubbleItem {
    const item: CloudBubbleItem = {
      ...input,
      id: this.nextId++,
      priority: input.priority ?? defaultPriority(input.bubbleKind),
    };
    if (item.priority === "high") {
      const firstNormal = this.items.findIndex((queued) => queued.priority !== "high");
      if (firstNormal === -1) {
        this.items.push(item);
      } else {
        this.items.splice(firstNormal, 0, item);
      }
    } else {
      this.items.push(item);
    }
    return item;
  }

  shift(): CloudBubbleItem | undefined {
    return this.items.shift();
  }

  clear(): void {
    this.items = [];
  }
}
