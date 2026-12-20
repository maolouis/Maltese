# T-59 panel backend (C-3a)

Native pet gestures request the independent hidden `panel` WebView, created through the serialized background window factory. The existing renderer remains the default. Creation failure restores the legacy shortcut panel. The panel UI is a separate C-3b deliverable.

The `panel_open` reply includes `status`, `generation`, `ticket`, `epoch`, `monitor` and `placement`. The panel calls `panel_report_ready` with `generation` and `epoch`; `panel_report_metrics` accepts `generation`, `ticket`, `screen` (`epoch`, `monitorKey`, `work`, `dpi`), `contentWidthDip`, `contentHeightDip`, `insetsDip` and optional `preferred`. Measurement requests also emit `maltese-panel-measure` with the current generation, ticket and epoch. The UI must use the latest ticket and screen snapshot, and treat `stale`, `rejected` and `unavailable` as no placement.

`panel_hide` and `panel_destroy_ack` accept generation and epoch. `panel_set_retention` accepts those fields plus `requestGenerating`, `editing`, `unsavedChanges`, and `persistence` (`idle`, `inFlight`, `timedOut`, `failed`). Hidden windows expire after 60 seconds unless retained; tickets invalidate old timer callbacks. `panel_persist_draft` accepts generation, epoch and UTF-8 `data`; it writes journal before primary, retaining the pending bytes and Failed state if either fails. Retry with the latest data. `panel_load_draft` returns pending data first, then journal, then primary. The journal is the recovery source after partial writes.

Window destruction is asynchronous: the controller waits until Tauri removes the old label from its manager before acknowledging destruction or creating the next generation. A timeout leaves the state in Destroying and logs an error rather than reusing the old window.
