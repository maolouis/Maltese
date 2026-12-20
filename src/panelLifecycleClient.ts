import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { hasPlacement, isNewerStamp, sameStamp, type Retention, type Stamp } from './panelLifecycleLogic';

type Monitor = { key: string; work: { x: number; y: number; width: number; height: number }; dpi: number; resolved: boolean };
type Reply = { status: string; generation: number; epoch: number; ticket: number | null; draftRevision: number; monitor: Monitor | null; placement: { dpi: number; scroll: { viewportWidth: number; viewportHeight: number } | null } | null };
export type DraftSnapshot = { data: string | null; source: 'pending' | 'journal' | 'primary' | 'none'; dirty: boolean; revision: number };

export class PanelLifecycleClient {
  private current: Stamp | null = null;
  private identity: { generation: number; epoch: number } | null = null;
  private unlisten: UnlistenFn | null = null;
  private disposed = false;
  private draftRevision = 0;
  constructor(private element: HTMLElement, private onError: (message: string) => void) {}
  async start(): Promise<void> {
    this.unlisten = await listen<Stamp>('maltese-panel-measure', ({ payload }) => { void this.measure(payload); });
    if (this.disposed) { this.unlisten(); return; }
    const snapshot = await invoke<Reply>('panel_open');
    if (this.disposed || snapshot.status !== 'ok') return;
    if (!this.current) this.identity = { generation: snapshot.generation, epoch: snapshot.epoch };
    this.draftRevision = snapshot.draftRevision;
    await invoke<Reply>('panel_report_ready', { generation: snapshot.generation, epoch: snapshot.epoch });
    if (snapshot.ticket !== null) void this.measure({ generation: snapshot.generation, ticket: snapshot.ticket, epoch: snapshot.epoch });
  }
  dispose(): void { this.disposed = true; this.unlisten?.(); }
  private async measure(stamp: Stamp): Promise<void> {
    if (this.disposed || !isNewerStamp(this.current, stamp)) return;
    this.current = stamp;
    this.identity = { generation: stamp.generation, epoch: stamp.epoch };
    try {
      const snapshot = await invoke<Reply>('panel_open');
      if (this.disposed || !sameStamp(this.current, stamp) || snapshot.status !== 'ok' || snapshot.generation !== stamp.generation || snapshot.epoch !== stamp.epoch || snapshot.ticket !== stamp.ticket || !snapshot.monitor?.resolved) return;
      const ready = await invoke<Reply>('panel_report_ready', { generation: stamp.generation, epoch: stamp.epoch });
      if (this.disposed || !sameStamp(this.current, stamp) || ready.status !== 'ok') return;
      const monitor = snapshot.monitor;
      const rect = this.element.getBoundingClientRect();
      const result = await invoke<Reply>('panel_report_metrics', {
        generation: stamp.generation, ticket: stamp.ticket,
        screen: { epoch: stamp.epoch, monitorKey: monitor.key, work: monitor.work, dpi: monitor.dpi },
        contentWidthDip: Math.max(rect.width, this.element.scrollWidth), contentHeightDip: Math.max(rect.height, this.element.scrollHeight),
        insetsDip: [0, 0, 0, 0], preferred: null,
      });
      if (this.disposed || !sameStamp(this.current, stamp) || !hasPlacement(result.status) || result.generation !== stamp.generation || result.epoch !== stamp.epoch || !result.placement) return;
      const scroll = result.placement.scroll;
      this.element.style.maxWidth = scroll ? `${scroll.viewportWidth * 96 / result.placement.dpi}px` : '';
      this.element.style.maxHeight = scroll ? `${scroll.viewportHeight * 96 / result.placement.dpi}px` : '';
      this.element.style.overflow = scroll ? 'auto' : '';
    } catch (error) { if (!this.disposed && sameStamp(this.current, stamp)) this.onError(String(error)); }
  }
  private async call(command: string, args: Record<string, unknown> = {}): Promise<Reply> {
    if (!this.identity) throw new Error('Panel is not ready');
    const result = await invoke<Reply>(command, { ...this.identity, ...args });
    if (result.status !== 'ok') throw new Error(result.status);
    return result;
  }
  async load(): Promise<DraftSnapshot> {
    if (!this.identity) throw new Error('Panel is not ready');
    const value = await invoke<DraftSnapshot>('panel_load_draft', { generation: this.identity.generation });
    this.draftRevision = value.revision;
    return value;
  }
  async retention(value: Retention): Promise<void> { await this.call('panel_set_retention', value); }
  async persist(data: string): Promise<void> {
    const result = await this.call('panel_persist_draft', { data, draftRevision: this.draftRevision });
    this.draftRevision = result.draftRevision;
  }
  async hide(): Promise<void> { await this.call('panel_hide'); }
}
