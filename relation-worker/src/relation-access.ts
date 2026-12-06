/**
 * 关系访问校验：M2 的 presence / RTC 都需要「关系存在且 active，且调用者是成员」。
 * 返回 peer_account_id，避免各端点重复拼 SQL 与漏掉成员校验。
 */

import type { D1DatabaseLike } from "./db.ts";

export interface ActiveRelation {
  relation_id: string;
  account_lo: string;
  account_hi: string;
  peer_account_id: string;
}

interface RelationRow {
  relation_id: string;
  account_lo: string;
  account_hi: string;
  status: string;
}

export type RelationAccess =
  | { ok: true; relation: ActiveRelation }
  | { ok: false; kind: "forbidden" | "revoked" };

export async function getActiveRelationForAccount(
  db: D1DatabaseLike,
  relationId: string,
  accountId: string,
): Promise<RelationAccess> {
  const row = await db
    .prepare(
      "SELECT relation_id, account_lo, account_hi, status FROM relations WHERE relation_id = ? LIMIT 1",
    )
    .bind(relationId)
    .first<RelationRow>();
  if (!row || (row.account_lo !== accountId && row.account_hi !== accountId)) {
    return { ok: false, kind: "forbidden" };
  }
  if (row.status !== "active") {
    return { ok: false, kind: "revoked" };
  }
  return {
    ok: true,
    relation: {
      relation_id: row.relation_id,
      account_lo: row.account_lo,
      account_hi: row.account_hi,
      peer_account_id:
        row.account_lo === accountId ? row.account_hi : row.account_lo,
    },
  };
}
