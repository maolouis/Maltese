/** DTOs mirror relation-worker's authoritative soccer snapshots. */
export type SoccerDirection = "left" | "center" | "right";
export interface SoccerRound {
  turn: number;
  attacker: string;
  passed: number;
  shot: SoccerDirection | null;
  save: SoccerDirection | null;
  goal: number | null;
  settled_at: number | null;
  shot_ready?: boolean;
  save_ready?: boolean;
}
export interface SoccerSnapshot {
  match_id: string;
  relation_id: string;
  status: "pending" | "rejected" | "cancelled" | "expired" | "playing" | "finished" | "aborted";
  inviter_account: string;
  turn: number;
  version: number;
  score_lo: number;
  score_hi: number;
  deadline_at: number;
  paused_at: number | null;
  winner_account: string | null;
  end_reason: string | null;
  rounds: SoccerRound[];
}
export type SoccerAction = { kind: "pass" } | { kind: "shot" | "save"; direction: SoccerDirection };
export interface SoccerCommandBase { client_action_id: string; turn: number; version: number }
export type SoccerCommand = SoccerCommandBase & SoccerAction;
/** A rendering consumer may map these commands to DOM, canvas, or a native pet. */
export interface SoccerSceneAdapter {
  render(snapshot: SoccerSnapshot): void;
  dispose(): void;
}
