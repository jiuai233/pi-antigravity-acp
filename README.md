# pi-antigravity-acp

Pi 的 Antigravity 原生 ACP（Agent Client Protocol）Provider 扩展，通过 `agy acp` 与本地 loopback MCP 工具桥接执行 Pi 工具链，并提供额度面板与前缀缓存审计。

## 安装

```bash
pi install git:github.com/jiuai233/pi-antigravity-acp
```

运行前提：

- Node.js 24+
- 已安装并完成认证的本地 `agy` CLI

## 可选：AGY 默认代理安全模式

自定义代理在部分环境中观察到更高的额度扣减（曾达到默认代理的 4 倍）。可改用 AGY 自带代理，由 ACP 在会话启动时追加 Pi 规则与完整 MCP 工具目录：

```bash
AGY_ACP_AGENT_MODE=default pi
```

该模式要求 Linux、可用的 Bubblewrap（`bwrap`）及非特权用户命名空间、已通过本地 AGY CLI 完成 OAuth 登录，并使用支持 `--settings` 和 ACP `systemPrompt.append` 的 AGY。`/agy-acp doctor` 显示当前 `agentMode`。不设置变量或指定 `AGY_ACP_AGENT_MODE=custom` 时使用原有自定义代理。切换后重新启动 Pi；下一次请求按有效 Pi 历史重建原生会话，首轮缓存会冷启动。

- **工具仍由 Pi 执行。** 私有 MCP 只发布当前 Pi 启用的工具（排除递归包装器），保留原始参数与 Schema。工具变更即时刷新桥接权限，执行仍经过 Pi 的工具钩子和确认。
- **两层原生硬限制。** `--settings` 的 `permissions.deny` 独立禁用命令、文件写入/编辑和 URL 操作。`PreToolUse` 拒绝其他原生工具，只允许本桥已发布的 MCP 别名，以及 `read_file`/`view_file` 读取本会话的桥接归档和当前原生对话的 offload 图片。ACP 权限回调同样检查读取范围并只允许单次授权。用户图片仍通过 ACP 原生图片块传输。
- **隔离范围。** AGY 在独立工作目录和私有 home 运行，凭据文件只读挂载；共享网络用于 AGY 和本地 MCP。使用系统 CA 与无凭据 HTTP(S) 代理。启动或权限配置失败时直接报错；摘要使用独立、无工具的会话，闭卷 profile 继续走原有代理。

## 内置命令

- `/agy-usage`：查看当前账号的 Antigravity 5 小时与周额度（优先复用活跃 ACP 连接，无活跃会话时按需冷查询；60 秒内打开复用缓存，弹窗内点 `Refresh` 强制实时刷新）。
- `/agy-acp [status|cache|reset|doctor|models]`：
  - `status`（默认）：查看当前会话绑定的原生 `conversationId`、模型、步数及上次缓存命中率。
  - `cache`：查看本地与原生前缀/用量采样审计详情。
  - `reset`：中止当前执行并清除 ACP 原生会话绑定与状态栏缓存记录（保留 Pi 聊天记录，下轮新建原生会话）。
  - `doctor`：输出本地二进制路径、运行时、模型目录和缓存审计诊断（不发模型请求）。
  - `models`：手动运行 `agy models` 刷新模型目录并更新缓存。

## 目录结构

- `plugin/`：ACP 运行时、MCP 工具桥、结构化历史同步、额度桥与离线单测。
- `docs/`：架构说明、错误恢复边界、踩坑表与安全约束。

完整历史交接物（`host-reference/`、`evidence/`、`SOURCE.json`、`manifest.json` 等）已归档在 Git tag `archive/handoff-kit-0.1.11`。

## 开发与测试

```bash
npm test
npm run typecheck
```

- `npm test` 会自动回退复用本机全局 `@earendil-works/pi-*` 宿主包，即使在 `pi install` 安装的目录中也可直接执行全部离线测试。
- `npm run typecheck` 需要本地或全局可用的 `tsc`（或通过 `PI_ACP_TSC_BIN` 指定）。
- 许可信息见 [THIRD_PARTY.md](THIRD_PARTY.md) 与 [plugin/THIRD_PARTY.md](plugin/THIRD_PARTY.md)。
