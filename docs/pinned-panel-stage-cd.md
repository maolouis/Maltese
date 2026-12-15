# T-51 pinned panel stages C/D

`PinnedPanel` reads `get_pinned_page_snapshot` first, then reconciles the
plugin catalog and Rust disabled-plugin list. The old `get_pinned_page` and
localStorage values remain startup fallbacks for older installations. Page
changes call `set_pinned_page` without recreating the window.

`PinnedPluginHost` owns host-plugin rendering and third-party iframe cleanup.
Host render failures, iframe errors, and the eight-second load timeout become a
runtime-error state. Third-party pages use the manifest path supplied by the
registry and the restricted sandbox from stage A. The invalidation and plugin
lifecycle events immediately return the panel to `builtin:assistant`; the old
host or iframe is unmounted and a short `role=status` notice is shown.

`PinnedAssistantPanel` is a fixed-window-specific layout. It uses a solid
high-contrast surface, a 320–399px single-column breakpoint, and two columns
from 400px through 560px. Fixed-window shortcut cards intentionally omit drag
sorting; management and ordering remain in the main assistant panel. Long
names and paths wrap, action hit targets remain at least 34px, and the tab bar
scrolls horizontally when plugin names exceed the narrow window.
