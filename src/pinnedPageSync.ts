export type PinnedPageVersion = {
  generation?: number;
  updatedAt?: string;
};

/** Compare persisted pinned-page versions; generation is authoritative. */
export function comparePinnedPageVersion(a: PinnedPageVersion, b: PinnedPageVersion): number {
  const ag = Number.isFinite(a.generation) ? Number(a.generation) : 0;
  const bg = Number.isFinite(b.generation) ? Number(b.generation) : 0;
  if (ag !== bg) return ag > bg ? 1 : -1;
  const at = typeof a.updatedAt === "string" ? a.updatedAt : "";
  const bt = typeof b.updatedAt === "string" ? b.updatedAt : "";
  if (at === bt) return 0;
  return at > bt ? 1 : -1;
}

export function isPinnedPageVersionNewer(next: PinnedPageVersion, current: PinnedPageVersion): boolean {
  return comparePinnedPageVersion(next, current) > 0;
}

/** Reject stale messages and plugin snapshots while an invalidation is being persisted. */
export function acceptPinnedPageUpdate(nextPage: string, next: PinnedPageVersion, current: PinnedPageVersion, fallbackPending: boolean, allowEqual = false): boolean {
  const order = comparePinnedPageVersion(next, current);
  return (allowEqual ? order >= 0 : order > 0) && (!fallbackPending || nextPage === "builtin:assistant");
}

