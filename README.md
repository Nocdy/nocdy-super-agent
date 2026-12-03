# nocdy-super-agent

一个从 GitHub Issue 驱动开发的多 Agent 项目。首版目标是用一张需求工单串起 Spec 设计、用户澄清、开发、PR 验收和维护者人工合并。当前仓库提供上游原型、部署模板和已确认流程的 OpenSpec 变更文档，功能开发进度见[任务清单](openspec/changes/orchestrate-issue-to-reviewed-pr/tasks.md)。

## 首版流程

![从 Issue 到维护者合并 PR](docs/design/super-agent-workflow.png)

用户在原 Issue 回复简单问题，或到 code-visual 的问题工单修改和审核文档。独立验收 Agent 在原 PR 写明结论，附案例测试、代码审查和安全审查证据。主 Agent 按失败原因将工作交回开发 Agent 或 Spec Agent。最终由仓库维护者合并。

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
