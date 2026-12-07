// App 读取 Orca 插件设置的薄入口。
//
// 真正的迁移与命名空间逻辑在 `plugins/orca-monitor/orcaBubbleSettings.ts`；
// App 只依赖这个顶部模块，避免把插件 UI 目录直接带进主壳（并保持现有
// 「App 不直接 import 插件界面」的架构测试通过）。
export { useOrcaPluginBubbleSettings } from "./plugins/orca-monitor/orcaBubbleSettings.ts";
