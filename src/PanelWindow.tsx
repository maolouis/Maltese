import { useEffect, useRef, useState } from 'react';
import { useTranslation } from './i18n';
import { PanelLifecycleClient } from './panelLifecycleClient';
import { retentionForLoadedDraft } from './panelLifecycleLogic';
import type { Retention } from './panelLifecycleLogic';
import './panelWindow.css';

const clean: Retention = { requestGenerating: false, editing: false, unsavedChanges: false, persistence: 'idle' };
export default function PanelWindow() {
  const t = useTranslation();
  const container = useRef<HTMLDivElement>(null);
  const client = useRef<PanelLifecycleClient | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const state = useRef<Retention>({ ...clean });
  const [draft, setDraft] = useState('');
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const enqueue = (job: () => Promise<void>) => {
    queue.current = queue.current.then(job).catch(e => { setError(String(e)); });
  };
  useEffect(() => {
    if (!container.current) return;
    let active = true;
    const c = new PanelLifecycleClient(container.current, message => { if (active) setError(message); });
    client.current = c;
    void (async () => {
      try {
        await c.start();
        const value = await c.load();
        if (active) {
          setDraft(value.data ?? '');
          setFailed(value.dirty);
          state.current = retentionForLoadedDraft(value.dirty);
          if (value.dirty) {
            await c.retention(state.current);
          }
          if (active) setReady(true);
        }
      } catch (e) { if (active) setError(String(e)); }
    })();
    return () => { active = false; c.dispose(); if (client.current === c) client.current = null; };
  }, []);
  function change(value: string) {
    setDraft(value);
    state.current = { ...state.current, editing: true, unsavedChanges: true };
    const next = { ...state.current };
    enqueue(async () => { await client.current?.retention(next); });
  }
  function save() {
    if (!client.current || saving) return;
    setSaving(true); setError('');
    const c = client.current;
    state.current = { ...state.current, editing: true, unsavedChanges: true, persistence: 'inFlight' };
    enqueue(async () => {
      try {
        await c.persist(draft);
        state.current = { ...clean };
        await c.retention(state.current);
        setFailed(false);
      } catch (e) {
        state.current = { ...state.current, editing: true, unsavedChanges: true, persistence: 'failed' };
        setFailed(true); setError(String(e));
        try { await c.retention(state.current); } catch { /* Keep the local draft and retry later. */ }
      } finally { setSaving(false); }
    });
  }
  function hide() { enqueue(async () => { await client.current?.hide(); }); }
  return <div className="panel-draft" ref={container}>
    <header><strong>{t.panelDraft.title}</strong><button type="button" onClick={hide} aria-label={t.common.close}>×</button></header>
    <textarea value={draft} disabled={!ready || saving} placeholder={ready ? t.panelDraft.placeholder : t.panelDraft.loading} onChange={e => change(e.target.value)} />
    {failed && <p role="alert">{t.panelDraft.failed}</p>}
    {error && <p role="status">{t.panelDraft.error}: {error}</p>}
    <button type="button" disabled={!ready || saving || !state.current.unsavedChanges} onClick={save}>{saving ? t.panelDraft.saving : failed ? t.common.retry : t.panelDraft.save}</button>
  </div>;
}
