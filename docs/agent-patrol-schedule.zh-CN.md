# EdgeEver 社区插件巡检触发入口与排程

巡检规则全部维护在仓库文档中，不绑定具体 Agent 客户端或调度工具（任意支持定时的 Agent、自动化或 cron + CLI 均可触发并无缝交接）。

- **共享状态与隔离**：状态与独占锁共用 `${XDG_CACHE_HOME:-~/.cache}/agent-patrol/tianma-if-edgeever-plugins/`（不可写时回退 `${TMPDIR:-/tmp}/agent-patrol/tianma-if-edgeever-plugins/`），不修改本仓库主工作区，见 [AGENTS.md](../AGENTS.md#巡检共用约定)。
- **薄入口原则**：调度器中只填写下方标准入口提示词（声明读取的规则文档与本轮授权边界），不在调度器里重复维护核查细则，避免与仓库文档脱节。

## 标准入口提示词

### 社区插件 PR 巡检

```text
在 /Users/tianma/Developer/Projects/edgeever-plugins 对 GitHub 仓库 tianma-if/edgeever-plugins 执行社区插件 PR 定时巡检。
先读取仓库根目录 AGENTS.md 和 docs/agent-pr-patrol.zh-CN.md，并严格按其中规则执行（含独占锁与状态交接；文件缺失或无法读取时报告，不凭记忆写入）。
本轮常规写入授权：允许发表 PR/Issue 评论（PR 中文插件作用归纳与核查摘要、按作者语言补充问题反馈、对误走 Issue 的提交简要引导改提 PR）、维护 PR 的 ready-to-list 标签；对完全满足 docs/agent-pr-patrol.zh-CN.md 条件的已上架插件常规升级 PR，在通过 `bun scripts/check-auto-merge.mjs --pr <number> --head-sha <headSha>` 硬校验后，允许使用 `gh pr merge --squash --match-head-commit <headSha>` 自动合并。
禁止操作：不得修改本仓库主工作区文件、不得提交或推送代码、不得执行待审插件代码、不得关闭 Issue、不得自动合并新上架 PR、扩权升级 PR 或未通过硬校验的 PR。
在本聊天中文简短汇报；GitHub 沟通语言按文档执行。
```

## 参考排程（北京时间 Asia/Shanghai）

| 巡检 | 建议频率 | 规则文档 |
| --- | --- | --- |
| 社区插件 PR 巡检 | 每 2 小时（00:00、02:00、…、22:00） | [PR 巡检细则](agent-pr-patrol.zh-CN.md) |

实际触发时间与承载工具由维护者在外部调度器中自行配置。
