# Spec Delta

## Purpose

让使用者能够从被受理的 GitHub Issue 追踪同一需求在设计、开发和验收阶段的责任人及交付物。工单在等待用户、重新派工或服务恢复期间保留原有上下文，避免重复受理同一个需求。

## ADDED Requirements

### Requirement: Issue 受理与工单关联

主 Agent SHALL 为被受理的需求 Issue 建立关联原仓库和 Issue 的需求工单，并把设计工作指派给具备 Spec 设计和澄清能力的 Agent。

#### Scenario: 首次受理需求

- **WHEN** 项目受理一个尚无需求工单的 GitHub Issue
- **THEN** 主 Agent 建立一张可追溯至该 Issue 的需求工单，并向 Spec Agent 交付 Issue 内容以编写需求范围和验收标准。

#### Scenario: 重复投递同一需求

- **WHEN** 同一仓库、同一个原始 Issue 的创建事件在建单后再次到达
- **THEN** 系统定位已有工单，保留当前处理阶段，无论该工单仍在设计还是已进入开发，均只保留一次首次派工。

### Requirement: 按阶段和能力派工

主 Agent SHALL 先由 Spec Agent 完成设计，再由开发 Agent 根据定稿实施，并由独立于本次开发的验收 Agent 验收。角色可以配置适合阶段的技能或插件。

#### Scenario: 按定稿交接

- **WHEN** Spec Agent 交回可用于开发的定稿
- **THEN** 主 Agent 将工单及定稿版本交给开发 Agent，开发 Agent 可使用 omo 或其他配置的开发工具。

#### Scenario: 独立验收

- **WHEN** 开发 Agent 为该工单交回 PR
- **THEN** 主 Agent 将同一工单、定稿 Spec 与 PR 交给独立的验收 Agent，保留各阶段交付物与来源 Issue 的关联。

### Requirement: 恢复原工单

系统 SHALL 在等待用户或重启后保留当前角色、已关联的交付物和待处理事项，使再次投递的同一答复或交接只产生一次阶段推进。

#### Scenario: 等待期间恢复

- **WHEN** 服务在需求工单等待用户答复期间重启，随后收到该待办的有效答复
- **THEN** Spec Agent 从原需求工单及其待办恢复工作；重投同一答复仍对应本次交接。
