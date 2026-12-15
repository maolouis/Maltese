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
- 停用名单同步（P1-1）：新增 `sync_disabled_plugins` 命令，在启动刷新、固定窗对账与 `set_plugin_enabled` 时把旧版 `maltese-disabled-plugins` 完整合并到 Rust `disabledPluginIds`；卸载插件（`Removed` 生命周期）时同步清理两端停用记录；同步失败时回滚前端乐观状态。
- 宿主注册表与标签栏隔离（P1-2）：`HOST_PINNED_PLUGIN_LABELS`、`HOST_PLUGIN_ICONS` 与 `HOST_PLUGIN_RENDERERS` 改用无原型对象（`Object.create(null)`）配合 `Object.hasOwn` 和值类型校验，未注册的 `ui: "host"` 与原型链键名规范降级为 `unsupported`；固定窗标签栏与根视图增加文本归一化与 React ErrorBoundary 兜底，确保单个坏清单无法拖垮内置固定页。
