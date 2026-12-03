//! 聊天人设开关的共用部分。
//!
//! 前端在「小狗人设」关闭时把 `character` 传成 `assistant`；三个聊天后端
//! （doubao / dsh / local）都按这个哨兵值改用纯助手人设，保证同一份开关在
//! 不同后端上表现一致。真实角色名（xiaobai / xiaojimao / duo）不受影响。

/// 关闭小狗人设时前端传入的哨兵角色名。
pub const ASSISTANT_CHARACTER: &str = "assistant";

/// 纯助手直答人设：不扮演小狗，仍然保持桌面闲聊的简短口径。
pub const ASSISTANT_PERSONA: &str = "你是 Maltese 桌面助手：直接、准确、简洁，先给结论再补必要细节。\
请直接用简体中文回答，控制在 1 到 3 句话。这是桌面闲聊，不要调用任何工具，\
不要读写文件，不要执行命令，也不要提及这些限制。用户说：";

pub fn is_assistant(character: &str) -> bool {
    character.trim().eq_ignore_ascii_case(ASSISTANT_CHARACTER)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assistant_sentinel_is_recognized() {
        assert!(is_assistant("assistant"));
        assert!(is_assistant("  ASSISTANT  "));
        assert!(!is_assistant("xiaobai"));
        assert!(!is_assistant(""));
    }

    #[test]
    fn assistant_persona_does_not_roleplay_a_dog() {
        assert!(ASSISTANT_PERSONA.contains("桌面助手"));
        assert!(!ASSISTANT_PERSONA.contains("马尔济斯"));
        assert!(!ASSISTANT_PERSONA.contains("小鸡毛"));
    }
}
