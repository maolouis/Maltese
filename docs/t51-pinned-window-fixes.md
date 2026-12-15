# T-51 固定窗修复

本版本修复了真机 QA 暴露的四类问题：启动恢复现在从异步 worker 投递固定窗创建；旧版
`relationship` 被识别为不可嵌入页并安全回退到 `builtin:assistant`；固定页事件携带的
`generation`/`updatedAt` 在前端单调校验，回退期间会丢弃迟到插件事件；快捷页搜索框、Tab
按钮和其它控件补充了可见焦点环，活动 Tab 会自动滚动到可视区。

新增的 `pinned-page-sync`、固定页注册表和启动恢复单测覆盖版本顺序、旧插件降级与主线程
创建保护。固定页状态文件仍由 Rust 侧写入并作为跨窗口同步权威来源。

台球使用专有提示卡片：固定页保留 `plugin:billiards`，卡片立即提供打开全屏窗口的入口，
重启恢复也保留该状态；插件停用或卸载时仍回退快捷页。旧版 relationship、未安装及其他失效
插件继续回退。固定窗按顺序持久化本地选择，回退期间拒绝迟到的插件快照，已处理版本的事件不会覆盖新状态。
快捷页在窄窗口中使用单列和内部纵向滚动，搜索焦点环使用不透明高对比色。

P1 架构复审修复补充：
- 停用名单同步（P1-1）：`webview_profile_guard` 暴露 `is_fallback_webview_profile()` 并随 `get_disabled_plugin_state` 返回 `fallbackProfile`；前端通过 `readLegacyDisabledPlugins` 区分「确认读取且为空」与「备用配置/读取异常」，未迁移状态下命中备用配置或读取异常时禁止向 Rust 提交 `finalizeMigration: true`（`set_plugin_enabled` 与 `sync_disabled_plugins` 同步受守卫约束），待回到正常主配置成功读出旧列表后再一次性写入 `disabledMigrated: true` 并对全部窗口生效；`localStorage` 不可用或写入/标记写入失败时返回显式错误并提示用户，不再误报成功或覆盖权威态。
- 卸载期间停用隔离与独立插件窗恢复（P1-1）：`PluginsPanel` 仅在 `remove_plugin` 确认卸载后才清理重装默认停用标记；`PluginWindow` 统一在打开事件和 `get_active_plugin` 重载恢复路径先核实 `list_plugins` 与 Rust 权威停用表后再挂载或派发设置意图，插件卸载后立即清空缓存对象并拒绝挂载。
- 写盘失败时的卸载通知兜底（新 P1）：`plugins::remove_plugin` 删除目录后若 `pinned_window::plugin_lifecycle_changed` 写盘失败，不递增持久化 `generation`，但仍清理内存停用表/活动页并广播带 `persisted: false` 与 `persistError` 的失效/状态事件，同时向主窗返回部分失败提示。
- 宿主注册表与标签栏隔离（P1-2）：`HOST_PINNED_PLUGIN_LABELS`、`HOST_PLUGIN_ICONS` 与 `HOST_PLUGIN_RENDERERS` 改用无原型对象（`Object.create(null)`）配合 `Object.prototype.hasOwnProperty.call` 和值类型校验，未注册的 `ui: "host"` 与原型链键名规范降级为 `unsupported`；固定窗标签栏与根视图增加文本归一化与 React ErrorBoundary 兜底，确保单个坏清单无法拖垮内置固定页。
