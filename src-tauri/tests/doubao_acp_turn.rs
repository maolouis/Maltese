//! 纯协议模块的测试入口。
//!
//! `doubao_acp` 不依赖 Tauri，本来是放在 `src/doubao_acp.rs` 里的单元测试；但整包
//! `cargo test --lib` 的测试二进制在这台机器上起不来（STATUS_ENTRYPOINT_NOT_FOUND），
//! 所以把模块原样引进来，用独立测试二进制跑同一批用例：
//!
//! ```text
//! cargo test --test doubao_acp_turn
//! ```

#[path = "../src/agent_tools.rs"]
mod agent_tools;
#[path = "../src/paths.rs"]
mod paths;
#[path = "../src/agent_permission.rs"]
mod agent_permission;
#[path = "../src/agent_audit.rs"]
mod agent_audit;
#[path = "../src/doubao_permission.rs"]
mod doubao_permission;
#[path = "../src/doubao_acp.rs"]
mod doubao_acp;
