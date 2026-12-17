import type { SoccerSnapshot } from "./soccerTypes";

/** Only a still-pending invitation addressed to this account merits a notice. */
export function isVisibleSoccerInvite(snapshot: SoccerSnapshot | null, accountId: string, now: number): boolean {
  return !!snapshot && snapshot.status === "pending" && snapshot.inviter_account !== accountId && snapshot.deadline_at * 1000 > now;
}
