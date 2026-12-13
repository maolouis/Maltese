//! T-35：豆包 CLI 模型清单（`doubao model list --json`）解析 / 缓存 / 降级回归。
//!
//! 运行：`cargo test --test doubao_model_catalog`
//!
//! `doubao_model_catalog` 不依赖 Tauri；把 `doubao_acp` 一起按路径引入，
//! 让纯逻辑在这个独立测试二进制里跑（整包 lib 测试在这台机器上起不来）。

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
#[path = "../src/doubao_model_catalog.rs"]
mod doubao_model_catalog;

use doubao_acp::ModelCapability;
use doubao_model_catalog::{
    catalog_view, clear_cache, models_for_chat, parse_model_list, refresh_models,
};
use std::sync::Mutex;

/// 缓存是进程级全局状态，涉及缓存的用例串行执行，避免线程交错互相污染。
static CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

const MODEL_LIST_OUTPUT: &str = r#"
[cli-chat] {"level":"info","eventName":"cli_task_started","meta":{"request_id":"script-1"}}
{"type":"result","subtype":"success","is_error":false,"result":{"type":"model_list","models":[
{"id":"9","name":"Auto","is_default":false,"efforts":["low","medium","high"],"default_effort":"medium"},
{"id":"person-glm-5-4","name":"GLM 5.4","is_default":false,"efforts":["low","high","max"],"default_effort":"high"},
{"id":"person-deepseek-v4-1-flash-261017","name":"DeepSeek V4.1 Flash","is_default":true,"efforts":["low","medium","high","xhigh","max"],"default_effort":"max"}
]}}
[cli-chat] {"level":"info","eventName":"cli_task_finished"}
"#;

fn sample_models() -> Vec<ModelCapability> {
    vec![
        ModelCapability {
            id: "9".into(),
            name: "Auto".into(),
            efforts: vec!["low".into(), "medium".into(), "high".into()],
            default_effort: "medium".into(),
            is_default: false,
        },
        ModelCapability {
            id: "person-glm-5-4".into(),
            name: "GLM 5.4".into(),
            efforts: vec!["low".into(), "high".into(), "max".into()],
            default_effort: "high".into(),
            is_default: false,
        },
        ModelCapability {
            id: "person-deepseek-v4-1-flash-261017".into(),
            name: "DeepSeek V4.1 Flash".into(),
            efforts: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            default_effort: "max".into(),
            is_default: true,
        },
    ]
}

#[test]
fn parses_per_model_efforts_and_default_flags() {
    let models = parse_model_list(MODEL_LIST_OUTPUT).expect("parse model list");
    assert_eq!(models.len(), 3);
    let glm = models
        .iter()
        .find(|model| model.id == "person-glm-5-4")
        .expect("GLM 5.4");
    assert_eq!(glm.name, "GLM 5.4");
    assert_eq!(glm.efforts, vec!["low", "high", "max"]);
    assert_eq!(glm.default_effort, "high");
    assert!(!glm.is_default);
    let default = models.iter().find(|model| model.is_default).expect("默认模型");
    assert_eq!(default.id, "person-deepseek-v4-1-flash-261017");
    assert_eq!(default.efforts.len(), 5);
}

#[test]
fn parses_model_list_error_and_empty_output() {
    let error = parse_model_list(
        r#"{"type":"result","subtype":"error","is_error":true,"errors":["请先登录"]}"#,
    )
    .unwrap_err();
    assert!(error.contains("请先登录"), "CLI 的原始原因要保留");

    let error = parse_model_list("[cli-chat] {\"level\":\"info\"}").unwrap_err();
    assert!(error.contains("没有返回可用模型"));
}

#[test]
fn cache_reuse_and_stale_degradation() {
    let _guard = CACHE_TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    clear_cache();

    // 第一次：真的跑「CLI」，结果进缓存。
    let models = refresh_models(&|args| {
        assert_eq!(args, &["model", "list", "--json"]);
        Ok(MODEL_LIST_OUTPUT.to_string())
    })
    .expect("refresh");
    assert_eq!(models.len(), 3);

    // 新鲜缓存期内：聊天链路绝不额外起进程。
    let cached = models_for_chat(false, &|_args| panic!("新鲜缓存不应再跑 CLI"));
    assert_eq!(cached.len(), 3);

    // CLI 失败：展示接口回退到过期快照并带 error，不把前端打挂。
    let view = catalog_view(true, &|_args| Err("豆包 CLI 探测超时。".to_string()));
    assert!(view.stale, "CLI 失败必须标记 stale");
    assert!(view.from_cache, "失败时返回的是缓存");
    assert_eq!(view.models.len(), 3, "过期清单仍然给前端展示");
    assert!(view.error.unwrap_or_default().contains("探测超时"));

    // 聊天链路在没有缓存且 CLI 失败时返回空清单（调用方据此不下发参数）。
    clear_cache();
    let empty = models_for_chat(true, &|_args| Err("模型列表读取失败".to_string()));
    assert!(empty.is_empty());

    clear_cache();
}

#[test]
fn cached_view_does_not_spawn_cli() {
    let _guard = CACHE_TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    clear_cache();
    let _ = refresh_models(&|_args| Ok(MODEL_LIST_OUTPUT.to_string())).expect("refresh");
    let view = catalog_view(false, &|_args| panic!("新鲜缓存不应再跑 CLI"));
    assert_eq!(view.models.len(), 3);
    assert!(view.from_cache);
    assert!(view.error.is_none());
    clear_cache();
}

#[test]
fn sample_models_matches_parsed_model_list() {
    // 防止测试用的手写清单和解析结果漂移（GLM 5.4 只支持三档是 T-35 的关键事实）。
    assert_eq!(parse_model_list(MODEL_LIST_OUTPUT).unwrap(), sample_models());
}
