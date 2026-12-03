# Spec Delta

## Purpose

让仓库维护者可以依据当前定稿 Spec 和最新提交的证据判断是否合并。每次验收都保留与原 PR 的关联，主 Agent 能针对实现或规格的问题派工，也能单独跟进不影响本次验收的改进。

## ADDED Requirements

### Requirement: 按版本在 PR 发表验收结论

独立验收 Agent SHALL 对照当前定稿 Spec 验收原 PR 的最新提交，在 PR 中写明所验收的 Spec 版本、提交、通过或未通过的结论，并附上案例测试、代码审查和安全审查三类证据。三类证据齐备且满足当前验收标准后才可判为通过。

#### Scenario: 三类证据可核查

- **WHEN** 验收 Agent 完成对当前提交的验收
- **THEN** PR 中的结论指向本次提交及 Spec 版本，列出案例及其运行结果、代码审查发现和安全审查发现，并给出对应证据或可访问的证据链接。

#### Scenario: 验收对象已更新

- **WHEN** PR 新增提交或当前定稿 Spec 更新，已有通过结论对应之前的提交或 Spec
- **THEN** 原结论可作为历史记录；原 PR 需按当前定稿对最新提交重新验收才能进入待合并状态。

### Requirement: 按失败原因返工并复验同一 PR

验收 Agent SHALL 将未通过的原因和证据告知主 Agent。主 Agent SHALL 将实现偏差派给开发 Agent，将 Spec 的遗漏或冲突先派回 Spec Agent。两种路径都由开发 Agent 更新同一 PR，再由独立验收 Agent 复验。

#### Scenario: 实现偏离已有标准

- **WHEN** 当前 Spec 已规定预期结果，而相应案例在 PR 最新提交运行失败
- **THEN** 主 Agent 将预期行为、失败案例和证据派给开发 Agent 修复，原 PR 更新后再次验收；若仍未通过，继续按失败原因派工。

#### Scenario: 验收时发现规格矛盾

- **WHEN** 同一输入在定稿 Spec 的两条规则下得到互相冲突的预期结果
- **THEN** 主 Agent 把冲突与证据交回 Spec Agent，按简单问题或文档审阅路径澄清，涉及已审业务规则等实质变更时复核差异，定稿后交开发 Agent 更新原 PR 并重新验收。

### Requirement: 按当前验收标准判断关联 Issue

主 Agent SHALL 能另开 GitHub Issue，关联原需求工单和 PR 并 @用户，由 Bot 接手，或由用户决定挂起、再次澄清。关联 Issue 对原 PR 的阻塞作用 SHALL 根据当前 Spec 的验收标准判断。

#### Scenario: 挂起本轮阻塞事项

- **WHEN** 关联 Issue 涉及本轮必须满足的验收条件，且用户决定挂起
- **THEN** 原 PR 继续等待；待问题解决，验收 Agent 重新验收原 PR，并在通过后将其交给维护者。

#### Scenario: 单独跟进独立改进

- **WHEN** 主 Agent 为一项超出当前验收范围的改进另开 Issue，Bot 接手或用户选择挂起、澄清
- **THEN** 该 Issue 单独跟进，原 PR 满足当前 Spec 并验收通过后可交维护者合并。

### Requirement: 仓库维护者手动合并

验收通过后，系统 SHALL 将 PR 标记为待维护者合并，由仓库维护者手动执行；首版各 Agent 均不得执行合并或启用自动合并。

#### Scenario: 已通过但维护者尚未操作

- **WHEN** 最新提交已验收通过，当前验收的阻塞问题均已解决，维护者尚未执行合并
- **THEN** PR 保持打开，维护者可查看结论及三类证据并手动合并；实际合并结果与验收通过状态分开记录。
