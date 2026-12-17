import React from "react";
import { createRoot } from "react-dom/client";
import { SoccerPanel } from "../../src/plugins/relation/SoccerPanel";
import { I18nProvider } from "../../src/i18n";
import type { RelationApi, RelationSession, RelationSummary } from "../../src/plugins/relation/api";
import type { SoccerSnapshot } from "../../src/plugins/relation/soccerTypes";
import "../../src/plugins/relation/RelationPlugin.css";

const self = { account_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", display_name: "我", device_token: "", refresh_token: "" } satisfies RelationSession;
const peer = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const relation = { relation_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", status: "active", peer: {account_id:peer,display_name:"小伙伴",character_id:"xiaojimao"} } satisfies RelationSummary;
let snapshot: SoccerSnapshot = {match_id:"dddddddd-dddd-4ddd-8ddd-dddddddddddd",relation_id:relation.relation_id,inviter_account:peer,status:"pending",turn:1,version:0,score_lo:0,score_hi:0,deadline_at:Math.floor(Date.now()/1000)+30,paused_at:null,winner_account:null,end_reason:null,rounds:[]};
const api = {
  soccerActive: async () => snapshot,
  soccerGet: async () => snapshot,
  soccerInvitation: async (_id:string, op:string) => {
    snapshot = {...snapshot,status:op === "accept" ? "playing" : "rejected",version:1,deadline_at:Math.floor(Date.now()/1000)+30,rounds:op === "accept" ? [{turn:1,attacker:peer,passed:0,shot:null,save:null,goal:null,settled_at:null}] : []};
    return snapshot;
  },
  soccerAct: async (_id:string, command:{direction:"left"|"center"|"right"}) => {
    snapshot = {...snapshot,version:2,rounds:[{...snapshot.rounds[0],save:command.direction,save_ready:true}]};
    return snapshot;
  },
  soccerCreate: async () => snapshot,
  soccerResign: async () => ({...snapshot,status:"finished",end_reason:"resigned",winner_account:peer}),
} as unknown as RelationApi;

createRoot(document.getElementById("root")!).render(<I18nProvider><main style={{maxWidth:360,margin:"20px auto",fontFamily:"sans-serif"}}><SoccerPanel api={api} relation={relation} self={self} /></main></I18nProvider>);
