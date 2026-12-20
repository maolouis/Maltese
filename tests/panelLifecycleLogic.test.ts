import test from 'node:test';
import assert from 'node:assert/strict';
import { sameStamp, isNewerStamp, hasPlacement, blocksDestruction, isPanelView, retentionForLoadedDraft } from '../src/panelLifecycleLogic.ts';

test('only current generation, ticket and epoch may apply a measurement', () => {
  const current = { generation: 2, ticket: 5, epoch: 3 };
  assert.equal(sameStamp(current, { ...current }), true);
  for (const old of [{ ...current, generation: 1 }, { ...current, ticket: 4 }, { ...current, epoch: 2 }]) {
    assert.equal(sameStamp(current, old), false);
    assert.equal(isNewerStamp(current, old), false);
  }
  assert.equal(isNewerStamp(current, { ...current, ticket: 6 }), true);
});
test('non-success responses never produce a placement', () => {
  for (const status of ['stale', 'rejected', 'unavailable']) assert.equal(hasPlacement(status), false);
  assert.equal(hasPlacement('ok'), true);
});
test('failed persistence and unsaved edits block destruction', () => {
  const editing = { requestGenerating: false, editing: true, unsavedChanges: true, persistence: 'failed' };
  assert.equal(blocksDestruction(editing), true);
  assert.equal(editing.editing && editing.unsavedChanges, true);
  assert.equal(blocksDestruction({ ...editing, editing: false, unsavedChanges: false }), true);
  assert.equal(blocksDestruction({ ...editing, editing: false, unsavedChanges: false, persistence: 'idle' }), false);
});
test('detects panel by query or label without affecting main', () => {
  assert.equal(isPanelView('?view=panel'), true);
  assert.equal(isPanelView('?window=panel'), true);
  assert.equal(isPanelView('', 'panel'), true);
  assert.equal(isPanelView('', 'main'), false);
  assert.equal(isPanelView('?window=settings'), false);
});
test('only recovered dirty drafts block destruction on reopen', () => {
  assert.equal(blocksDestruction(retentionForLoadedDraft(false)), false);
  assert.equal(blocksDestruction(retentionForLoadedDraft(true)), true);
  assert.equal(retentionForLoadedDraft(true).persistence, 'failed');
  assert.equal(retentionForLoadedDraft(false).persistence, 'idle');
});
