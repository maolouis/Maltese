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

