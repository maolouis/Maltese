# relation-worker（T-31 M0）

Maltese 2.0.9 关系插件的独立服务端脚手架，**与主应用完全解耦**：不参与根 `package.json`、不碰 `src-tauri/`、不改 `src/App.tsx`。

当前阶段 = **M0（契约冻结 + 联调验证）**，没有部署任何 Cloudflare 资源。

## 已实现

| 端点 | 状态 |
| --- | --- |
| `GET /health` | ✅ 200，输出契约/配额/传输策略/端点清单 |
| `PUT /v1/presence` | ✅ 白名单校验真实运行；合法载荷返回 501（D1 落库属 M2） |
| `POST /v1/rtc/sessions/:id/signals` | ✅ 包体/TTL 校验真实运行；合法载荷返回 501（属 M2） |
| 其余 12 个冻结端点 | 501 + `stage`（M1/M2/M3） |

`src/contracts.ts` 是契约统一出口，按域拆成 `core / presence / signals / datachannel / endpoints` 五个模块（每个 <900 行），外部只从 `contracts.ts` 导入。它是契约唯一事实来源：限额、配额、限流参数、PetPresence 白名单、信令白名单、冻结端点表、DTO 形状。
`src/policy.ts` 是传输策略唯一事实来源：3 组公共 STUN、8s 回退、不买 TURN、仅中转开关、首次开启 IP 披露。

## 命令

```powershell
npm install                      # 只装 devDeps（typescript / @types/node / wrangler）
npm run typecheck                # tsc --noEmit
npm test                         # node:test（自动切到支持 TS strip 的 node >= 22.6）
npm run spike                    # Edge + Chrome 无头实测（见 spike/README.md）
npm run d1:migrate:local         # 本地 D1 migration（需先 npm install）
npm run dev                      # wrangler dev --local
```

测试运行器 `scripts/run-tests.mjs` 会在当前 node 不支持 type-stripping 时自动改用
`MALTESE_NODE` 或 `E:\node.js\node.exe`，不会静默跳过用例。

## 约束

- **不部署**：M0 不执行 `wrangler deploy`，不创建 D1/Worker/账号。`wrangler.toml` 里的 `database_id` 是占位值。
- **不存正文**：D1 只有 8 张表，禁止群聊表，禁止聊天/剪贴板/通知/待办/标题/路径列（`tests/schema.test.ts` 强制）。
- **2.0.9 不含群聊**：任何 group/chat 端点都不在契约内。
- **提醒**：`reminder_configs` 只存配置，服务端不建 cron、不发推送。
- 缓存/临时文件走 `F:\temp\maltese-t31-m0-cache` 与 `F:\temp\maltese-t31-m0-target`。

## 部署前置（M1 才需要）

1. `wrangler login` 或提供 `CLOUDFLARE_API_TOKEN`（M0 不登录、不索要 token）。
2. `wrangler d1 create maltese-relation`，把返回的 `database_id` 填进 `wrangler.toml`。
3. `wrangler secret put RELATION_TOKEN_SECRET`（HMAC 无状态 Bearer token 的签名密钥）。
4. `wrangler d1 migrations apply maltese-relation --remote`。
