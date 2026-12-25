# 社区插件 PR 巡检执行细则

通用规则见 [仓库定位与红线](../AGENTS.md#仓库定位与红线)、[GitHub 协作](../AGENTS.md#github-协作)和[巡检共用约定](../AGENTS.md#巡检共用约定)。

## 巡检范围

- **主巡检对象（Open PR）**：首次巡检全量扫描所有 `open` 状态的 PR，之后从上次成功扫描位置增量跟进新增或有新提交/评论/检查变化的 PR，并复查尚未打 `ready-to-list` 且等待修复或 CI 完成的未结项。
  - **新插件上架 PR**：新增 `plugins/<id>.json` 的 PR。
  - **待审更新 PR**：修改已有 `plugins/<id>.json` 的 PR（含 `refresh-releases.yml` 机器人因 `network` 权限、静态扫描告警或权限/归属变更开出的待审更新 PR）。
  - **非插件条目 PR**（文档、脚本、工作流等）：不打 `ready-to-list`，在巡检汇报中简要列出供维护者跟进。
- **顺带清理（Open Issue）**：社区插件已收拢为纯 PR 提交。若出现新的“想提交插件”类 Issue，按作者语言简短引导其按 `README.md` 运行 `bun run init <repositoryUrl>` 提交 PR（不打 `ready-to-list`）；非提交类 Issue（Bug、安全举报、下架申诉、流程咨询）简要回复并在汇报中列出；历史遗留的旧版提交 Issue 仅在关联 PR 变动或有新讨论时简报。

## PR 核查标准

对每条变更 `plugins/*.json` 的 PR，读取 PR diff、文件列表与最新 CI 检查（`Verify submission`）。所有远端代码仅做静态阅读与校验，**禁止执行插件代码**。

1. **PR 变更范围与 CI 检查**：
   - 新上架 PR 原则上应只新增单个 `plugins/<id>.json`（文件名与 JSON 内 `id` 一致），不得擅自修改 `published-ids.json` 或无关文件，不得删除已发布插件文件。
   - 检查 `Verify submission` 工作流状态：若 CI 失败，定位具体报错（校验和、权限归属 `.edgeever/marketplace-claim`、开源协议、缺失源码/文档等）；若 CI 仍在运行，不急于打 `ready-to-list`。
2. **标识、仓库与 Release 核查**（对照 `scripts/registry-lib.mjs` 与 `scripts/verify-plugin.mjs`）：
   - `id` 匹配 `^[a-z0-9]+(?:[._-][a-z0-9]+)+$`，非 `org.edgeever` / `org.edgeever.*`，不含 `publisher`，新上架项不与 `published-ids.json` 或现有 `plugins/*.json` 冲突。
   - 源仓库为公开可匿名访问的 GitHub 仓库（`https://github.com/<owner>/<repo>`），具备 OSI 认可的开源许可证（SPDX），包含 README 或构建说明；插件类还须包含除打包产物 `main.js` 之外的人类可读源码文件。
   - 存在公开 GitHub Release（非 Draft），`releaseTag` 指向不可变 Commit SHA `sourceRevision`，资产大小、`manifest.json` 字段、`admitted` 权限/外联白名单及 SHA-256 校验和与 PR 文件完全一致。
   - 需要本地复核时，可通过 `EDGEEVER_PLUGIN_API` 指向本机只读 `plugin-api`（如 `/Users/tianma/Developer/Projects/edgeever/packages/plugin-api/src/index.ts`，禁止向主工作区写入 `vendor/`），在内存中调用 `scripts/verify-plugin.mjs` 做无写入核验。
   - 确认作者身份关联：PR 提交者须对源仓库有写权限，或在 `sourceRevision` 上提供指向该 PR URL 的 `.edgeever/marketplace-claim`（机器人更新 PR 核对 `sameIdentity` 且未修改 `admitted`）。
3. **功能梳理与源码安全审阅**：
   - 通读 README、`manifest.json` 与核心源码，归纳插件真实作用与使用场景，不机械复述标题；待审更新 PR 重点审阅 `compare` commit diff 及触发人工审阅的原因。
   - 检查 `permissions` 与 `networkHosts` 是否最小化且与声明功能一致。
   - 静态扫描与人工审阅 Release 产物（`main.js` 与 `styles.css`）及源码（不得只看 `src/`）：检查 `eval`、间接 `eval`、`new Function`、远程脚本加载、未走宿主代理的原生网络调用（`XMLHttpRequest`/`WebSocket`/`window.fetch`/`sendBeacon`）、宿主存储/Cookie 访问、危险 DOM 注入、`styles.css` 外部 `url(http...)` / `@import` 外链，以及恶意混淆特征（允许常规 minify，拒绝字符串加密/控制流平坦化等混淆包）；核对 `main.js` 是否与源码功能明显一致。命中静态扫描规则须结合上下文判断，存在无法合理说明的安全风险或“源码与产物不一致”嫌疑时直接判为不通过。

## 处理与回复规则

1. **中文巡检摘要（面向维护者）**：
   - 尚未发过中文摘要的插件上架/更新 PR，单独发一条简洁通俗的中文评论，固定涵盖：
     - **插件作用**：1–3 句概括该插件做什么、面向什么场景、类型（插件/主题）及已核查版本（更新 PR 简述本次版本变更要点）。
     - **权限与外联**：声明的 `permissions`、`networkHosts`（无则注明“无”）及合理性结论。
     - **核查结论**：简明列出 PR 范围与 CI 状态、仓库/开源协议、源码与文档、Release 与 Manifest、安全审阅，并给出明确结论（**可合并上架** / **暂不可合并**及具体阻塞项）。
2. **维护 `ready-to-list` 标签**：
   - **全部无阻塞问题**（PR 变更合规、`Verify submission` CI 通过，且仓库、开源协议、可读源码/文档、公开 Release、Manifest 与安全审阅全部通过）：确保仓库存在 `ready-to-list` 标签并贴到该 PR 上，核对生效。
   - **存在阻塞问题或新提交引入回归**（CI 失败、权限/归属未确认、存在安全隐患、源码与产物不一致等）：不贴 `ready-to-list`；若此前贴过则移除并说明原因。
3. **自动合并（仅限低风险常规升级 PR，且须在调用授权范围内）**：
   - **适用范围**：仅限已上架插件的常规版本升级 PR；**首次上架新插件 PR、扩权/改归属升级 PR、下架/恢复 PR、非插件条目 PR 一律不得自动合并**，仍保留由维护者人工合并。
   - **全部满足方可自动合并**：
     - 仅修改单个 `main` 已存在的 `plugins/<id>.json`（且该 `id` 已在 `published-ids.json` 中），版本号严格递增，未改动 `admitted`（`permissions`/`networkHosts`）、`apiVersion`/`themeApiVersion`、`repositoryUrl` 与 `licenseSpdx`。
     - `Verify submission` CI 全绿且本机复核无错误；源码与 Release 产物安全审阅通过（可排除有明确上下文依据的静态扫描误报，如无外联的 `localStorage` 回退或纯静态模板渲染；若插件含 `network` 权限，须额外核对 `compare` diff 中所有网络请求未超出已批准域名且无数据外泄风险；存在任何真实风险、源码与产物不一致或难以判断的变更时禁止自动合并）。
     - 已发表中文巡检摘要并贴上 `ready-to-list` 标签。
   - **强制硬校验与锁 SHA 合并**：
     - 合并前必须运行确定性硬校验脚本：`GH_TOKEN="$(gh auth token)" bun scripts/check-auto-merge.mjs --pr <number> --head-sha <headSha>`（或环境已提供 `GITHUB_TOKEN`/`GH_TOKEN`）；脚本返回非 `0` 时一律不得合并，并在巡检汇报中记录拦截原因。
     - 硬校验通过后执行：`gh pr merge <number> --repo tianma-if/edgeever-plugins --squash --match-head-commit <headSha>`，核对 PR 状态变为 `MERGED` 并记录合并提交 SHA。
     - 在巡检汇报中单列“已自动合并”列表（PR 编号、插件 ID、版本跨度与变更要点），便于维护者事后审计。
4. **按作者语言补充反馈（按需）**：
   - 存在阻塞项时，按作者语言另发一条简洁、可执行的反馈评论，逐条说明缺失/问题及修复方式。
   - 若 PR 作者本身使用中文，可将摘要与给作者的反馈合并在一条中文评论内，不重复刷屏。
   - 对机器人开出的待审更新 PR，只需发面向维护者的中文审阅摘要并维护标签，无需给机器人写修改指引。
5. **回执与幂等**：
   - 每条评论、标签变更与自动合并后核对 GitHub 返回结果（评论 ID / 标签列表 / 合并状态与提交 SHA），拿到回执才记为已完成；失败不阻断其他 PR，遇超时先查 GitHub 历史确认是否已落地。
   - 若 PR 的 `headRefOid`（最新提交 SHA）、评论、CI 结论均未变化，不重复发表评论或重复折腾标签。

## 状态记录

状态文件 `prs.json`（及顺带记录非 PR Issue 的 `issues.json`）保存于巡检状态目录，记录：
- `lastSuccessfulScanAt`：上次成功完成扫描的 ISO 时间。
- `prs["<number>"]`：PR `updatedAt`、`headSha`、`kind`（`new` / `update` / `other`）、`pluginId`、`repositoryUrl`、`releaseTag`、`sourceRevision`、CI 状态、中文摘要评论 ID（`zhSummaryCommentId`）、作者反馈评论 ID（`authorFeedbackCommentId`）、已核实的 `ready-to-list` 标签状态（`readyToList`）、核查结论、阻塞项列表，以及自动合并记录（`autoMerged`、`mergedAt`、`mergeCommitOid`）。
