// Clear a displayed recovery code when its window is hidden or loses focus.
export function watchRecoveryVisibility(win: Window, doc: Document, clear: () => void): () => void {
  const onVisibility = () => { if (doc.visibilityState === "hidden") clear(); };
  win.addEventListener("maltese-plugin-hide", clear);
  win.addEventListener("pagehide", clear);
  win.addEventListener("blur", clear);
  doc.addEventListener("visibilitychange", onVisibility);
  return () => {
    win.removeEventListener("maltese-plugin-hide", clear);
    win.removeEventListener("pagehide", clear);
    win.removeEventListener("blur", clear);
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}

export function recoveryRequestIsCurrent(epoch: { current: number }, started: number, visibility: DocumentVisibilityState): boolean {
  return epoch.current === started && visibility === "visible";
}
