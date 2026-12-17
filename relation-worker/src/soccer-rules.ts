/** Pure game rules. Persistence and authorization must be enforced by the caller. */
export type Direction = "left" | "center" | "right";
export type SoccerAction =
  | { kind: "pass" }
  | { kind: "shot"; direction: Direction }
  | { kind: "save"; direction: Direction };

export interface SoccerRound {
  turn: number;
  attacker: string;
  defender: string;
  passed: boolean;
  shot: Direction | null;
  save: Direction | null;
}

export function applySoccerAction(round: SoccerRound, actor: string, action: SoccerAction): SoccerRound | null {
  if (round.turn < 1 || round.turn > 6) return null;
  if (action.kind === "pass") {
    if (actor !== round.attacker || round.passed || round.shot !== null) return null;
    return { ...round, passed: true };
  }
  if (action.kind === "shot") {
    if (actor !== round.attacker || round.shot !== null) return null;
    return { ...round, shot: action.direction };
  }
  if (actor !== round.defender || round.save !== null) return null;
  return { ...round, save: action.direction };
}

/** A missed shot never scores; an unanswered shot scores on timeout. */
export function settleSoccerRound(round: SoccerRound, timedOut: boolean): { goal: boolean } | null {
  if (!timedOut && (round.shot === null || round.save === null)) return null;
  return { goal: round.shot !== null && round.shot !== round.save };
}

export function soccerAttacker(turn: number, first: string, second: string): string {
  if (!Number.isInteger(turn) || turn < 1 || turn > 6 || first === second) throw new RangeError("Invalid soccer turn or players");
  return turn % 2 === 1 ? first : second;
}
