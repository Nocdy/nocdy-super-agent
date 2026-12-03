# Proposal

## Why

一次需求从 GitHub Issue 走到 PR 合并，需要有人负责澄清、有人实现，也需要独立验收。现有原型已经能接收事件、建立工单、执行任务和跟踪 PR；本次改造要让这些交接围绕同一份 Spec、同一张需求工单和同一个 PR 发生。

## What Changes

- 主 Agent 为受理的 Issue 建单，并按阶段指派具备相应技能的 Spec、开发和独立验收 Agent。
- 一句话能答清的问题留在原 Issue。需要用户改文档或审稿时，在 code-visual 创建问题工单，交回已审版本后恢复原需求工单。
- Spec 采用按需确认。相对上次用户审核版本的需求范围、业务规则或验收标准变更在原问题工单复核差异；只改措辞、排版可直接定稿。
- 以定稿 Spec 实施，验收 Agent 在 PR 发表结论，附案例测试、代码审查和安全审查证据。主 Agent 根据失败原因分派返工，用原 PR 复验。
- 主 Agent 可以另开 GitHub Issue 并 @用户。影响本次验收的问题即使挂起也阻塞合并，独立改进单独跟进。最终由仓库维护者手动合并。

## Capabilities

### New Capabilities

- `issue-orchestration` — 受理 Issue、建立需求工单、按角色派工和恢复执行。
- `spec-collaboration` — 按需定稿、双渠道澄清、文档交回和版本差异复核。
- `pr-acceptance` — 按 Spec 实现与独立验收、返工分流、关联 Issue 和人工合并。

### Modified Capabilities

无。

## Impact

改造对象是 `upstream/` 内的 TypeScript 工单引擎、执行器与 GitHub 适配层。code-visual 提供文档编辑与评审体验，两侧需要约定问题工单和文档版本的交接协议。根目录的 Python 教学示例继续独立使用。已确认的产品流程见[流程图](../../../docs/design/super-agent-workflow.png)。
