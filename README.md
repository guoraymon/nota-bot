# nota-bot

轻量级单进程 IM Agent 机器人（Bun + TypeScript），支持钉钉 Stream 与 QQ 官方通道、双 Agent 异步分工（`pi` 主对话 + `claude` 只读代码子助手）、长期记忆、定时任务、代码审查及本地管理后台。

## 快速开始

```bash
bun install
cp config.example.json config.json
# 编辑 config.json 填入通道凭据、owners 与 allowedPaths
bun run index.ts
```

## 常用命令

```bash
bun run typecheck   # TypeScript 类型检查
bun test            # 运行全部单元测试
bun run smoke:mcp   # MCP 本地工具冒烟测试
bun run review      # 手动运行 code_review（支持 --job <id> --date YYYY-MM-DD --range <git-range> --dry-run --verbose）
```

## 架构概览

- `index.ts`：启动装配（通道、MCP 工具服务、记忆注入、调度器、管理后台）。
- `src/pi-bridge.ts` / `src/claude-bridge.ts`：基于 `stdin` 传参的 CLI 桥接，支持 `AbortSignal` 与 Windows 进程树清理；`ClaudeBridge` 按内容哈希隔离提示词与配置文件。
- `src/task-agent.ts`：后台异步只读代码查询控制器（`ask_code_assistant` / `cancel_code_assistant`），支持中断替换与 `continue: true` 续接。
- `src/dingtalk.ts` / `src/dingtalk-api.ts` / `src/dingtalk-parser.ts` / `src/dingtalk-format.ts`：钉钉 Stream 接入、引用/卡片解析、长文分块与 webhook 失效自动回退主动推送。
- `src/channels/qq.ts`：QQ C2C 通道接入。
- `src/memory/`：SQLite 长期记忆（作用域隔离、`owners` 权限控制、新会话首轮快照注入）。
- `src/scheduler/` + `src/tasks/`：SQLite 定时任务调度（cron / 一次性、补跑合并、防重入、熔断停用、代码审查与通用 prompt 任务）。
- `src/admin-server.ts` / `src/admin-ui.ts`：本地管理后台（对话历史、定时任务、记忆管理），支持 Token 鉴权。

## 聊天内置指令

- `/new`、`/reset`：开启新会话（同时取消未完成的后台查询并重置首轮记忆注入状态）。
- `/cancel`、`/stop`：中断当前会话正在运行的后台代码查询任务。
- `/id`（钉钉）：查看当前会话的 `channelKey` / `conversationId` / `senderStaffId` / `robotCode` / `sessionId`。
