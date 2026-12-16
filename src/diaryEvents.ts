export type DiaryEvent = {
  id: string;
  date: string;
  at: number;
  kind: "pet" | "todo";
  text: string;
  source?: "proactive";
};

export function recentDiaryEvents(events: readonly DiaryEvent[], limit: number): DiaryEvent[] {
  return events.map((event, index) => ({ event, index }))
    .sort((a, b) => b.event.at - a.event.at || a.index - b.index)
    .slice(0, limit).map(({ event }) => event);
}
