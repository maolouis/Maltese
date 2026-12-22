// T-62 S1：桌宠统一情绪内核（纯函数，无 React / DOM / Tauri 依赖，Node 可直接单测）。
//
// 分层约定：
//   内容信号（标题 / 标签 / 类别 / 互动强度） → PetMood
//     → 标准 PetState（pickStateForMood，不新增状态词表）
//     → 角色帧池（现有 characterFramesForState / duo 情绪筛选 / T-67 Provider）
//
// 安全边界（T-62 红线）：
//   - 情绪内核只做本地确定性映射，不发起任何模型 / 工具 / Tauri 调用；
//   - 视频评论仍只能走 Rust 侧 `video-comment` 的 force_strict 会话，情绪逻辑
//     不得绕到任何带工具的 Agent 会话里。
//
// 2.1.1 集成拆分（守 900 行模块预算，导出保持不变）：
//   - petEmotionCore.ts：PetMood 词表、双向映射、状态权重与 pickStateForMood、sticker / 原生 hint 映射；
//   - petEmotionInference.ts：关键词词典、inferPetMood、活动类别与场景决策 resolveSceneMood。
// 本文件保留为统一入口，既有 `from "./petEmotion"` 引用无需改动。

export * from "./petEmotionCore.ts";
export * from "./petEmotionInference.ts";
