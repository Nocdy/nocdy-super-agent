# 007 架构

这是实现部分的开发者指南。它将 [001 领域模型](001-domain.zh-CN.md) 至 [006 部署](006-deployment.zh-CN.md) 中的概念映射到类、接口和文件。先阅读 Runtime 和 Engine，再使用模块表和测试表作为代码索引。

## 核心类和粘合层

核心类通过精简的接口封装领域概念和外部边界。粘合层将工具参数、HTTP 请求、来源负载和 DeepSeek Harness 事件转换为对这些类的调用，再将结果转换为卡片、视图和消息。

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime`（`src/app/runtime.ts`）构建应用程序，提供依赖项，并负责启动和关闭。`Engine` 构建其内部组件。执行器和评估器会回调到 Engine，因此 Runtime 提供获取器而非要求以循环依赖的方式进行构造。

### Runtime（运行时）

`Runtime` 是组合根，不包含任何领域规则。其构造函数会锁定状态目录，打开 Store 并构建各个组件。如果构造失败，将关闭 Store 并释放锁。

启动时注册管理路由并运行 Setup。Setup 完成后，安装 Session 和 Executor 钩子，确保主 Session 存在，启动策略同步，恢复中断的派工，并启动 Passes 和 Effects。`ready` 标记启动完成。

关闭时取消轮次，等待 Passes、Effects 和智能体完成，恢复进程环境，关闭 Store 并释放锁。来源插件通过精简的 `SourceHost` 接口，将 Runtime 注入为 `orchestrator` 服务。

| 组件 | 模块 | 功能 |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | 按照 worker shell 实际运行 CLI 的方式探测 CLI，以确定仓库和账号；写入并应用 worker 的环境和命令适配脚本，保留设置过程中发现的问题。Settings 通过它检查变更后的账号，也通过它重启，重启时会重新运行设置流程 |
| Passes | `src/app/passes.ts` | 每两秒以及命令要求时运行一轮，同一时间只运行一轮：先处理到期的 Effects，再调用 `Engine.evaluateDue`；来源的触发也通过它到达 Engine |
| Outbox | `src/app/outbox.ts` | Engine 的 `Outbox` 端口，也是回执的唯一写入者：`send` 在一个事务中保存消息回执并将其 `reply` effect 入队，由 effect 的处理器通过 `SourceRegistry.send` 发送消息；来源关闭时消息等待，对话已不存在或已不再被监听时消息被丢弃 |
| Notices | `src/app/notices.ts` | 将领域事件和 worker 活动转换为主 Session 消息。`eventNotice` 处理领域通知；`reportRelay` 立即转发问题，将普通进度保留在对应工单上，并转发其他报告；`followupRelay` 指明哪些工单持有人的跟进消息。在一轮执行期间到达的转发消息，会通过 DeepSeek Harness 收件箱在下一步一起交付 |

### Engine（领域引擎）

`Engine`（`src/core/engine.ts`）是触发、线程、决定、工单和派工的唯一写入者。它接收 `src/core/ports.ts` 中定义的以下端口：`Repositories`、当前策略的 getter、`SourceScope`、`Assessor`、`Executor` 和 `Outbox`。可选依赖为 `prepareTicket`、`now` 和 `emit`。

所有引擎方法都是同步的。每个命令在其事务中更改其聚合。`evaluateDue` 为每个被更改的评估或工单使用独立事务。端口在事务内排队外部工作；适配器在提交后执行。无效请求会抛出 `UserError`。

引擎暴露一个入口点，并委派给五个内部部分。它拥有每个命令的事务。跨越多个部分的命令（如 `attach`、`evaluateDue` 和 `policyChanged`）按顺序调用各部分。

每个部分扩展 `EnginePart`（`src/core/part.ts`），提供选项和共享读取。各部分之间的依赖关系单向流动：

| 部分 | 责任 | 依赖 |
| --- | --- | --- |
| `Intake` | 处理来源的触发：仅存储一次并记录其去向，将其记录在线程及线程间关联中，扇出到已订阅的工单；除非它是已到达某个工单的人的消息，否则在其主线程上排队等待评估 | Tickets |
| `Evals` | 管理线程的评估：分批；准入的强度、操作者和依据，以及提供这些信息的触发（`primary`）；从候选交付时开始计算的截止时间及暂停造成的顺延；过期评估重新排队；候选、重放与退回；策略变更后重新排队；以及每次评估的最终决定：accept、stop、ignore 或 unavailable | Tickets |
| `Tickets` | 管理工单生命周期：接受请求后创建工单及其授权、订阅和首次派工；工单关注的线程及其关闭状态（`followsDone`）；附加线程和仅为上下文关注的线程；输入和备注；恢复及恢复时被拒绝的消息；重试、重启、停止和结束；取消订阅；向受影响工单通知策略变更 | Replies |
| `Assignments` | 处理执行器及其 worker 上报的事实：派工已启动、输入已送达或送达失败、派工被重启中断，以及 worker 的报告和其中需要人回答的问题 | Tickets, Replies |
| `Replies` | 通过 `Outbox` 向渠道写入确认、答复、结果和待人工决定的消息，各项写入均遵循允许该操作的规则 | 无 |

命令使用命令式名称，如 `stopTicket`；适配器报告的事实使用过去时态名称，如 `assignmentStarted`。查询 `candidate` 使用名词形式。

调用者仅接收其角色对应的引擎的 `Pick`：`EngineForSources`、`EngineForMainSession`、`EngineForPeople`、`EngineForSettings` 或 `EngineForExecutor`。

| 角色 | 方法 | 效果 |
| --- | --- | --- |
| 来源 | `receive(trigger)` | 只存储一次触发，返回 `stored`、`duplicate`，或在没有来源接收它时返回 `filtered`；将其扇出到订阅了其所属线程的工单，人的消息会立即使已结束工单恢复，除非处理已暂停；还会在主线程上将触发排队等待评估，但已到达工单的人的消息除外，该消息仍交由相应工单处理 |
| 来源 | `bindThread(ticketId, thread, own)` | 使一个开放的工单跟随一个来源的线程，例如拉取请求的线程，`own` 表示工单是其打开的；再次绑定一个已关闭的线程将使其重新开放。线程的关闭（而非 `ready` 报告）结束该工单 |
| 来源 | `threadClosed(thread, outcome, at)` | 线程已关闭：每个关注它的开放工单记录该关闭，并在其关注的线程满足完成条件（`followsDone`）后结束：工单自行打开的线程均已关闭；若它未自行打开任何线程，则其关注的全部线程均已关闭。工单以这些关闭中最近一次的结果结束为 `merged` 或 `closed`，但以下情况除外：关闭后恢复的工作尚未报告 `ready`；或在最近一次非 `progress` 报告或上一轮结束之后，执行器通过确认或回复，接手了由其判断处理的人的跟进消息；此时 `dropped` 报告会使工单按线程关闭的结果结束 |
| 主 Session | `candidate(triggerId)` | 返回持有该触发的评估，采用研判器所见的视图 |
| 主 Session | `candidateDelivered(evalId)` | 评估的候选已到达主 Session：其截止时间从现在开始计算 |
| 主 Session | `decide(triggerId, outcome)` | 记录评估决定，或针对明确请求的直接决定。接受操作以原子方式创建工单、授权、派工、订阅和确认消息。直接根据卡片忽略推断候选时，在所提供的原因之前记录 `ignoredFromCard`。只要 `followupOwners` 仍持有人的跟进消息，就只允许停止操作 |
| 主 Session | `attach(ticketId, triggerId, note?)` | 将触发路由到其明确指向的工单，由该工单的执行器作为跟进消息判断处理，并结束持有该触发的评估，其中其余触发等待新一轮评估；已结束工单会立即依据其授权恢复，除非处理已暂停。仍由执行器判断处理的跟进消息会被拒绝，路由回曾退回该消息的工单也会被拒绝 |
| 主 Session | `requestStatus(ticketId)` | 向处于等待状态的执行器 Session 请求状态，并返回是否已发出请求 |
| 主 Session | `note(ticketId, text)` | 向工单的执行器提供其他工作中的事实作为文本输入，不赋予任何权限 |
| 主 Session, 执行器 | `reply(request)` | 将消息排队至其目的命名的渠道：`acknowledgement`、`answer`、`result` 或 `attention` |
| 人员 | `stopTicket(ticketId, reason?)` | 人发出的停止命令，撤回授权 |
| 人员 | `retryTicket(ticketId)` | 对因 `failed` 或 `blocked` 报告而等待人处理，或输入交付失败（`canRetry`）的工单，结束其停滞的派工并启动新的派工 |
| 人员 | `reevaluate(triggerId)` | 将存储的触发加入待评估队列 |
| 人员 | `unsubscribe(thread)` | 取消线程上的全部订阅，原先关注它的工单不再关注它；各工单仍继续判断处理此前在该线程收到的跟进消息 |
| 人员 | `dismiss(decisionId)` | 忽略某个 `unavailable` 决定显示的问题，并在该决定中记录此操作 |
| 执行器 | `assignmentStarted(ticketId, assignmentId)` | 派工已启动；其等待的输入开始被分发 |
| 执行器 | `inputsDelivered(ticketId, assignmentId, inputIds)` | 输入已送达派工的执行器 Session，每个输入在其中等待下一步处理 |
| 执行器 | `inputsRead(ticketId, inputIds)` | 执行器 Session 将承载这些输入的消息纳入历史记录（`user/message` Session 事件），使模型能够读到它们；某个步骤虽已领取输入，但在纳入历史记录前被取消或失败，则不算已读。此后只要出现报告或轮次结束，各输入就计为已读，重启后也适用，工单结束也不会释放这些消息；对于开始记录读取状态之前交付的输入，只要交付后有报告或轮次结束，就计为已读 |
| 执行器 | `turnEnded(ticketId, assignmentId)` | 执行器 Session 的一轮已结束：当它没有仍在后台运行的工作，或正在移交给人时即成立，即使此前已经提交过报告。此前被步骤取走的输入视为已读（`inputsRead`） |
| 执行器 | `deliveryFailed(ticketId, assignmentId, error)` | 输入交付失败；工单将持续显示此错误，直到交付成功、新派工启动或工单结束为止 |
| 执行器 | `report(ticketId, report)` | 记录报告及其中需要人回答的问题；`dropped` 结束工单；`ready` 完成不关注任何线程的工单，对于所关注线程已满足完成条件的工单，则按这些线程的结束结果结束它 |
| 执行器 | `markUnrelated(ticketId, thread, reason)` | 仅取消该工单对被判定为无关的附加线程的订阅，并附带理由退回该工单负责判断处理的、该线程中的跟进消息 |
| 执行器 | `followForContext(ticketId, thread)` | 让开放工单订阅相关线程以获取上下文：消息会到达工单，但不会赋予跟进强度，也不会使工单恢复 |
| 执行器 | `handback(ticketId, triggerId, reason)` | 记录工单退回一个曾到达它的触发，候选中携带退回理由；若该工单原本负责判断处理此触发，则在不再有其他工单负责它时，将其排队交给新的评估。返回是否已将其入队。一个工单对每个触发只退回一次，并保留订阅 |
| 执行器 | `assignmentInterrupted(ticketId, assignmentId)` | 宿主停止时派工仍在运行：若派工在工作中途被打断，或在最新报告后收到了输入，则像重试一样重新启动，附带恢复说明和已交付但尚未被其执行器 Session 取走的输入；若派工此后已经报告过，则保留其 Session。DshExecutor 启动时（`resume`）按工单从旧到新的顺序上报各派工，并将等待中的启动任务重新入队 |
| Passes | `evaluateDue()` | 除非处理已暂停，否则：对有触发排队等待的线程启动评估，每线程一个评估，将期间入队的触发合为一批；评估超时后将触发重新入队，连续重试两次，第三次超时记录为 `unavailable`；恢复在暂停期间收到人的消息的已结束工单，前提是其授权仍有效。候选尚未到达主 Session 的评估不会过期。处理暂停时，评估都不会过期；恢复后，各截止时间按暂停时长顺延 |
| Settings | `policyChanged(from, to, effects)` | 告知每个受影响的活跃工单，变更如何影响它（`src/policy.ts` 中的 `policyEffects`：接单所依据的规则已变更或不再适用，请求者可能已无权发起工作，或不再接受主动工作），并在新版本下重新启动正在进行的评估 |

Engine 将分批、授权、扇出、恢复和待人工决定的生命周期规则封装在内部。若干共享谓词保证这些规则一致：

- `waitsForPerson`（`src/core/model.ts`）：最新派工报告为 `blocked` 或 `failed`，且此后未收到人的消息。该条件成立期间，自动输入和失败的启动任务继续暂停处理。
- `followupOwners`：仍负责处理在自身线程上收到的人的跟进消息的工单。工单可以仍在运行，也可以已经结束、未被人要求停止且正在等待恢复。退回消息即结束该处理权。
- `settled`：一个决定已解决该请求；停止、不可用、转交和拒绝停止的决定均不计入。
- `ticketStage`（`src/core/stage.ts`）：实现 [003 执行](003-execution.zh-CN.md) 中的阶段表。

工单结束时，未读的跟进消息返回评估，除非仍有其他工单持有处理权，或已有其他去向记录解决了它们。已确认、已回复和已退回的消息除外。对于没有确认去向记录的旧记录，由 Outbox 回执提供这一事实。最终报告还涵盖派工开始时正在等待的消息，包括使该工单恢复的消息。使工单停止的消息不会自动重新评估。

变更发生后，引擎会从 `src/core/ports.ts` 中的 `DomainEvents` 发出事件：

`trigger.received`、`eval.started`、`decision.recorded`、`ticket.created`、`ticket.resumed`、`ticket.ended`、`assignment.started`、`assignment.ended`、`thread.subscribed`、`thread.unsubscribed`、`trigger.requeued` 或 `policy.changed`。

Runtime 将 `ticket.ended`、`trigger.requeued` 和 `thread.unsubscribed` 转换为通知。人的 `trigger.received` 事件若已投递到工单，则转为跟进通知。`pullEndNotices` 在工单以已合并或已关闭的结果结束时，使用稳定的 id 发送一条聊天通知。其他事件当前没有消费者。

### 领域模型

`src/core/model.ts` 包含领域类型，`src/core/stage.ts` 包含工单阶段。决定将原因记录为 `reason`，即一个 `Reason` 列表（`src/core/reasons.ts`）：每项包含 `code` 及其 `values`，若针对批次中的某个触发，还包含该触发的 `triggerId`。

核心的原因代码（如 `timeout`、`policyChanged`、`routed` 和 `startedTicket`）定义在 `REASONS` 中，智能体通过 `reasonText` 读取其英文描述；准入层或来源范围提供自己的代码，如 `not_a_member`；`said` 则承载研判器或人写下的文字。面板通过 `reason.<code>` 为各代码提供文案；被来源过滤的触发也以相同方式记录来源提供的代码。

工单对每项事实只记录一次。没有 `ended` 字段时，工单仍处于进行中；结束时，该字段会记录时间、操作者、原因和结果。工单最新的状态说明来自最近一次派工报告（`latestReport`）。执行器 Session 以工单命名，其 ID 由 `src/executor/dsh.ts` 中的 `workerSessionId` 生成。

其字段均有类型：`origin` 记录为评估批次提供强度的已准入触发及该批次本身（`triggerId`、`triggerIds`）；`execution` 记录执行器的选择（`name`、`directory` 和 `assignment`）；`delivery` 记录最后一次输入交付失败（`error`、`at`），直到交付成功、新派工启动或工单结束；`follows` 记录来源要求工单关注的线程，每项为 `{thread, own, closed?}`：工单自行打开线程时标记 `own`，关闭时在 `closed` 中记录 `at` 和 `outcome`。只有 Tickets 写入 `follows`；GitHub 来源通过 `pullsOf` 和 `pullOf`（`src/sources/github-pull.ts`）读取其拉取请求。

承载触发的输入会记录该触发是否由人发出，供 `waitsForPerson` 读取。线程还会在 `context` 中列出仅为获取上下文而订阅它的工单，在 `expired` 中记录其排队触发的评估连续过期次数；评估记录其 `primary` 触发及候选被 `delivered` 的时间。

触发的去向记录包含：通过扇出或附加到达的工单、人执行的重新入队操作、每个退回该触发的工单及退回理由，以及执行器曾确认或回复过该触发的各个工单。

授权的 `basis`（`MandateBasis`）记录准入层如何允许该触发进入。重新验证会读取接收方的 `source`、`scope` 和 `row`，名单中的 `sender`、匹配的 `rules`，以及 `via`：

| `via` | 准入依据 |
| --- | --- |
| `addressed` | 允许名单中的发送者直接向智能体发出消息 |
| `followup` | 一条消息在带有工单的线程上到达 |
| `admission` | 一个准入表单元格；`observation` 标记一个推断出的候选 |
| `bot` | 一个列出的机器人生成了一个推断出的候选 |

触发和线程的 `meta` 属于来源。核心不解释这些内容。

### 策略

`src/policy.ts` 定义设置的结构约束、授权和研判规则。`settingsPolicy(settings, scope)` 每次使用时都返回一个新的无状态 `Policy`：

- `version`、`paused` 和 `evalTimeoutMs` 描述其当前状态。
- `gate(trigger, thread, tickets)` 返回准入强度及其依据。
- `revalidate(mandate)` 检查现有授权是否仍然有效。
- `admitsInferred(rules)` 仅在自动模式且启用匹配规则时允许主动接受。

`assessmentOutcome(assessment, settings, strength)` 将模型的研判转换为 Engine 结果。它要求对每个已启用规则作出判断、确定处理方向、有匹配规则，并有意图证据。在非 auto 模式下，推断接单转为“原本会接受”的记录。

`policyEffects(tickets, old, now, scope)` 识别变更影响的哪些开放工单及其影响方式。`Engine.policyChanged` 仅通知受影响的工单。`policyVersion` 对规则、接受模式以及来源策略部分（包括机器人列表）进行哈希运算。

### Store（存储）

`Store`（`src/app/store.ts`）管理一个 SQLite 数据库。运行时在打开前会获取目录锁，防止其他进程迁移或写入相同状态。

其接口按用途分组：

- **领域仓库：** `atomic`，加上 `triggers`、`threads`、`tickets` 和 `decisions`，每个仓库均包含 `get`、`save` 和列表查询。索引的工作集为 `threads.active()`、`tickets.open()`、`tickets.active()` 和 `read.subscribedThreads`。
- **读取查询：** `read` 通过 `threadTriggers`、`triggerStats`、`search` 和 `droppedReplies` 等方法提供视图、工具和来源轮询服务。这些方法从不写入。
- **来源元数据：** `threads.describe` 和 `threads.patchMeta` 更新属于来源的线程元数据。
- **设置：** `settings`、`saveSettings`、`blockRevision` 和 `settingsHistory`。设置和提示词都由 `Versions`（`src/app/versions.ts`）按编号保存各个版本。
- **发件箱回执：** `replyStatus` 和 `receipts` 仅由 Outbox 写入。回执操作包括 `get`、`waiting`、`behind`、`add`、`settle` 和 `withdraw`。`behind` 检查同一工单在同一对话中，是否有更早的消息仍在等待且失败不足三次。撤回消息时，回执记录 `channelGone` 或 `channelIgnored`。通过 `failingReplies`、`droppedReplies` 和 `droppedSince` 可以查询失败和已丢弃的回复。
- **类型化的键值记录：** `get`、`set`、`delete` 和 `keys`，使用来自 `KV` 的条目。

`afterCommit` 只在事务提交后执行操作，回滚后不会执行。Runtime 按记录的存储格式读取数据。启动时，版本 11 的数据库迁移会转换仍受支持的旧记录。

### Effects（副作用队列）

`Effects`（`src/app/effects.ts`）是持久化的副作用队列。一个命令在其事务中调用 `enqueue(kind, key, payload)`；只有在提交后才会开始执行。

每个类型与键的组合对应一行。如果将同一个正在等待的键再次入队，系统会替换其载荷，让它立即到期，同时保持原有队列顺序。`handle(kind, run, options)` 为每种类型注册一个处理器。处理器优先处理最早入队的到期记录，最多并行处理到该类型的并发上限。

失败会重试，采用指数退避。抛出 `Later` 会推迟工作但不计为失败，例如当没有可用的工作者槽位时。`start` 在设置完成后开始处理，`drain` 在关闭期间停止处理但保留待处理行，`pending`/`idle` 暴露队列状态。

| 类型 | 处理器 | 职责 | 并发上限 | 重试 |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | 将评估的候选卡片送入主 Session 当前轮次，送达后通知 Engine，此时才开始计算评估时限 | 4，暂停期间不运行 | 从 2 秒开始翻倍，最长 60 秒 |
| `launch` | DshExecutor | 启动待处理的派工：运行准备命令、启动执行器 Session、发送派工消息 | 当前空闲的工作槽位数，暂停期间不运行 | 模型服务商或网络发生暂时性故障时重试三次，间隔从 5 秒开始翻倍，上限为 300 秒。其他故障或准备命令失败会使工单失败。因暂停或槽位已满而推迟的启动在 5 秒后重试 |
| `delivery` | DshExecutor | 将工单等待中的输入按顺序交给正在运行的派工 | 4，暂停期间不运行 | 从 2 秒开始翻倍，最长 60 秒。等待工作槽位时在 2 秒后重试 |
| `relay` | Sessions | 将工作进程的报告或问题、或人工跟进消息送入主 Session 当前轮次 | 1，按队列顺序 | 从 2 秒开始翻倍，最长 60 秒 |
| `notice` | Sessions | 将通知写入主 Session，但不唤醒它 | 1，按队列顺序 | 从 2 秒开始翻倍，最长 60 秒 |
| `reply` | Outbox | 通过来源向渠道发送消息。同一工单发往同一对话的早先消息，只要失败还不到三次，就必须排在它之前处理。撤回消息会取消发送 | 1，暂停期间不运行 | 从 5 秒开始翻倍，最长 300 秒。来源已关闭或需要等待早先消息时，5 秒后重试 |

每种类型都有一个同名的健康状态条目。该类型的任一副作用连续失败三次时，条目就会报错。`delivery` 的失败直接显示在相应工单上。转发和通知各自按顺序处理，如果一条失败，同类型的后续条目就会等待。

### 来源

来源通过 `src/sources/kind.ts` 中定义的 `SourceKind` 扩展宿主。每种来源都声明自己的标识、标题、描述、配置的 `schema` 和 `fields`、派生的 `facts` 及 `health` 条目。可选行为包括 `scope`、`channel`（`allowed`、`send`、`link`）、`threadContext`、`find`、`policy`、`environment` 和 `refreshLabels`。

`SourceRegistry`（`registry.ts`）管理已注册的 kind 以及存储的实例，并实现引擎的 `SourceScope`。注册会向 `HealthBoard` 声明 health 条目；重复声明和保留的 `sync:` 名称将被拒绝。SourceContext 仅通过其注册所声明的条目进行写入，因此在注销后报告不会产生任何效果。

注册表提供的配置方法包括 `kind`、`instances`、`instance`、`validate`、`validatePolicy`、`policyPart`、`channelAllowed`、`declarations`、`environments`、`find` 和 `scope`。`find` 会查询每一种支持搜索的来源。

通用代码通过注册表调用来源的功能。`send(message, commands)` 调用该类型的渠道，返回 `sent` 或 `gone`；如果尚未安装该来源类型，则返回 `waiting`。`link` 解析其渠道链接。`threadContext` 将该类型的读取器与对应配置组合起来，如果该类型没有读取器，就不返回结果。实例的已存配置无效时，该实例会被禁用。

插件获得的 `SourceHost` 提供注册表和 `context(kind)`。每种来源的实现只使用范围更窄的 `SourceContext`，它由 `src/app/source-context.ts` 中的 `sourceContextOf` 构建。

该上下文提供部署和命令、设置就绪性（`ready`、`configured`、`problem`）、配置、`receive`、`atomic` 以及带类型的 `state`。它还暴露线程读取和元数据写入、工单读取和绑定/关闭命令、触发读取、通过 Outbox 的 `notify`，以及为声明的 health 条目提供 `report`。

### DshExecutor（执行器实现）

`DshExecutor`（`src/executor/dsh.ts`）为每个工单提供一个 Session 和一个目录。`start` 和 `deliver` 分别将 `launch` 和 `delivery` 副作用加入队列。`stop` 通过 `Store.afterCommit` 取消当前轮次，因此结束工单的事务如果回滚，工作进程就会继续运行。

`prepare(ticket, outcome)` 实现 Engine 的 `prepareTicket` 钩子，提供短名称、目录和 `ticketExecution` 生成的派工文本。`workerSessionId(ticket.id)` 推导出 Session 的 ID。

`WorkerSlots` 在启动工作进程或投递消息以唤醒空闲进程之前预留槽位。人工消息可以额外使用一个超出 `maxWorkers` 的槽位，唤醒已有进程优先于启动新进程。面板通过 `activeCount` 显示负载。

模型服务商或网络出现暂时性故障时最多重试三次。启动失败时使用副作用队列的退避机制。轮次失败时，系统分别在 15、30 和 60 秒后发送继续执行的消息。`inputMessage` 根据工单当前状态呈现每项输入；对于推断发起的工作，`mandateInstructions` 会加上所匹配规则规定的限制。

`install` 订阅会话事件；`dispose` 取消订阅。轮次结束通常报告等待状态，除非在就绪后或需要人工操作时。错误报告为失败。启动时，`resume` 通过 `assignmentInterrupted` 报告中断派工，并重新排队那些不等待人工操作的待处理启动任务，按最早工单优先。

### MasterAssessor（主研判器）

`MasterAssessor`（`src/app/assessment.ts`）让主 Session 能够研判主动工作的候选项。`request` 将研判操作加入副作用队列。评估结束时，`release` 丢弃相应的缓存状态。

`context`、`read` 和 `decide` 分别为 `orchestrator_eval`、`orchestrator_eval_read` 和 `orchestrator_eval_decide` 提供实现。它们通过 `SourceRegistry.threadContext` 读取限定范围的线程上下文，还提供仓库上下文和提交决定的能力。没有上下文读取器的来源类型只提供触发及其所在批次。

`assessmentOutcome` 转换模型的回答，供 `Engine.decide` 使用；对于推断请求的接单决定，Evals 会按当前策略再次核验。

### Settings（设置）

`Settings`（`src/app/settings.ts`）读取和写入版本化的设置块。`current` 和 `view` 读取这些设置；`save(block, value, revision, origin)` 验证保存操作；`pause(paused, origin)` 修改独立的 `paused` 设置。

每个保存操作都会声明其来源：`panel`、`tool` 或 `sync`。只有 `panel` 可以更改执行环境或 `SETUP_FIELDS` 中列出的字段（`src/deployment.ts`）。

策略版本变更会计算 `policyEffects`，记录哪些工单被通知，并调用 `Engine.policyChanged`。`syncable` 和 `sync(id)` 会刷新来源的策略部分。`refreshLabels(id)` 会刷新显示名称。

### Prompts（提示词）

`Prompts`（`src/app/prompts.ts`）将配置存储为 `Versions`。`current`、`version` 和 `history` 会读取它们；`validate`、`preview` 和 `save(value, baseRevision, source)` 会验证并保存它们。`compose` 和 `skills` 会构建会话文本。

`builtInParts` 列出重写键、角色、默认文本和必需的模板占位符。每个重写项存储团队的 `text` 和一个 `base`：其原始默认值的 `builtInBase` 键。保存操作会保留该默认值到 `KV.prompts.builtIn`。`defaultChanged` 会报告变更的默认值，当存在时报告其旧文本，以及被移除的部分。

校验时若未提供基准值，就沿用已保存覆盖项的基准值。已从产品中移除、但仍出现在已存数据里的部分会被丢弃，其他未知键和空白文本则会被拒绝。这样，保存工具可以原样回写先前读到的配置。`environmentSection` 和 `policySection` 只用对象自身的键替换模板值，且只替换一遍。没有覆盖项时使用默认值。

### Sessions（会话管理）

`Sessions`（`src/app/sessions.ts`）管理两个角色的 DeepSeek Harness 会话。`ensure` 会为每个角色创建一个会话，并使用其角色的模型。`install` 会监听智能体事件，并为管理的会话注册提示、技能和工具。

`prompt` 对每个请求 ID 只投递一次。`relay` 和 `notify` 将发往主 Session 的消息加入队列，分别由 `relay` 和 `notice` 副作用处理。`src/app/notices.ts` 定义消息内容，`delivery` 检查消息是否送达。

每次模型请求都会将会话绑定到当前提示版本。它所使用的版本会被持久化存储：`promptVersion` 标识当前激活的版本，`mayRead` 限制了工作进程可以查看的版本。每个智能体的注册信息都记录在一个映射中。

`status` 和 `promptVersion` 用于提示页面。保存操作通过 `Prompts.save` 执行，并通知主 Session。`modelRetry` 暴露模型预算重试状态。

### 粘合层

| 粘合层 | 转换内容 |
| --- | --- |
| `src/app/runtime.ts` | 组合根：使用接口构建各个部分，注册路由和来源主机，并启动和停止 dsh-superagent |
| `src/app/notices.ts` | 将领域事件和工作进程报告转换为通知，并转发给主 Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | 将主 Session和执行器 Session的工具参数转换为核心类的调用，将结果转换为卡片 |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | 将 HTTP 请求转换为调用，将 Store 读取转换为面板视图；`api.ts` 为面板中的每条路由定义类型 |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | 将资源名称转换为读取操作，源消息转换为链接，记录转换为模型的简洁卡片 |
| `src/sources/github*.ts`、`src/sources/feishu*.ts`、`src/sources/poll.ts` | 将 GitHub 和飞书的事件载荷转换为触发和线程信息，将消息转换为 CLI 调用 |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | 配置探针和问题，CLI 传输，智能体的进程环境 |

## 依赖规则

- **明确且狭窄的依赖。** 每个类接收一个接口，该接口命名了它所使用的功能，主要以其他类的 `Pick` 类型形式存在：核心类使用 `ExecutorHost`、`AssessorHost`、`SessionsHost`、`SettingsHost`、`SetupHost`、`PassesHost` 和 `OutboxHost`；而连接类使用 `HttpHost`、`MainToolsHost`、`ExecutorToolsHost`、`ResourceHost`、`LinkHost` 和 `SourceContextDeps`，引擎则由调用它的角色的 `Pick` 类型提供。运行时仅通过此类接口暴露自身。一个来源插件注入 `orchestrator` 服务，其类型名为 `SourceHost`：注册表和 `context(kind)`；其具体代码仅能访问其 `SourceContext`。
- **模块导入边界。** `src/core` 只依赖自身模块和 Node 的哈希功能，不执行 I/O。`src/sources` 不从 `src/app` 导入任何内容。面板从宿主端导入类型，另外只导入 `src/admission.ts`、`src/limits.ts`、`src/setup.ts`、`src/navigation.ts`、`src/sources/host.ts`、`src/core/errors.ts`、`src/core/reasons.ts` 导出的普通值，以及 `src/app/api.ts` 的筛选列表。
- **每个状态一个写入者。** 每种状态只有一个写入者，其他部分读取该状态或请求该写入者。

  | 状态 | 写入者 |
  | --- | --- |
  | 触发、线程、决定、工单、派工 | Engine |
  | 一个来源的读取位置，以及其在线程上保留的元数据（`label`、`url`、`facts` 及其自身键值） | 该来源，通过 `SourceContext` |
  | 设置及其历史记录 | Settings |
  | 提示词版本 | Prompts |
  | 副作用队列的记录 | Effects |
  | 发件箱回执 | Outbox。Engine 的消息和来源发出的 `notify` 都经过它的 `send`，回执状态则由它的 `reply` 副作用更新 |
  | 健康状态条目 | 由在 `HealthBoard`（`src/infra/health.ts`）登记该条目的组件写入，不可重复登记。`runtime` 归 Runtime，Passes 通过它报告状态。`evals` 由 Runtime 在每次调度后更新。`models` 归 Sessions，各类副作用归 Effects，`worker` 归 DshExecutor。各类来源的条目由 SourceRegistry 代相应来源登记，`sync:<id>` 归 Settings |

  一个来源仅通过 `SourceContext.tickets.bindThread` 和 `threadClosed` 改变工单，这两个操作会调用引擎。
- **请求与事实。** 请求执行操作的方法以祈使动词加宾语命名，例如 `stopTicket` 或 `bindThread`，请求可能被拒绝。记录适配器已经完成的操作时，方法名使用过去时，例如 `assignmentStarted` 或 `deliveryFailed`。每个宿主仅获得自身角色所需的 Engine 接口。
- **字段有类型，来源数据由来源管理。** 代码读取工单和授权中带有类型的字段。来源不在工单上存放自己的数据。工单记录自己关注了该来源的哪些线程，使用的是工单的 `follows` 字段。来源保存的触发或线程信息则写入相应记录的 `meta`。
- **固定的拒绝原因。** 人或智能体的操作如果被拒绝，会得到 `UserError(code, values)`，其错误码来自 `src/core/errors.ts` 的 `USER_ERRORS`。管理 API 对 `missing` 返回 404，对其他错误码返回 400。面板将错误码显示为当前语言的说明。设置问题使用 `SetupError` 错误码（`src/setup.ts`），固定的健康状态文本使用 `HealthCode`（`src/sources/host.ts`），同样按界面语言显示。
### 与来源相关的依赖

一些通用模块仍直接引用 GitHub 或飞书：

- Outbox 对飞书聊天消息实施字数限制。
- `src/app/links.ts` 解析飞书消息链接和 `repliedTo`。它和运行时使用 `feishuSettings` 读取设置。
- `src/app/resources.ts` 读取 `feishu/` 和 `github/` 中的原始记录。`src/app/cards.ts` 使用 `pullOf` 构建工单卡片。
- 运行时在工单合并或关闭时发送 `pullEndNotices`。
- 执行器工具通过 `readPull` 和 `claimPull` 绑定报告的拉取请求，使用运行时暴露的 GitHub 上下文。
- MasterAssessor 使用 `readRepositoryPath` 读取仓库文件。
- Sessions 和 Prompts 只为 GitHub 和飞书注册内置技能。数据迁移会转换它们在版本 10 数据库中的记录。
- Setup 只探测 GitHub 和飞书的账号字段（`SETUP_FIELDS`）。只有这两种来源会通过 `SourceContext.problem` 获得账号设置问题。


## 模块

| 路径 | 责任 |
| --- | --- |
| `src/index.ts` | 主插件入口：读取机器设置，启动运行时，并在来源账户保存时提供重启 |
| `src/deployment.ts` | 插件的 `Config` 和 `Machine`；`resolveDeployment` 和 `resolveFeishuBot` 从来源设置读取仓库和账户，各 CLI 的运行方式与执行器 shell 一致；`SETUP_FIELDS` 列出设置检查读取的来源字段。代码中不指定任何个人、账户或组织 |
| `src/setup.ts` | 设置问题：`SetupError`，包含错误代码、可修复问题的位置，以及日志、主 Session 和面板共用的英文文本 |
| `src/policy.ts` | 策略：各配置块的设置 schema、策略版本、准入和授权重新验证 |
| `src/admission.ts` | 准入表的值、各单元格的选项和默认值，与面板共享 |
| `src/limits.ts` | 用户设置值的限制，由设置模式验证，面板字段提供 |
| `src/kv.ts` | `KV`：每个 `kv` 记录家族及其键、值类型和所有者，以及 Store 和 `SourceContext.state` 使用的 `Key` 和 `Family` 类型 |
| `src/navigation.ts` | 宿主的目录列出某个 DeepSeek Harness Session 后，即可从面板打开它 |
| `src/core/model.ts` | 领域类型，包括带类型的工单和 `MandateBasis`，以及 `threadKey`、`ticketOutcome`、`reached`、`followupOwners`、`settled`、`waitsForPerson`、`liveTicket`、`runningAssignment`、`latestAssignment` 和 `latestReport` |
| `src/core/ports.ts` | 端口：`Repositories`、`Policy`、`SourceScope`、`Assessor`、`Executor`、`Outbox` 以及域事件 |
| `src/core/engine.ts` | 引擎，核心入口点，以及角色接口 `EngineForSources`、`EngineForMainSession`、`EngineForPeople`、`EngineForSettings` 和 `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`，引擎部分的基础，以及 `EngineOptions` |
| `src/core/intake.ts` | `Intake`：将来源的触发送至对应工单；除非某个人类消息已到达工单，否则还会送去评估 |
| `src/core/evals.ts` | `Evals`：线程上的评估及其决定 |
| `src/core/tickets.ts` | `Tickets`：工单生命周期、工单关注的线程、订阅和输入 |
| `src/core/assignments.ts` | `Assignments`：执行器的事实数据及其工作器的报告 |
| `src/core/replies.ts` | `Replies`：引擎的渠道写入内容 |
| `src/core/stage.ts` | `ticketStage` 和 `canRetry`：[003 执行](003-execution.zh-CN.md) 的工单阶段 |
| `src/core/errors.ts` | `UserError` 和 `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`、`REASONS` 和 `reasonText`：按代码表示核心记录某个决定或搁置某个触发的原因 |
| `src/core/ids.ts` | `key`：由输入派生出的id，相同输入对应相同id |
| `src/core/memory.ts` | `MemoryRepositories`：用于领域测试的 Store 仓储内存实现，遵循 Store 的顺序规则并支持其嵌套回滚 |
| `src/core/index.ts` | 核心模块的导出内容 |
| `src/app/runtime.ts` | 运行时，组合根，包含其启动和停止操作 |
| `src/app/setup.ts` | 设置检查，以及 `setupChanged`，用于判断保存操作是否修改了设置检查会读取的字段 |
| `src/app/passes.ts` | Passes，处理轮次调度器 |
| `src/app/outbox.ts` | Outbox：引擎的 `Outbox` 端口、消息回执，以及负责发送的 `reply` 效果 |
| `src/app/notices.ts` | 主 Session 的通知和转发：`eventNotice`、`reportRelay`、`resultRelay` 和 `followupRelay` |
| `src/app/store.ts` | 存储模块，以及 `Receipt`，输出箱中的消息 |
| `src/app/store-read.ts` | `storeReads`：视图、工具和来源的轮询读取查询，这些查询从不写入 |
| `src/app/migration.ts` | 模式 11 迁移：从模式 10 的一步迁移，将每个存储记录以当前形态写入 |
| `src/app/effects.ts` | Effects 效果执行器 |
| `src/app/versions.ts` | `Versions`：以编号快照形式保存的记录，包含指向当前版本的指针，用于设置和提示内容 |
| `src/app/cache.ts` | `TextCache`：在内存中保存的文本，大小受限，最先被丢弃的是最久未使用的条目 |
| `src/app/settings.ts` | 设置 |
| `src/app/settings-history.ts` | `policyHistory`：每个已保存的设置修订版本，记录了它与前一个版本的变更内容 |
| `src/app/prompts.ts` | 提示，`builtInParts`，团队可覆盖的内置部分，以及 `promptParts`，角色提示段落的顺序 |
| `src/app/context.ts` | 从 `prompts/` 读取的内置提示词文本，以及 Session 读取的对话记录条目 |
| `src/app/skill-files.ts` | 打包文本：`promptFile`，将文件中的一句话行合并为段落，以及打包的技能 |
| `src/app/sessions.ts` | Session 管理 |
| `src/app/delivery.ts` | `AgentDelivery`：按请求 ID 向 DeepSeek Harness 智能体投递消息，每个 ID 只投递一次；跨 Session 恢复也保持这一保证 |
| `src/app/retry-health.ts` | `RetryHealth`：记录哪些 Session 正在等待模型预算重试，供 `models` 健康条目使用 |
| `src/app/role-models.ts` | 解析评估和执行器使用的模型，并用所属角色的模型初始化新 Session |
| `src/app/assessment.ts` | MasterAssessor、研判 schema，以及 `orchestrator_eval` 返回的上下文窗口 |
| `src/app/execution-environment.ts` | 执行环境：变量、某个工单的变量值、目录根路径，以及提示词部分的各行文本；`src/app/prompts.ts` 将这些文本填入模板 |
| `src/app/source-context.ts` | `sourceContextOf`：每种来源类型的 `SourceContext` |
| `src/app/links.ts` | `sourceLink`、触发消息的页面，以及 `candidateCard` |
| `src/app/cards.ts` | 模型的触发、工单、线程和决定的简洁卡片，工单卡片状态的封闭集合 `TICKET_STATES`，以及 `textPage` |
| `src/app/resources.ts` | `RESOURCES` 和 `readResource`：`orchestrator_read` 读取的内容，针对每个角色 |
| `src/app/tools/tool.ts` | `Tool` 类型、`readTool`、两个角色的 `orchestrator_read`，以及 `AcknowledgementSchema` |
| `src/app/tools/main.ts` | 主 Session 的工具 |
| `src/app/tools/executor.ts` | 执行器 Session 的工具 |
| `src/app/http.ts` | `/orchestrator/api` 路由：同源检查、请求限制，以及每类失败对应的状态码 |
| `src/app/api.ts` | `Api`，每个路由及其参数、查询、请求体和响应，以及列表的筛选条件；仅导入类型，因此面板会将其打包 |
| `src/app/views/text.ts` | 视图文本的两种形式：`preview`，单行纯文本，和 `markdown`（无 HTML）；`plain` 和 `readable` |
| `src/app/views/records.ts` | 视图共享的行：触发、工单、线程、决定和渠道链接，以及 `ownersOf`，即跟进事项的所有者，由单次请求读取获取 |
| `src/app/views/tickets.ts` | 按阶段划分的工单列表，单个工单的页面，授权依据事实和执行器的负载 |
| `src/app/views/threads.ts` | 线程列表，线程的时间线，搜索功能和决定列表 |
| `src/app/views/sources.ts` | 来源状态：每个来源实例的状态、其最近一天的统计数据，以及该天被过滤和丢弃的内容 |
| `src/app/views/settings.ts` | 设置页面的视图：每个区块及其版本，每个来源的设置及其类型表单，以及执行环境 |
| `src/app/views/overview.ts` | 概览：需要人工处理的工单、问题、最近一天的流程和执行器的负载 |
| `src/executor/dsh.ts` | DshExecutor，`WorkerSlots`，`ticketExecution`，`inputMessage` 和 `mandateInstructions` |
| `src/executor/background.ts` | 工作器在 DeepSeek Harness 中的后台工作，包括其 Session 持有的 shell 作业（`ctx.jobs`）和子智能体（`ctx.subagents`）：`runningJobs`、`untilQuiet`、`killJobs`、`collectJobs`、`stopSubagents`、`stopBackground`、`until`，以及 `cancelled`，后者记录因停止子智能体而被取消当前回合的工作器 |
| `src/infra/commands.ts` | `Commands`，命令行传输：`run`；`api` 和 `pages`，仅限于配置的仓库并经过验证；`lark` 作为机器人；`git`。`CliError` 会携带命令输出报告的错误码，例如 GitHub 的 HTTP 状态码，若命令无输出则以终止方式失败，而非其参数；`validItems` 会跳过并统计列表中格式错误的条目 |
| `src/infra/environment.ts` | 智能体的进程环境：命令代理、git 配置和凭据助手、`runAsWorker`，以及环境和工单目录检查 |
| `src/infra/paths.ts` | 包的根目录，即打包文件所在的位置 |
| `src/infra/text.ts` | 词数统计和聊天消息限制，`fill` 和 `sameName` |
| `src/infra/health.ts` | `HealthBoard`，每个部分的健康状态条目，由各自的写入者拥有 |
| `src/sources/kind.ts` | `SourceKind` 协议 |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`、`SourceContext`、`Health`、`health` 以及固定健康文本 |
| `src/sources/poll.ts` | GitHub 和飞书二者共享的轮询机制：`POLL_HORIZON_MS`、`polled`、`cursorAt` 和 `pollThreads`，其线程在失败时会以 `pollError` 记录 |
| `src/sources/github.ts` | GitHub 类型和插件入口，导出为 `./github-watch`：轮询通知、开放工单的拉取请求及其 CI，以及订阅的线程 |
| `src/sources/github-trigger.ts` | 将 GitHub 评论、审查、Issue 正文和 CI 变更映射为触发，以及 GitHub 地址 |
| `src/sources/github-pull.ts` | 拉取请求规则：工单关注哪些拉取请求（`claimPull`、`observePull`）、向引擎报告的关闭事件，以及 `pullEndNotices`，用于通知聊天中因合并或关闭而结束的工单 |
| `src/sources/github-channel.ts` | GitHub 渠道：评论和审核线程回复，`sent` 或 `gone` |
| `src/sources/github-read.ts` | CI 快照、仓库读取、`github/` 资源，以及 `githubThreadContext`：一个问题或拉取请求的分页对话内容 |
| `src/sources/feishu.ts` | 飞书类型和插件入口，导出为 `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | 将飞书消息映射为触发，对实时事件、历史页和话题页采用同一套规则 |
| `src/sources/feishu-loops.ts` | 飞书循环：事件消费者、历史恢复、聊天名称以及订阅主题的轮询 |
| `src/sources/feishu-channel.ts` | 飞书渠道：主题回复，`sent` 或 `gone` |
| `src/sources/feishu-read.ts` | 通过 `feishu/` 读取触发对应的消息、根消息、父消息和话题，以及 `feishuThreadContext`，将这些内容连同图片提供给研判 |
| `src/sources/admission-context.ts` | 研判的初始有限上下文窗口：通过来源类型读取触发所在线程的前几页，以及该触发周围的消息 |
| `src/sources/feishu-image.ts` | 将飞书消息中的图片读为附件，提供给执行研判的 Session |
| `src/client/index.tsx` | 客户端插件入口：侧边栏入口、主面板以及 DeepSeek Harness 插件管理器中的页面 |
| `src/client/app.tsx` | 面板：标题、搜索、词典、标签页以及当前路由页面 |
| `src/client/provider.tsx` | 各页面从宿主读取的内容：文案、调用、导航、通知、状态轮询，以及 `restart`，用于在 dsh-superagent 重启时快速读取状态 |
| `src/client/api.ts` | 调用和轮询管理 API，由 `src/app/api.ts` 类型化，以及评估状态的决策过滤器 |
| `src/client/route.ts` | 标签页、设置分组、`parseRoute` 读取的类型化路由，以及保留最近打开的设置分组的路由记忆 |
| `src/client/overview.tsx` | 概览页面 |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | 每个阶段一个文件：阶段的状态，以及该阶段具备的设置 |
| `src/client/thread.tsx`, `ticket.tsx` | 记录页面：一个包含时间线的线程，以及一个包含授权、输入和派工的工单 |
| `src/client/settings.tsx` | 设置标签页：分组导航和屏幕上的分组 |
| `src/client/settings-kit.tsx` | 设置块的构建单元：各阶段分组共享的设置、`useBlockDraft`、字段（包括来源类型的字段）和保存历史 |
| `src/client/prompts.tsx` | 提示设置：页面拥有其读取的视图和编辑器拥有其草稿，编辑、完整提示和历史标签页均由此渲染；内置部分的编辑器会显示修改后的默认值，并保留或移除覆盖设置 |
| `src/client/prompt-config.ts` | 按部分划分的提示配置，按团队部分、技能名称、内置部分（`part/<key>`，带有 `withOverride`）以及提示视图提供的部分标题划分，以及完整提示的行差异，作为纯函数呈现 |
| `src/client/deployment.tsx` | 部署设置，也在 DeepSeek Harness 的插件管理器中显示 |
| `src/client/draft.tsx` | 设置草稿：`draftReducer`、其状态及其与最新保存版本的合并、`saveBarText`、保存栏的行文本，以及保存栏本身 |
| `src/client/controls.tsx` | DeepSeek Harness 控件的本地副本，遵循其标记结构、键盘行为和设计令牌，因为插件包不导入 `@deepseek-ai/dsh-client-ui-primitives`；这些控件不读取上下文 |
| `src/client/widgets.tsx` | 页面共享的小型组件，读取面板上下文：部分、页面标题、加载状态、时间、链接、确认操作、设置检查和 Markdown |
| `src/client/rows.tsx` | 页面共享的行：一个工单、一个线程和一个决定、一个线程的标签，以及自动消息连续段的折叠 |
| `src/client/markdown.ts` | 报告和问题中的 Markdown 子集，以及消息中纯地址的块级和内联部分 |
| `src/client/text.ts` | 按键值的文本以及领域值、原因、发送者和时间的表述 |
| `src/client/marks.ts` | 视图所划分状态的标记：工单或线程的阶段、来源状态和决定结果，各自具有圆点、图标、色调和标签 |
| `src/client/locales.ts` | 两种语言的全部文案，以及 [001 领域模型](001-domain.zh-CN.md) 的术语表 |
| `src/client/client.css`, `css.d.ts` | 面板的样式表，以文本形式加载 |

`src/sources/github.ts` 和 `src/sources/feishu.ts` 也是两个来源插件的入口，由 `tsdown.config.ts` 构建，并在 `package.json` 中以 `./github-watch` 和 `./feishu-watch` 的形式导出。该包的 `cordis.patch.yml` 插入了三个插件，其中飞书插件被禁用。

## 测试

| 测试 | 覆盖内容 |
| --- | --- |
| `tests/core-engine.spec.ts` | 内存仓储上的领域规则：接收、评估、扇出、恢复和停止、中断的派工、暂停、策略变更、报告和结果、关联、回复、投递失败和已忽略的问题 |
| `tests/stage.spec.ts` | 工单阶段，逐行验证 |
| `tests/policy.spec.ts` | 来源范围、准入、准入表、授权重新验证、策略版本、设置迁移和研判结果 |
| `tests/registry.spec.ts` | `SourceRegistry`：实例、验证、策略部分、渠道和线程上下文 |
| `tests/sources.spec.ts` | 基于 `SourceContext` 的飞书和 GitHub 来源：事件转换、轮询和读取位置、拉取请求规则、健康状态 |
| `tests/commands.spec.ts` | 以部署账户身份执行的 CLI 调用、渠道的返回结果，以及限定在仓库范围内的 GitHub 调用 |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | 飞书和 GitHub 读取 |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | 研判使用的线程上下文窗口，以及飞书图片读取 |
| `tests/assessment.spec.ts` | MasterAssessor 为每个评估保留的内容及其释放时机 |
| `tests/background.spec.ts` | 等待工作器的 shell 作业和子智能体：结束事件唤醒等待，以及宿主停止的情况 |
| `tests/bundle-patch.spec.ts` | 打包的补丁，以DeepSeek Harness读取的方式读取，以及它定义的执行器Session的智能体预设 |
| `tests/effects.spec.ts` | 效果队列：合并、限制、带退避的重试、健康检查和关闭 |
| `tests/passes.spec.ts` | Passes：每次只运行一轮；某轮运行期间收到的请求合并为随后的一轮；轮次失败时报告的运行时健康状态 |
| `tests/outbox.spec.ts` | 运行中的Runtime上的Outbox：消息在处理暂停或来源未安装时等待 |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | 运行时通过效果队列工作，以及早期版本中存储的内容 |
| `tests/followups.spec.ts` | 人在工单线程上的跟进：发给主 Session 的通知、处理跟进的工具、突发跟进的开销；工作器交回工作和关注上下文，以及主 Session 的备注 |
| `tests/health.spec.ts` | 每个部分一个健康条目，每个条目由自身的下一次成功清除 |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | 模型预算重试，以及两个角色的模型 |
| `tests/runtime.spec.ts` | 整个应用在模拟的 DeepSeek Harness 主机上运行，通过工具和 HTTP |
| `tests/tools.spec.ts` | Session 的工具：`orchestrator_read` 为各角色读取的内容，以及其他主 Session 工具的数据结构和校验 |
| `tests/runtime-concurrency.spec.ts` | 并发重叠的工作：处理轮次中到达的触发，以及投递和启动期间发生变化的工单 |
| `tests/http.spec.ts` | 同源和回环检查，每种失败状态的检查，体大小限制，路径参数和查询参数 |
| `tests/settings.spec.ts` | 设置保存与模型或账户检查的竞态、策略同步完成前发生保存的情况，以及暂停、同步和配置块操作被拒绝的情况 |
| `tests/views.spec.ts` | 管理视图从 Store 中派生的内容，例如被丢弃的消息所属的线程 |
| `tests/timeline.spec.ts` | 线程分页和触发的相邻记录，先按时间再按 ID 排序，并将所有收到的触发时间统一格式 |
| `tests/migration.spec.ts` | 模式 11 迁移：其当前形态下每个存储的记录，以及对旧模式的拒绝 |
| `tests/store.spec.ts` | 仓储及其工作集在 SQLite 和内存中的一致行为；kv 区域，要求 `KV` 的每个键只在 `src/kv.ts` 和迁移代码中写出字面量；设置历史和查询 |
| `tests/prompts.spec.ts` | 提示验证、组装和版本管理 |
| `tests/cards.spec.ts` | 逐文件检查内置文本必须明确写出的规则 |
| `tests/model-surface.spec.ts` | 模型读取的所有内容：工具、提示、技能和输入，依据工具模式、执行环境和术语表进行校验，并在每个角色的大小预算内 |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | 插件配置和设置，智能体的进程环境，插件入口 |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` 对假的 `ps`、`tmux` 和 `dsh` 进行测试 |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | 客户端插件的注册和轮询、Session 导航和路由记忆、本地控件，以及面板导入不存在循环依赖 |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | 面板的每个页面，针对一个由路由响应的假管理 API 进行测试 |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | 设置组、草稿和历史记录、提示、部署页面以及面板的搜索、术语表和路由记忆功能 |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | 草稿状态、合并和保存栏文案；按部分划分的提示词配置和逐行差异；Markdown 子集及其链接；视图所划分的各个状态的标记 |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | 两种语言中的文本内容、样式表 |
| `tests/class-docs.spec.ts` | `src` 中的每个类在其前面都有一个 JSDoc 说明块 |
| `tests/docs.spec.ts` | 有编号的文档仅链接到更早的文档，每个本地链接都能解析，没有文档带有合并冲突标记，且该文档中的表格列出了每个模块和每个测试 |

`tests/fixtures/` 存放多个测试共用的内容：`host.ts`，模拟的 DeepSeek Harness 宿主；`panel-server.ts` 和 `panel.tsx`，模拟的管理 API 及包裹页面的面板；`deployment.ts`，已解析的部署；`git.ts`，测试启动的每个 git 进程的环境，其中不指定任何仓库；以及 `async.ts`。

## 持久化

一个 SQLite 文件，`<stateDir>/orchestrator.sqlite`，仅由 Store 打开。

| 表 | 存储内容 | 由谁写入 |
| --- | --- | --- |
| `trigger` | 每个触发及其时间 `at`。时间在 Engine 收到触发时设置，统一采用 `Date#toISOString` 输出的格式，因此可以按文本比较时间 | Engine |
| `disposition` | 每个触发的去向：`filtered` 及来源给出的原因码、对应的评估和决定、通过扇出或关联到达的工单、是否重新入队、交回它的工单及其原因，以及执行器已确认或回答它的工单 | Engine |
| `trigger_thread` | 每个触发所属的线程、触发时间以及是否由人发送。这样，无需扫描全部触发即可读取某个线程的触发，先按时间、再按 ID 排序。线程时间线分页从 `<at>|<id>` 游标处继续，不会跳过时间相同的触发 | Store，随每个触发写入 |
| `thread` | 线程：订阅、仅为上下文而跟踪它的工单、已入队的触发、进行中的评估、评估超时次数及 `meta`；生成列 `active` 在有触发排队或评估运行时设置，`subscribed` 在有工单订阅该线程时设为其来源 | Engine；来源写入 `meta` |
| `ticket` | 工单及其授权、起点、执行情况、派工、渠道、输入和跟踪的线程；生成列 `open` 在工单尚未结束时设置，`active` 在有输入尚未交付或最新派工处于待启动、执行中状态时设置 | Engine |
| `decision` | 决定，按线程 | Engine |
| `effect` | 副作用队列：按类型和键保存载荷、顺序、失败尝试及最近错误、预定执行时间 | Effects；schema 11 的迁移会将早期版本为主 Session 保留的工作加入队列 |
| `outbox` | 按 ID 保存每条渠道消息的回执，包含所属工单及其 `status`（`pending`、`sent` 或 `dropped`），以确保同一 ID 永不重复入队；已丢弃的消息还记录丢弃时间和原因，包括生成列 `dropped`、时间和原因码。等待发送的消息有一个 `reply` 副作用，其中保存重试记录 | Outbox |
| `kv` | 按键保存其余所有记录 | 定义该记录名称的组件 |

生成列根据所在行的 JSON 计算，不满足条件的行中该列为空；每列都有只覆盖满足条件行的索引，因此每轮处理只读取活跃工作。早于某列创建的数据库会在 Store 打开时补上该列。

`KV`（`src/kv.ts`）定义每种键值记录的负责组件、键和类型。所有读写方都使用这些定义；只有迁移代码会引用旧键名。

| 记录 | 键或内容 |
| --- | --- |
| 数据库结构 | 当前 schema 版本 |
| 设置版本 | `settings-revision`、`settings-version:<n>`、`settings-block-revision:<block>`；快照包含保存来源、策略版本和受影响的工单 |
| 提示词版本 | `prompt-revision`、`prompt-version:<n>` |
| 主 Session | `master-id` |
| Session 提示词历史 | `session-prompts:<session id>` |
| 来源状态 | `github-cursor:<number>` 等读取位置、拉取请求 CI 指纹和已读取的飞书话题消息；键以来源类型开头，或以 `thread-` 加线程键开头 |
| 显示名称 | `source-labels:<source id>` |

忽略记录保存在对应的决定上。输入文本在读取时根据工单渲染，因此这两项都不需要单独的键值记录。

读取缓存使用有容量上限的内存 `TextCache` 实例，重启后会丢失。Session 对原始来源记录或提示词预览分页读取时，重启后必须从偏移量 0 重新读取。接入后解析的飞书链接也以相同方式缓存；只有在当前进程生命周期内读取过链接，按链接搜索才能找到它。

目前尚不删除旧记录，因此以下数据会无限增长：`trigger`、`disposition` 和 `decision` 行；已结束的工单及其线程；Outbox 的回执；以及 `kv` 中每次保存的设置修订版本和提示词版本、每个 Session 使用过的提示词修订版本，以及来源为每个线程、Issue 或拉取请求保存的记录。

`SCHEMA_VERSION` 只增不减。数据库版本比程序支持的版本更新时，程序会拒绝启动；`src/app/migration.ts` 会在启动时对预发布 schema 10 的数据库执行一次性升级，更早版本则会被拒绝。

## 面向模型的接口

### 主 Session 工具

主 Session 有 14 个应用工具：

| 用途 | 工具 |
| --- | --- |
| 读取和路由 | `orchestrator_read`、`orchestrator_route` |
| 管理工单 | `orchestrator_ticket_retry`、`orchestrator_ticket_request_status`、`orchestrator_ticket_note` |
| 重新评估 | `orchestrator_trigger_requeue` |
| 研判主动工作 | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| 沟通与取消订阅 | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| 配置 | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` 按顺序接收 1–20 个决定。每次接单、关联、停止或忽略都作为独立的 Engine 命令运行。它也允许直接根据卡片忽略推断候选项。`orchestrator_ticket_note` 发送的事实只提供上下文，不授予权限。

保存设置时选择 `policy`、`eval`、`executor`、`pause` 或 `source`；选择最后一项时还要指定来源 ID。提示词保存请求带有 `preview: true` 时，只组装文本，不保存。

主 Session 还拥有 DeepSeek Harness 的 `skill`、`bash`、`read`、`read_image`、`job_output`、`job_list` 和 `job_kill`。避免读取代码是提示词规则，不是工具限制。

### 预设与等待限制

新建的主 Session 使用 `dsh-superagent-router`（`ROUTER_PRESET`）。shell 命令和作业等待在 5 秒后返回。如果 Web UI 在第一轮前选择了其他预设，`Sessions` 会恢复这一预设；对于执行器，则恢复 `WORKER_PRESET`。

`src/app/sessions.ts` 中的 `noWait` 防护机制会拒绝主 Session 的以下调用：在命令位置调用 `sleep` 的 shell 命令、超过 30 秒的 shell `timeoutMs`，以及超过 5 秒的 `job_output` 等待。报告和作业结果会自动到达，等待只会延迟新候选项的处理。

仍使用 `standard` 的既有主 Session 也需要为前台命令和作业等待显式设置超时，否则该预设的默认值会分别阻塞步骤 60 秒和 30 秒。宿主通过 `presetForSession` 确定当前预设，并可回退到 Session 投影或头信息读取；无法读到该值时，按 `standard` 处理。

### 执行器工具

每个执行器有六个应用工具：

| 工具 | 用途 |
| --- | --- |
| `orchestrator_read` | 读取其自身工单可用的资源 |
| `orchestrator_ack` | 确认一个请求 |
| `orchestrator_report` | 报告进度或结果，并根据拉取请求规则绑定一个拉取请求 |
| `orchestrator_thread_unrelated` | 取消对无关关联线程的订阅，交回由该工单负责的跟进消息，并向主 Session 说明原因 |
| `orchestrator_thread_follow` | 订阅相关线程以获取上下文，并通知主 Session |
| `orchestrator_trigger_handback` | 将消息交回一次，并在候选项中携带原因 |

如果仍有其他工单负责该消息，或本工单从未负责过该消息，交回操作会返回 `queued: false`。例如，机器人消息本来就会独立进入评估。

执行器预设在 `cordis.patch.yml` 中定义，通过 `WORKER_PRESET` 选择。`src/app/sessions.ts` 中的 `WORK_TOOLS` 保留可用的文件、搜索、shell、作业、网页、技能、待办和子智能体工具。执行器不会获得向人提问或展示界面、更改配置档、在执行器槽位之外调度工作、启动其他 Session 或向其发消息、编辑外部文档等工具。工单结束后，工具调用会被拒绝。

### 结果结构与研判上下文

路由结果使用 `{decision?, reason, ticket?}`。`orchestrator_route` 返回 `{results}`，保持项目顺序，并为每个项目添加其 `trigger_id` 和 `kind`。无效或被拒绝的项目返回 `refused` 及原因，但不会中断整个批次。

设置和提示词保存操作返回已保存的配置。策略同步返回来源、允许列表大小，以及 `added` 和 `removed` 的名称。

`orchestrator_eval` 返回上下文，不返回指令。研判指令位于 `runtime/admission`（`prompts/admission.md`），规则位于 `runtime/policy`。其上下文包括：

- 最多 4,000 个字符的触发文本，以及图像 ID 和该批次中的其他触发。
- 最多八个 `related_tickets`，开放工单优先，以及 `tickets_total`。
- 评估的 `policy_version`。
- 一个线程窗口：线程最初的五条消息，以及触发前后各五条消息。消息使用 `{id, from, at, text}` 格式，通常限制为 400 个字符，触发前后各两条消息的上限为 1,200 个字符。被截断的消息包含 `chars`；图像引用使用 `images`。
- 其他已加载消息以 `{id, from, preview}` 形式提供 50 个字符的摘要。`orchestrator_eval_read` 可按 ID 展开这些消息。

工单卡片使用 `src/app/cards.ts` 中的固定枚举集合 `TICKET_STATES`：开放工单的阶段，例如 `person/review` 或 `working/queued`，或已结束工单的结果。无论通过接单、研判还是 `orchestrator_ack` 提交，确认消息都不得超过 100 个词。

### 读取资源

`src/app/resources.ts` 中的 `RESOURCES` 定义了资源并生成工具的 `resource` 描述。

| 资源 | 内容 |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | 分页列表，格式为 `{items, next_offset}`；活动列表按最新在前排列 |
| `decision/<id>` | 一个决定 |
| `thread/<key>` | 标签、工单、近期决定和一页触发 |
| `trigger/<id>` | 消息文本、被回复的触发和相邻消息，不包含 CI 运行记录 |
| `ticket/<id>` | 相关 ID、来源批次中的触发、线程，以及派工和输入的第一页 |
| 工单子资源 | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | 修订和摘要，或一个可保存的完整区块 |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | 提示词配置和组装后的文本 |
| `models`, `models/<provider>` | 可用模型 |
| `feishu/<trigger id>/…`, `github/…` | 来源的原始记录，详见来源技能 |

工单线程中的 `context` 标记表示仅为上下文而跟踪，`bound` 表示由来源绑定。派工按从新到旧的顺序分页展示，包含报告预览。通过 `next_offset` 继续读取列表。`/input/<id>` 接受输入的名称或 ID。`settings` 完整包含较小的设置块，而策略和来源块仅提供摘要。

来源资源包含消息及其相邻消息、`github/pulls/<n>/thread/<comment id>` 和 `github/commits/<sha>/checks`。

原始记录中的消息统一以紧凑格式 `{id, from, at, text, reply_to?, path?, line?, url?}` 读取，不使用 GitHub 或飞书各自的记录格式。

执行器 Session 只能读取自己的工单、该工单的线程、已到达工单或其请求中包含的触发、自己使用过的提示词版本，以及原始记录。其页面不会显示无权读取的对象 ID，也不会显示决定和其他工单。

页面显示的每个 ID 都可以通过上述某种资源读取，使 Session 能从一个对象逐步访问下一个对象；不能用于读取对象的哈希值，例如评估 ID 或策略版本，不会显示在页面上。

文本页默认包含 4,000 个 UTF-16 码元，最多 8,000 个；列表默认包含 20 项，最多 50 项。

较早版本中的 `event/`、`task/` 和 `observation/` 名称仍可解析。

### 交付给 Session 的消息

以下消息会注入主 Session 的当前轮次：

| 消息 | 内容 |
| --- | --- |
| 候选项 | 批次触发卡片、线程、`related_tickets`、`tickets_total`、`delivered_to`、Issue/PR 链接引用的工单、`handed_back` 原因，以及下一步操作 |
| `follow_up` | 与执行器所见一致的一条消息、`replies_to`、接收它的工单，以及提醒：由执行器决定如何处理，主 Session 只能停止工作 |
| `worker_report` | 工单卡片、发起工单的触发、状态，以及最多 600 个字符的摘要；截断时还包含 `chars` 和读取指针 |
| `worker_attention` | 携带问题的工单卡片 |

其他通知只注入消息，不唤醒主 Session：`ticket_ended`、`settings_saved`、提示词保存、触发重新入队、取消订阅及为上下文而跟踪线程。设置通知会指明设置块、发生变化的路径，以及 `read: settings/<block>`。主 Session 自己执行保存、重新入队、取消订阅或关联操作时，不会收到多余通知。

执行器直接在消息中接收派工和输入。第一条消息包含标题、最多 1,500 个字符的派工文本，以及来源触发卡片。输入包含最多 600 个字符的触发卡片及 `replies_to`，或者纯输入文本。只有内容被截断时才提供读取指针。

### 仅面板可用的操作

没有工具可用于忽略未完成的决定、重新执行配置检查、刷新来源显示名称，或将仍由执行器负责的人工跟进送入评估。`orchestrator_trigger_requeue` 会刻意拒绝最后一种操作。其他面板操作都有对应工具。

大多数内置指令位于 `prompts/*.md`，每行一句，通过 `promptFile` 连接。来源技能位于 `skills/dsh-superagent-*/SKILL.md`。工具描述和固定通知（如重启恢复说明）仍保留在代码中。研判指令仅存在于 `prompts/admission.md`。

`tests/model-surface.spec.ts` 会检查这些接口是否发生偏移。[004 提示词](004-prompts.zh-CN.md) 说明团队可以编辑的部分。

## 配置重新加载

除 `stateDir` 外，所有插件配置键都可以在运行时变更。面板的“部署”设置和 DeepSeek Harness 插件管理器通过 DeepSeek Harness 配置表单编辑它们；宿主写入 `cordis.patch.yml` 并原地更新值，dsh-superagent 在使用每项限制时读取当前值，因此更改无需重启即可生效。

如果保存设置时更改了配置检查会读取的来源字段（例如账户的 CLI），或在配置检查等待期间进行了任何保存，都会重启 dsh-superagent。DeepSeek Harness 的设置服务在该重启期间不提供该配置条目，因此 dsh-superagent 自身重启后会请求设置服务重新读取该条目，使已打开的表单重新变为可编辑。

## 使用真实数据审查变更

将 `DSH_HOME` 指向临时目录，并在那里新建配置档。从备份复制数据库，禁用所有来源，暂停处理并移除主 Session ID。为 GitHub 和飞书 CLI 提供只读替身。

## 待解决的问题

- 信任：哪些触发字段可信，例如来源提供的行为者和线程归属；哪些不可信，例如正文和引用内容。
- 部署隔离：智能体的配置档应运行在独立且版本固定的 DeepSeek Harness 安装中，使其他位置的 DeepSeek Harness 升级不会破坏它。
