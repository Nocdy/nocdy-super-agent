# Spec Delta

## Purpose

让用户在需求确实需要其判断时参与设计，并让 Spec Agent 沿用用户实际答复的问题和审过的文档版本。原 Issue 承接简答，code-visual 承接文档修改与审核，两种交接都能回到原需求工单。

## ADDED Requirements

### Requirement: 按需确认并定稿

Spec Agent SHALL 在需求范围、验收标准明确且无待决业务取舍和待复核差异时自行定稿。存在需要用户决定的问题时，工单 SHALL 等待有效答复再完成相应的设计决定。

#### Scenario: 明确需求直接定稿

- **WHEN** 已能从 Issue 和现有上下文确定范围及可验证的验收标准，且无待决取舍或待复核差异
- **THEN** Spec Agent 直接交付定稿给开发 Agent，用户无需逐单签字。

#### Scenario: 需要用户选择业务行为

- **WHEN** 两个可行行为会产生不同业务结果，现有需求无法确定应采用哪一个
- **THEN** Spec Agent 说明待决问题并进入等待；收到用户决定后在原需求工单更新 Spec。

### Requirement: 原 Issue 简答

系统 SHALL 允许 Spec Agent 对简单问题在原 GitHub Issue 下 @提出者，在面板显示待办；用户在原 Issue 的有效答复 SHALL 唤醒处理该需求工单的 Spec Agent。

#### Scenario: 用户在评论里答复

- **WHEN** 简单取舍可以在原 Issue 一句话答清，提出者回复了当前问题
- **THEN** 系统把该答复关联至原需求工单，完成对应待办，由 Spec Agent 继续设计。

### Requirement: 在 code-visual 修改、审核并交回文档

系统 SHALL 将需要用户编辑或审核的 Spec 及其版本关联到 code-visual 问题工单，允许用户在平台修改、审核并交回文档。Spec Agent SHALL 在原需求工单接收具体交回版本。

#### Scenario: 区分暂存与交回

- **WHEN** 用户通过问题工单打开 Spec、编辑并暂存，但尚未交回
- **THEN** 原需求工单保持等待；用户审核并交回后，Spec Agent 取得该次交回的文档版本并恢复设计。

#### Scenario: 旧版本交回

- **WHEN** 新版本已送审，系统收到属于上一轮的交回通知或重复通知
- **THEN** 系统保留当前待审版本和当前复核状态；旧通知不能代替对当前版本的交回。

### Requirement: 仅对实质差异复核

Spec Agent SHALL 以上次用户审核的版本为基准。需求范围、业务规则或验收标准任一改变时，系统 SHALL 在原 code-visual 问题工单提交差异并等待用户复核；只改措辞或排版时允许直接定稿。

#### Scenario: 原问题工单内复核

- **WHEN** 用户已审过 Spec，后续修改将验收标准中的超时行为从立即失败改为重试
- **THEN** 原问题工单重新进入待复核，向用户展示相对上次审核版本的差异；用户交回后，Spec Agent 根据该版本继续定稿。

#### Scenario: 纯编辑性变更

- **WHEN** Spec Agent 调整措辞或文档排版，需求范围、业务规则及验收标准均未改变，亦无其他待决事项
- **THEN** Spec Agent 可直接定稿，并把定稿交给开发 Agent。
