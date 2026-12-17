# T-57 踢球客户端基础

代理只允许服务端已定义的创建、查询活动对局、查询对局、动作和认输五种方法与路径；活动对局查询要求唯一的 UUID `relation_id` 参数。账号认证、关系成员和拉黑检查由既有代理和服务端处理，前端不持有额外凭据。

关系页在有已登录、有效配对时启动控制器，单个请求结束后间隔两秒再次查询完整快照，退出、切换关系或收到 403 时停止。版本倒退的快照丢弃；服务端每次都返回完整快照，发生版本跳跃或 409 时通过完整查询恢复。一次命令因网络错误重试时保留原 `client_action_id`、回合和版本；409 后不自动以新版本重放。比分、六回合、超时、断线、认输及终局均以服务端快照为准。`SoccerSceneAdapter` 留给后续游戏画面订阅；当前尚无入口、操作控件和画面。

服务端足球路由直接调用 `soccerRoute`，不进入 presence GET 每设备每分钟 10 次的桶；因此两秒轮询不消耗该桶，但当前服务端没有足球专用限流，反向代理或未来限流配置需要另行核对。控制器仅在关系页有效时运行，避免在后台永久轮询。

本地测试：`node --test tests/t57-soccer-sync.test.mjs tests/t57-soccer-client-integration.test.mjs` 和 `node --test relation-worker/tests/t57-soccer.test.ts relation-worker/tests/t57-soccer-concurrency.test.ts`。双端模拟连接本地 SQLite 服务端，每局六回合，每个动作重复 100 次并丢失首次响应、逆序交付旧快照、回合间重连；这不替代真实 Windows 双机、真实网络抖动和游戏画面验收。

代理测试程序在当前 Windows 环境启动时返回 STATUS_ENTRYPOINT_NOT_FOUND；提取相同白名单函数和测试、替换 HTTP 方法及错误类型的独立 Rust 测试通过，该验证不能替代完整程序测试。
