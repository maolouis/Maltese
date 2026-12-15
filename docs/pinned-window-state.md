# Fixed window state (T-51 stage B)

Rust owns the fixed-page state in `data/pinned-window.json`. The file uses a
camel-case schema with `schemaVersion`, `pinned`, `pageId`, `pluginId`,
`updatedAt`, and a monotonic `generation`. A write goes through a temporary
file and rename before the in-memory cache or window event is changed. Legacy
bare page values (`chat`, `todo`, `music`, and `assistant`) are normalized to
`builtin:*`; malformed files fall back to the assistant page.

`get_pinned_page` remains the legacy string query. `get_pinned_page_snapshot`
returns the structured state used by the pinned panel, including fallback,
failure reason, generation, and timestamp. `set_pinned_page` changes the page
without recreating the pinned window.

Plugin enable/disable state is persisted alongside the pinned state. Install,
enable, disable, and removal increment `generation` and emit
`maltese-plugin-state-changed` plus `maltese-plugin-list-changed`. Removing or
disabling the active plugin writes `builtin:assistant` and emits
`maltese-pinned-page-invalidated` with the original page, plugin, state, and
fallback. `billiards` remains explicitly unsupported inside the pinned window.
Legacy `maltese-disabled-plugins` entries are migrated once into `disabledPluginIds`
via `sync_disabled_plugins` and `set_plugin_enabled` (persisted in Rust as
`disabledMigrated: true` and queried via `get_disabled_plugin_state`, which also
exposes `fallbackProfile` from `webview_profile_guard::is_fallback_webview_profile`).
If the process falls back to a temporary WebView2 profile (`fallbackProfile: true`)
or `localStorage` cannot be read reliably before migration, Rust refuses to mark
`disabledMigrated = true` so the primary profile's legacy list is preserved and
migrated on the next normal launch. Once `disabledMigrated` is true in
`pinned-window.json`, Rust ignores stale legacy re-sync attempts and both
main/standalone windows reconcile against Rust's authoritative list on
reload/recovery. Plugin removal (`Removed`) clears the plugin id from
`disabledPluginIds` so reinstalled plugins start enabled consistently. If
`pinned-window.json` fails to persist during `Removed`, Rust keeps the persisted
`generation` unbumped while still clearing the active in-memory page/disabled
entry and emitting `persisted: false` invalidation/state events so windows
immediately unmount the deleted plugin.
