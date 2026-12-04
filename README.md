# nocdy-super-agent

一个从 GitHub Issue 驱动开发的多 Agent 项目。启用多角色流程后，一张需求工单贯穿 Spec 设计、用户澄清、开发、PR 独立验收和维护者人工合并。GitHub 接入、工单引擎和执行器在 [upstream](upstream/) 中，文档审阅使用 code-visual 工作台。

## 首版流程

![从 Issue 到维护者合并 PR](docs/design/super-agent-workflow.png)

[查看流程图 HTML 原稿](docs/design/super-agent-workflow.html)

授权用户的开发需求直接建单。外部提出者的需求由维护者在原 Issue 确认受理后建单。提出者可在原 Issue 回答发给自己的澄清，也可在 code-visual 的问题工单中修改、审核并交回分给自己的文档。查看完整决策时间线和内部证据，需要维护者针对该提出者和这张需求工单单独授权。

验收 Agent 按当前 Spec 和 PR 最新提交检查案例测试、代码审查和安全审查，在公开 PR 逐项给出结论和脱敏理由。实现偏差交开发 Agent 修复，Spec 遗漏或冲突先交 Spec Agent 澄清，两条路径都更新原 PR 后复验。工具故障导致证据不齐时，验收 Agent 在原 Issue 标记挂起，主 Agent 指派修复。修复交回后，由验收 Agent 复验并更新原 Issue 和 PR。验收通过后由仓库维护者手动合并。

## 启用与使用

1. 按[部署说明](deploy/README.md)配置 GitHub 仓库、机器人和维护者。在 Super Agent 服务环境中设置 `SUPERAGENT_REVIEWED_PR=1`，重启后对新需求生效。Spec Agent 默认使用内置设计技能。需要使用执行器已安装的其他技能时，通过 `SUPERAGENT_ROLE_SKILLS` 按角色配置。
2. 在配套的 code-visual 项目中执行 `npm run build`。设置 `CODE_VISUAL_REVIEW_SERVICE_TOKEN` 和 `CODE_VISUAL_REVIEW_USERS` 后运行 `npm run dev:reviews`。前者用于服务间通信，后者是小写 GitHub 用户名到个人审核凭据的 JSON 映射。为每人设置独立凭据，并通过私有渠道交付。Super Agent 端配置相同的服务凭据和它能访问的 `CODE_VISUAL_REVIEW_URL`。工作台默认监听本机 `127.0.0.1:4318`。
3. 在目标仓库创建 Issue 并描述开发需求。维护者可以在外部贡献者的原 Issue 回复 `/accept` 受理。提出者可直接在原 Issue 回答简单问题，或在工作台 `/questions` 用个人审核凭据打开分给自己的文档。暂存后可继续修改，只有“审核并交回”才把本轮版本交还给 Spec Agent。

验收通过后，维护者在 GitHub 核对最新提交的验收结论并手动合并。如需在仓库层面强制人工合并，请在目标分支的 GitHub 保护规则中限制可合并者，并将机器人排除在允许和绕过名单之外。

完整时间线和证据有单独的参与者入口。Super Agent 用 `SUPERAGENT_WORKFLOW_VIEW_TOKENS` 配置小写 GitHub 用户名和个人查看凭据。维护者以自己的 Bearer 凭据向 `/reviewed-tickets/<工单 ID>/grants/<GitHub 用户名>` 发送 `PUT` 授权，发送 `DELETE` 撤销。提出者随后打开 `/reviewed-tickets/<工单 ID>/timeline` 输入自己的查看凭据，可展开决策和对应证据。对外提供这个页面时，仅转发 `/reviewed-tickets/` 路径并使用 HTTPS。

关联 Issue 的受派人或维护者可在该 Issue 回复 `/suspend 原因`、`/clarify 问题` 或 `/resolve 结果`。若维护者提前合并，系统继续跟进补验。维护者也可在原需求 Issue 明确回复 `/accept-risk 完整提交SHA 原因`，将该次跟进记为“维护者接受风险”。

## 变更文档

| 文档 | 阅读重点 |
| --- | --- |
| [提案](openspec/changes/orchestrate-issue-to-reviewed-pr/proposal.md) | 改造动机、范围和受影响系统 |
| [技术设计](openspec/changes/orchestrate-issue-to-reviewed-pr/design.md) | 角色交接、状态、版本和系统边界 |
| [行为规格](openspec/changes/orchestrate-issue-to-reviewed-pr/specs/) | 工单编排、Spec 协作和 PR 验收场景 |
| [任务清单](openspec/changes/orchestrate-issue-to-reviewed-pr/tasks.md) | 开发顺序与验收路径 |

在项目根目录检查规划状态和规格格式：

```sh
openspec status --change orchestrate-issue-to-reviewed-pr
openspec validate orchestrate-issue-to-reviewed-pr --strict
```

## 项目基线

- [上游 TypeScript 原型](upstream/)提供事件接入、工单、执行器、面板及 PR 跟踪。源码已随仓库收录，检出来源和版本见 [SOURCE.json](SOURCE.json)，上游代码与文档保留其 [MIT 许可证](upstream/LICENSE)。
- [试运行部署](deploy/README.md)提供 Docker 和本地模型配置。仓库使用示例配置，本机试运行账号由部署者填写。
- [Python 离线示例](agent.py)演示工单及只读模拟工具。可在项目根目录运行 `python3 -m unittest discover -s tests -v` 检查示例。
