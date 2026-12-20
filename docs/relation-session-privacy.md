# 关系账号会话存储

会话写入和读取均使用明确的字段白名单；读取旧格式时重写净化后的数据。恢复码仅保留在当前界面内存中，确认后清除；旧版本的待确认码在插件启动时从会话存储删除。重启后无法再次显示恢复码，请在首次展示时保存。

窗口隐藏、失去焦点或页面退出时，正在展示的恢复码也会立即清除。

Late account responses are discarded after the window is hidden, closed, or loses focus.
