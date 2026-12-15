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
- 停用名单同步（P1-1）：新增 `sync_disabled_plugins` 命令与一次性迁移标记（`maltese-disabled-plugins-rust-migrated-v1`），仅在首次迁移完成前合并旧版 `maltese-disabled-plugins` 到 Rust `disabledPluginIds`，迁移后以 Rust 已提交态为准；固定窗不再用未订阅缓存调用 `forgetPluginDisabled` 回写存储；`saveDisabledPlugins` 写盘失败时显式上报并由 Rust 状态修复内存镜像。
- 卸载期间停用隔离与独立插件窗失效（P1-1）：`PluginsPanel` 仅在 `remove_plugin` 确认卸载后才清理重装默认停用标记；`PluginWindow` 监听 `maltese-plugin-state-changed`（`removed`）与 `maltese-plugins-changed` 并核实 `list_plugins`，插件卸载后立即清空缓存对象并拒绝挂载。
- 写盘失败时的卸载通知兜底（新 P1）：`plugins::remove_plugin` 删除目录后若 `pinned_window::plugin_lifecycle_changed` 写盘失败，不递增持久化 `generation`，但仍清理内存停用表/活动页并广播带 `persisted: false` 与 `persistError` 的失效/状态事件，同时向主窗返回部分失败提示。
- 宿主注册表与标签栏隔离（P1-2）：`HOST_PINNED_PLUGIN_LABELS`、`HOST_PLUGIN_ICONS` 与 `HOST_PLUGIN_RENDERERS` 改用无原型对象（`Object.create(null)`）配合 `Object.prototype.hasOwnProperty.call` 和值类型校验，未注册的 `ui: "host"` 与原型链键名规范降级为 `unsupported`；固定窗标签栏与根视图增加文本归一化与 React ErrorBoundary 兜底，确保单个坏清单无法拖垮内置固定页。
