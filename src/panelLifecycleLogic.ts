export type Stamp = { generation: number; ticket: number; epoch: number };
export type Persistence = 'idle' | 'inFlight' | 'timedOut' | 'failed';
export type Retention = { requestGenerating: boolean; editing: boolean; unsavedChanges: boolean; persistence: Persistence };
export function isPanelView(search: string, label?: string): boolean {
  const params = new URLSearchParams(search);
  return params.get('window') === 'panel' || params.get('view') === 'panel' || label === 'panel';
}
export function sameStamp(a: Stamp | null, b: Stamp): boolean {
  return !!a && a.generation === b.generation && a.ticket === b.ticket && a.epoch === b.epoch;
}
export function isNewerStamp(current: Stamp | null, next: Stamp): boolean {
  return !current || next.generation > current.generation || (next.generation === current.generation && (next.epoch > current.epoch || (next.epoch === current.epoch && next.ticket > current.ticket)));
}
export function hasPlacement(status: string): boolean { return status === 'ok'; }
export function blocksDestruction(r: Retention): boolean {
  return r.requestGenerating || r.editing || r.unsavedChanges || r.persistence !== 'idle';
}
export function retentionForLoadedDraft(dirty: boolean): Retention {
  return { requestGenerating: false, editing: dirty, unsavedChanges: dirty, persistence: dirty ? 'failed' : 'idle' };
}
