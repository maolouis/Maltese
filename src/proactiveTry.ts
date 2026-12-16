import { emitTo } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export const PROACTIVE_TRY_EVENT = "maltese-proactive-try-now";

export async function sendProactiveTry(options: {
  isTauri: boolean;
  label: string;
  emit: (label: string, event: string) => Promise<void>;
  dispatch: (event: string) => void;
}) {
  if (options.isTauri && options.label !== "main") {
    await options.emit("main", PROACTIVE_TRY_EVENT);
  } else {
    options.dispatch(PROACTIVE_TRY_EVENT);
  }
}

export function requestProactiveTry() {
  const tauri = isTauri();
  return sendProactiveTry({
    isTauri: tauri,
    label: tauri ? getCurrentWindow().label : "main",
    emit: emitTo,
    dispatch: (event) => { window.dispatchEvent(new Event(event)); },
  });
}

export function createProactiveTryController(options: {
  collapse: () => void;
  isCollapsed: () => boolean;
  tick: () => Promise<void>;
  onError: (error: unknown) => void;
  timeoutMs?: number;
}) {
  let busy = false;
  let disposed = false;
  let lastStarted = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const run = async () => {
    const now = Date.now();
    if (disposed || busy || (lastStarted && now - lastStarted < 1000)) return;
    busy = true;
    lastStarted = now;
    try {
      options.collapse();
      const deadline = Date.now() + (options.timeoutMs ?? 3000);
      while (!disposed && !options.isCollapsed()) {
        if (Date.now() >= deadline) throw new Error("collapse timeout");
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, 25);
        });
      }
      if (!disposed) await options.tick();
    } catch (error) {
      if (!disposed) options.onError(error);
    } finally {
      busy = false;
      wake = undefined;
    }
  };
  return { run, dispose() { disposed = true; clearTimeout(timer); wake?.(); } };
}
