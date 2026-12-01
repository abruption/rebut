# 运维与恢复

[한국어](../ko/operations.md) · [English](../en/operations.md) · **简体中文** · [日本語](../ja/operations.md)

[README](../../../README.zh-CN.md) · [安装](installation.md) · [配置](configuration.md)

## unknown 恢复

`reserved` 可能仍在运行或已中断；`unknown` 表示结果或用量不确定。两者均可能已计费，不自动重试、到期或退款。一个未解决请求就可能占用默认槽位并阻止新审查。

1. 用相同后端、身份和 `REBUT_CONFIG_DIR` 查询 `rebut status REQUEST_ID`。ID 丢失时，可用 `rebut status --pending` 查看最多 100 条预留或状态未知的请求。支持此命令的 Worker 只显示当前认证身份的请求，`has_more` 表示还有未列出的记录。旧 Worker 支持按 ID 查询。两种查询都不会调用模型。 本地查询无需供应商密钥，Worker 查询使用已有的接入令牌。
2. 停止宿主，备份已关闭的本地 SQLite 和设置。Worker D1 使用 Cloudflare 导出/Time Travel 备份。
3. 对照原 ID、输入哈希、配置档及可用的供应商请求/用量证据。仅 `not_found` 不证明未执行，不以其他后端或新 ID 重试。
4. 不确定时保留行、全额记账预留和槽位。只有具有独立证据的操作者才可核对并结算对应 `(principal, request_id)`；应用没有强制释放、退款或删除工具。
5. 明确要启动**另一项新审查**的操作者可用本地 `rebut set max-concurrent N` 增加必要容量（最多 10），保留原预留。这不是释放原请求或重放授权；金额上限继续生效，自定义限制快照不变，之后重启宿主。

`budget_reserved_microusd`、`budget_accounted_microusd` 是应用记账值，不是确认账单。十个槽位都不确定时，停止直到有证据结算。之后恢复预期容量并重启。删除行会丢失去重能力，不是恢复手段。

## 诊断

`rebut doctor` 检查本地设置和凭据，`doctor --connect` 检查所选后端与工具列表；均不进行付费审查，也不验证供应商账户访问。区分 SSH 下 Keychain 失败和同一设备登录会话中的成功。

新的 unknown 记录可能包含 `unknown_reason`、`provider_elapsed_ms`、供应商 ID 和 `upstream_status`，不保留正文或异常字符串。HTTP 错误之后也可能在读正文时超时，需结合字段判断。耗时不证明执行/计费已完成，也不补回历史缺失字段。

Gemini 审查结果和 `review_status` 可能包含 `provider_diagnostics`。收到响应头、收到首段非空正文和请求结束的耗时以毫秒表示，仅记录观察到的节点。`response` 包含 HTTP 状态码、服务器和媒体类型分类，以及是否存在 Cloudflare Ray 响应头。分类可作为判断响应路径的线索。首段正文也可能来自错误页面。

常规 Gemini 4 Carbon 审查使用 Google 的流式 API。`first_event_elapsed_ms` 记录收到首个 Gemini 事件的耗时。流结束且用量与审查结果通过验证后，Rebut 才会将请求标记为完成。

SIGINT/SIGTERM 尝试记录 unknown 并关闭。SIGKILL、崩溃或断网可能留下 reserved。任何路径都不自动重放。

### Gemini Developer API

- **Gemini 未出现在配置档列表中。** 先检查 `rebut --version` 和所连接的后端。Worker 模式要求 CLI 和 Worker 均为 0.7.0 或更高版本。用 `rebut profile list` 确认 Gemini 配置档已创建且已启用。[Gemini 设置](configuration.md#gemini-developer-api)
- **出现 `400 FAILED_PRECONDITION` 时** 运行 `rebut status REQUEST_ID` 查看 `upstream_status` 和 `upstream_error_code`。请检查 Google 项目的结算状态，以及后端访问 Google 时的运行地区。如果 Worker 受到地区限制，可以调整运行位置，使其靠近受支持地区。Rebut 在请求记录中保留错误代码。结果为 `unknown` 时，请使用原请求 ID 查询状态。[Google 结算状态](https://aistudio.google.com/docs/billing#verify-billing) · [Gemini 支持地区](https://aistudio.google.com/docs/available-regions) · [Worker 部署位置](https://developers.cloudflare.com/workers/configuration/placement/)

### Carbon 后台审查

在 Worker 的 D1 中应用 `0005_carbon_interactions.sql`，并将 `REBUT_CARBON_BACKGROUND` 设为 `true`，即可接收新的后台审查。关闭新请求接收后，仍可恢复和确认已有请求。此模式仅适用于 Worker。

1. 使用 `rebut collect --profile gemini-carbon --gemini-background gemini-carbon ...` 收集材料包。使用预设时，通过 `--gemini-background PROFILE_ID` 指定其中的 Carbon 配置档。冻结材料包中的 `gemini_background: true` 会纳入输入哈希，表示同意 Google 保存该次审查的输入和结果。组内只有指定成员适用此同意。[Google 后台数据保留政策](https://aistudio.google.com/docs/background-execution#data-retention)
2. 通过 `review` 或 `review_many` 提交一次。已接收的后台审查显示为 `reserved`，并带有 `background_state: submitted`。`review_status` 读取 D1 元数据。如果提交情况不明且 Google ID 丢失，请使用原请求 ID 调用 `review_status`，勿再次提交。
3. 将包含原请求 ID 和输入哈希的 Carbon 单次审查冻结材料包传给 `review_resume`。如果通过组提交，请使用该 Carbon 成员原始的、已固定供应商的材料包。可以单独收集并保留 ID 和哈希相同的副本。审查仍在进行或暂时无法查询时，可用同一材料包再次调用 `review_resume`。此调用只查询已有的 Google 交互记录。
4. 取得并保存最终结果后，如需删除 Google 保存的交互记录，请向 `review_ack` 传入 `request_id`。D1 会保留请求元数据。如果 Codex 配置使用 `enabled_tools`，请添加 `review_resume` 和 `review_ack`。 要删除无法验证的 `unknown` 结果在 Google 上的副本，请显式传入 `discard_unverified: true`。

## 升级与密钥轮换

0.3.0 按[安装指南](installation.md#codex-注册与更新)的分步顺序更新。保留自定义目录，注册前备份整个 `config.toml`。参见[安装命令](installation.md#codex-注册与更新)。

使用 0.2.0 专有字段前备份 `config.json`。0.1.0 会拒绝这些字段，Worker 用户降级也可能需要恢复旧设置。使用本地账本后降到 0.1.0 不等于恢复账本，不能为兼容设置而删除账本。

Worker 保持相同 D1，只应用未完成迁移。轮换 bearer 时更新 `AUTH_TOKENS` 摘要和客户端凭据存储，保留 principal ID。轮换供应商密钥时，请更新对应的 Worker Secret（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 或 `GEMINI_API_KEY`）。管理员令牌不放入 MCP 配置。`rebut remove` 仅删除注册。

## 开发验证

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
npm run test:package
```

Worker 测试使用构建产物。自动测试/包 smoke 模拟供应商，不证明付费 API 权限或模型质量。实际 API 测试默认 `luna-test`，运行默认 `astra-medium`；Luna 成功不证明 Astra 可用性或质量。历史详情见 [0.2.0 源码记录](https://github.com/abruption/rebut/tree/v0.2.0/docs/guide/zh-CN)。

源码边界：`service.ts` 负责哈希、配置档和预留/记账；`review.ts` 负责供应商/证据验证；`local.ts` 提供 stdio/SQLite；`worker.ts` 提供 HTTP 认证/D1。本地按目录记账，Worker 共享部署账本。

## npm 发布

手动 `publish.yml` 从 main 运行，验证标签/源码/版本，并在 `npm` Environment 获得所有者批准。构建和 smoke 没有 OIDC 写权限，只有已验证 tarball 的发布任务有。PR 合并或 GitHub Release 事件不自动发布。

先查看原运行中的发布任务。发布失败或结果不明确时，请在重跑前检查该版本是否已在注册表中公开。发布成功后，请核对注册表中的版本和压缩包摘要。如果验证遇到临时错误，只需重跑 `Verify npm registry artifact` 任务。不要重新发布已上线的版本。设置、审批和构建产物的七天保留期见[韩语发布清单](../../releases/release-checklist.ko.md#github-actions-trusted-publisher)。此工作流不部署 Worker 或更新已安装的客户端。

## 升级到 0.3.0

新设置或 Anthropic 配置档可能导致 0.2.x 拒绝设置/配置档列表。升级前备份设置与已关闭的账本。回滚需评估在 0.3.0 中停用 Anthropic 配置档并恢复兼容设置；不能删除请求历史或 unknown 预留。更新器不重新序列化无关 Claude 配置，但运行中的宿主可能覆盖变更，故应停止后注册。

普通 `rebut doctor` 不解析配置档或创建 SQLite，显示 `profileResolution: not_checked`。只有显式 `--connect`、`--provider` 才可能查询/初始化本地配置档存储。
