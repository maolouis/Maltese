//! 纯人设契约测试入口。
//!
//! `chat_persona` 不依赖 Tauri，但整包 `cargo test --lib` 的测试二进制在这台机器上
//! 会 STATUS_ENTRYPOINT_NOT_FOUND（0xC0000139，已知工具链问题），所以像
//! `doubao_acp_turn` 一样把模块原样引入独立测试二进制：
//!
//! ```text
//! cargo test --test chat_persona_contract
//! ```

#[path = "../src/chat_persona.rs"]
mod chat_persona;
