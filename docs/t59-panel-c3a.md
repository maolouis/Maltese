# T-59 panel backend (C-3a)

Native pet gestures request the independent hidden `panel` WebView, created through the serialized background window factory. The existing renderer remains the default. Creation failure restores the legacy shortcut panel. The panel UI is a separate C-3b deliverable.

The `panel_open` reply includes `status`, `generation`, `ticket`, `epoch`, `monitor` and `placement`. The panel calls `panel_report_ready` with `generation` and `epoch`; `panel_report_metrics` accepts `generation`, `ticket`, `screen` (`epoch`, `monitorKey`, `work`, `dpi`), `contentWidthDip`, `contentHeightDip`, `insetsDip` and optional `preferred`. Measurement requests also emit `maltese-panel-measure` with the current generation, ticket and epoch. The UI must use the latest ticket and screen snapshot, and treat `stale`, `rejected` and `unavailable` as no placement.

`panel_hide` and `panel_destroy_ack` accept generation and epoch. `panel_set_retention` accepts those fields plus `requestGenerating`, `editing`, `unsavedChanges`, and `persistence` (`idle`, `inFlight`, `timedOut`, `failed`). Hidden windows expire after 60 seconds unless retained; tickets invalidate old timer callbacks. `panel_persist_draft` accepts generation, epoch and UTF-8 `data`; it writes journal before primary, retaining the pending bytes and Failed state if either fails. Retry with the latest data. `panel_load_draft` returns pending data first, then journal, then primary. The journal is the recovery source after partial writes.

Window destruction is asynchronous: the controller waits until Tauri removes the old label from its manager before acknowledging destruction or creating the next generation. A timeout leaves the state in Destroying and logs an error rather than reusing the old window.

## Follow-up verification

Tauri's `destroy()` queues a runtime message; the manager removes the window in response to `Destroyed`. The controller remains in `Destroying` until manager removal, with a generation check before acknowledgement. The deterministic `destroy_waits_for_manager_removal_before_reopening` test checks that a pending reopen cannot reuse the old generation and that an old acknowledgement is ignored.

On 2026-12-20, `cargo check --locked --offline --lib` passed. A Common Controls v6 manifest was embedded in a copy of the offline test executable: `panel_placement` passed 40 tests, `geometry_authority` 13, `native_pet_window` 15, and `native_pet_lifecycle` 16, each with one and eight test threads. Three additional eight-thread native-window runs passed all 15 tests; eight prior repeated runs also passed. A previous eight-thread run reported five failures, but its output was truncated to the summary, so neither the initial failing assertion nor the cause can be established. Full output is retained for subsequent runs to make any recurrence diagnosable; no production or test synchronization change was made without evidence of its cause. These results do not rule out intermittent failures.

## C-3b frontend

The `panel` WebView uses a lightweight draft editor and does not mount the main pet loop. It subscribes before taking a lifecycle snapshot, reports readiness and measures only the latest generation, ticket and epoch. Accepted scroll constraints limit the viewport in DIP; stale or rejected replies do not change the layout. Editing and failed saves retain the window and the in-memory draft; saving again retries persistence. The full shortcut panel remains a separate future slice. Real WebView2 placement, mixed-DPI monitor changes and drag behavior still require Windows device verification.
