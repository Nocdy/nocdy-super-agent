# 008 开发实践指南

本指南展示了如何扩展 dsh-superagent。它使用了 [001 领域模型](001-domain.zh-CN.md) 和 [002 授权](002-authorization.zh-CN.md) 中的术语，以及 [007 架构](007-architecture.zh-CN.md) 中的组件。

## 添加一个来源

本示例实现一个名为 `webhook` 的来源类型。它通过虚构的 CLI `hookq` 读取一个假想的消息队列，并将消息转换为触发。其他接口均属于 dsh-superagent。

该实现有四项职责：转换事件、定义接收和授权规则、提供回复和上下文，以及维护一个轮询循环。编号步骤按顺序构建这些组件。

示例假设了以下 CLI 约定：

- `hookq pull --after <n> --json` 打印位置 `n` 之后的消息，按最老在前的顺序：`{"me": "<the agent's id on the queue>", "items": […], "next": <position>}`。 每条消息包含 `id`、`conversation`、`thread`（该线程起始消息的 ID，该消息本身无此值）、`sender`（包含 `id` 和 `bot` 字段）、`mentions_me`、`text`、`at` 和 `url`。
- `hookq reply --conversation <id> --to <message id> --key <key> --text <text>` 会在指定消息下回复，每键值仅回复一次。若对话已被删除，则在标准错误输出中返回 `{"error": {"code": 410, "message": "…"}}`。
- `hookq thread --conversation <id> --root <message id> --json`，可搭配 `--after <cursor>` 用于获取后续页面，按最老先出的方式打印线程页面：`{"items": […], "next": "<cursor>"}`，在最后一页不包含 `next` 字段。

将该来源类型及其插件入口放入 `src/sources/webhook.ts`，参考 `src/sources/github.ts` 的写法。如果该来源需要扩展，可将转换、渠道和轮询代码拆分为独立模块，如飞书来源所做的那样。

### 1. 将事件映射到领域模型

编写代码前，先选定稳定的映射。触发 ID、线程 ID 和渠道地址会被持久化，因此后续修改可能使现有记录失去关联。

| 概念 | 用于 webhook 队列 |
| --- | --- |
| 触发 | 一条消息 |
| 线程 | 一次对话中的消息及其回复：`<conversation>:<id of the first message>` |
| 行为者 | 发送者在队列中的 ID，与允许列表所使用的 ID 相同 |
| 渠道地址 | 回复所在的对话，以及回复所针对的消息 |
| 接收范围 | 一个对话，其在准入表中有一行记录 |

### 2. 配置：schema、字段、事实和健康状态

该模块导入以下步骤所用的内容：

```ts
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
```

```ts
const ConfigSchema = z.object({
  conversations: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    listen: z.enum(['mentions', 'all']),
  }).strict()).default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(30),
}).strict()
export type WebhookConfig = z.infer<typeof ConfigSchema>

export const webhookKind: SourceKind<WebhookConfig> = {
  kind: 'webhook',
  title: { zh: 'Webhook 队列', en: 'Webhook queue' },
  description: { zh: '接收 webhook 队列里下列对话的消息。', en: 'Receives the messages of these conversations from the webhook queue.' },
  schema: ConfigSchema,
  fields: [
    { key: 'conversations', type: 'rows', label: { zh: '接收的对话', en: 'Conversations' }, columns: [
      { key: 'id', type: 'text', label: { zh: '对话', en: 'Conversation' }, pattern: '[a-z0-9-]+' },
      { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
        { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
    ] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 10, max: 3600,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: ['webhook'],
  // find, scope, channel, threadContext, policy and environment follow in the next steps.
}
```

- `kind` 是稳定的来源 ID。它出现在触发的 `source`、线程键前缀、`source:webhook` 设置块和来源策略中。
- `schema` 验证存储的配置并提供默认值。在操作员保存实例之前，注册表会根据默认值创建一个已启用的实例。应使默认配置不接收任何消息；本示例默认不配置任何对话。
- `fields` 生成来源设置表单，无需自定义面板代码。一个 `rows` 字段会编辑其第一列键值的条目；`advanced` 会隐藏较少使用的设置。如果来源能够解析 ID 为显示名称，则需实现 `refreshLabels`。将这些名称保存在 `KV.sources.labels(kind)` 下。具有 `choose` 和 `refresh` 的列即可提供这些名称。
- 可选的 `facts(deployment)` 显示由设置检查得出的值，例如 CLI 所使用的账户。目前设置检查只检查 `SETUP_FIELDS` 中列出的 GitHub 和飞书字段，因此本示例不提供事实数据。
- `health` 声明来源的健康条目，初始状态为 `starting`。注册时会占用每个名称，并拒绝与 `runtime`、`reply`、`worker` 或效果类型等条目重名。请使用来源类型的名称，并将 `sync:<id>` 留给策略同步。`error` 会使状态脚本以 2 退出，并使每小时检查通知操作员，因此只有可能需要人工处理时才报告该状态。

### 3. 将消息转换为触发

在转换之前验证 CLI 响应：

```ts
/** One message as `hookq pull` and `hookq thread` print it. */
const MessageSchema = z.looseObject({
  id: z.string().min(1), conversation: z.string().min(1), thread: z.string().optional(),
  sender: z.looseObject({ id: z.string(), bot: z.boolean().default(false) }), mentions_me: z.boolean().default(false),
  text: z.string(), at: z.string(), url: z.string().optional(),
})
type QueueMessage = z.infer<typeof MessageSchema>
/** The answer of `hookq pull`, whose items are read one by one, and of `hookq thread`. */
const PageSchema = z.looseObject({ me: z.string(), items: z.array(z.unknown()), next: z.number().int() })
const ThreadPageSchema = z.looseObject({ items: z.array(MessageSchema), next: z.string().optional() })
```

```ts
/** The Trigger of one queue message; the agent's own messages produce none. */
export function webhookTrigger(message: QueueMessage, me: string): Trigger | undefined {
  if (message.sender.id === me) return undefined
  const thread = `${message.conversation}:${message.thread ?? message.id}`
  return {
    id: key('webhook', message.id),
    source: 'webhook',
    threads: [{ source: 'webhook', id: thread }],
    actor: { source: 'webhook', id: message.sender.id },
    human: !message.sender.bot,
    ...(message.mentions_me ? { addressed: 'mention' as const } : {}),
    at: message.at,
    text: message.text,
    channel: { source: 'webhook', thread: `webhook:${thread}`,
      address: { conversation: message.conversation, message: message.id, ...(message.url ? { url: message.url } : {}) } },
    ...(message.url ? { url: message.url } : {}),
    meta: { conversation: message.conversation, messageId: message.id, root: message.thread ?? message.id },
  }
}
```

- **稳定 ID。** 通过 `key` 从队列 ID 派生触发 ID。`Engine.receive` 对已存储的 ID 返回 `duplicate`，重复接单也只会创建一个工单。因此重新读取消息是安全的。若要把编辑视为新事件，应将编辑版本纳入 ID，正如 GitHub 使用评论的 `updated_at` 一样。
- **线程。** 第一个线程是主线程，评估归属于它。其他线程提供关联上下文。ID 由来源选择，其完整键为 `webhook:<id>`。
- **发送者。** 在 `actor` 中使用来源自身的 ID。对于机器人和 CI，设置 `human: false`。允许列表中的机器人只能成为推断候选。空的 actor ID（例如 CI）使用“未列入名单且未指向智能体的发送者”对应的准入单元格。只有消息确实指向智能体时，才将 `addressed` 设为 `mention` 或 `direct`；这会使允许人员的消息获得明确强度。绝不要为智能体自身的消息生成触发。
- **回复目的地和元数据。** `channel` 指定回复去向；`url` 链接到原始消息。`channel.thread` 对消息分组以便按序投递：工单的后续消息会等待此前的消息，直到某条此前的消息失败三次才可越过它；其他工单不受影响。将来源特有字段放在 `meta` 中，例如接收对话和线程根消息。`meta` 和 `text` 均为不可信数据，不能作为授权依据。

智能体可以通过 `orchestrator_read trigger/<id>` 和 `thread/<key>` 读取新类型。这些接口提供消息文本、去向和相邻触发。新类型不会自动获得内置技能、原始服务记录资源或拉取请求绑定。

文本搜索无需额外代码即可工作。当用户使用源特定引用（如消息 ID、URL 或 `#12`）时，实现 `find(query)`。返回这些引用所识别的线程键和搜索词：

```ts
  find: query => ({ threads: [], terms: [...new Set(query.match(/\bm[0-9]+\b/g) ?? [])] }),
```

在这里，如果查询包含队列消息 ID，例如 `m42`，就会在触发中搜索该 ID。

### 4. 来源接收到的内容：作用域

```ts
  scope({ meta }, config) {
    const conversation = config.conversations.find(item => item.id === meta.conversation)
    if (!conversation) return { listened: false, reason: 'conversation_not_listed' }
    return { listened: true, observed: conversation.listen === 'all', row: conversation.id }
  },
```

引擎通过 `SourceRegistry` 调用 `scope` 来处理每个传入的触发。超出范围的消息会被存储为已过滤，并附带其原因，不会创建线程。在轮询循环中应将消息传递给 `receive`，而不是静默丢弃，以便面板能够解释过滤原因。

`observed: true` 表示来源接收该范围内未指向智能体的消息，因此可对这些消息应用准入表决策。`row` 标识对应的准入行。

重新验证会使用授权中保存的元数据调用 `scope`。应使其仅依赖 `meta` 和配置。恢复要求满足 `listened`，而不要求 `observed`。如果没有 `scope`，来源类型会接收自己产生的所有触发，但不会观察任何触发。

### 5. 回复：渠道

```ts
  channel: {
    allowed: (address, config) => config.conversations.some(item => item.id === address.conversation),
    send: sendWebhook,
    link: address => ({ url: address.url ?? '',
      label: { zh: `Webhook 对话 ${address.conversation}`, en: `Webhook conversation ${address.conversation}` } }),
  },
```

```ts
export async function sendWebhook(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { conversation, message: to } = message.channel.address
  if (!conversation || !to) throw new Error('Missing webhook reply target')
  try {
    await host.commands.run('hookq', ['reply', '--conversation', conversation, '--to', to, '--key', message.id,
      '--text', message.text])
    return 'sent'
  } catch (error) {
    if (error instanceof CliError && error.code === 410) return 'gone'
    throw error
  }
}
```

- **幂等发送。** Outbox 调用 `SourceRegistry.send`，该操作会触发 `channel.send`。消息在来源插件卸载期间等待。发送操作可能在远程服务接收到消息后失败，因此重试不得重复发送消息。使用 `message.id` 作为幂等键：`hookq` 支持 `--key`；GitHub 会存储一个隐藏的评论标记；飞书接受一个幂等键。
- **永久失败与可重试失败。** 成功时返回 `sent`；只有永久无法投递时才返回 `gone`，例如本例中的 410。永久无法投递的消息会保留为已丢弃状态，不会再次入队，并出现在 `GET sources` 和来源页面中。其他失败应抛出异常，让 Outbox 在 5 秒后重试，随后将间隔逐次翻倍，最大为 300 秒。`CliError.code` 是 CLI 输出所报告的错误码。
- **允许的目的地。** `allowed(address, config)` 只检查保存的地址和当前配置。所有必需的事实都应放入地址，例如飞书会记录聊天是否为私聊。不再监听某个目的地时，发往该处的消息会被丢弃；禁用来源则会让消息继续等待。没有 `allowed` 时，只要来源已启用，所有地址均被允许。
- **链接。** `link(address, links)` 返回 URL 和面板显示的标签，通过 `SourceRegistry.link` 获取。

### 6. 研判的线程上下文

```ts
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId ?? ''),
    // A queue thread is flat: its root, and the message a reply answers, are on its first page, as on GitHub.
    read: async (commands, trigger, _part, cursor) => {
      const page = ThreadPageSchema.parse(JSON.parse(await commands.run('hookq', ['thread', '--conversation',
        String(trigger.meta.conversation), '--root', String(trigger.meta.root), '--json', ...(cursor ? ['--after', cursor] : [])])))
      const messages = page.items.map(item => ({ id: item.id, from: item.sender.id, at: item.at, text: item.text,
        ...(item.sender.bot ? { bot: true as const } : {}), ...(item.url ? { url: item.url } : {}) }))
      return { messages, ...(page.next ? { next: page.next } : {}), body: { messages } }
    },
  },
```

主动研判需要触发周围的对话内容。`orchestrator_eval` 读取初始窗口；`orchestrator_eval_read` 扩展读取后续页面、根消息或父消息。实现可选的 `threadContext` 接口以提供这些读取能力：

- `read(commands, trigger, part, cursor, config)` 返回 `ContextPart`。其中的 `messages` 使用 `ContextMessage`：`{id, from, at, text}`，以及适用的 `bot`、`deleted`、`reply_to`、`url`、`path` 和 `line` 字段。最后一页省略 `next`。`body` 是展示给执行研判的 Session 的内容，此处为同一组消息。可选的 `status` 可描述特殊结果，例如飞书的 `chat_neighbours`。`part` 为 `thread`、`root` 或 `parent`。
- `messageId(trigger)` 在这些消息中找到触发消息本身。
- `images(text)` 和 `image(…)` 用于消息带有图片的来源类型，例如飞书；本例省略了它们。

没有 `threadContext` 的来源类型无法为研判提供线程上下文；触发自身的文本仍可读取。

如果消息会回复更早的消息，则添加 `repliesTo(trigger)`。它返回被回复消息对应的触发 ID，以便在该消息已存储时，跟进通知和工作器输入可以显示它。例如，若 `hookq` 提供 `reply_to`，而事件转换将其保存为 `meta.replyTo`：

```ts
  repliesTo: trigger => typeof trigger.meta.replyTo === 'string' ? key('webhook', trigger.meta.replyTo) : undefined,
```

### 7. 谁可以请求工作：策略中属于来源的部分

```ts
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict())
      .default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的发送者', en: 'Senders who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '发送者', en: 'Sender' } },
      { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单里的人在消息里 @ 智能体。', en: 'Someone on the list mentions the agent in a message.' },
    rows: stored => ConfigSchema.parse(stored).conversations.map(conversation => {
      const all = conversation.listen === 'all'
      return { id: conversation.id, label: conversation.id, note: all ? { zh: '全部消息', en: 'All' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: all, unlistedAddressed: true, unlistedUnaddressed: all } }
    }),
  },
```

- `schema` 验证来源策略，包括 `allowed` 发送方 ID。ID 比较不区分大小写。准入表单独验证并跨类型共享。此策略部分保存在 `policy.sources.webhook`，并贡献于策略版本。
- `fields` 在 **评估 → 每个来源** 下生成表单，从 `allowed` 开始。`explicit` 解释如何向智能体发出请求。可选的 `unnamed: {person, bot}` 为飞书 `ou_…` 这类不透明 ID 提供显示标签；本例省略它，因为队列 ID 本身就是可读名称。
- `rows(config)` 列出准入范围及其可用单元格。每行 ID 必须匹配 `scope` 返回的 `row`。只有来源会观察未指向智能体的消息时，对应的消息单元格才可用。没有 `rows` 的来源类型使用默认单元格。
- 可选的 `bots` 列出可用于推断候选资格的机器人，使用与 `allowed` 相同的条目结构。没有该字段时，不会允许任何机器人。
- 可选的 `sync: {label, ready(part), run(host, part, signal)}` 在启动时和点击 **立即同步** 时刷新成员列表。飞书使用聊天成员列表。失败会显示在 `sync:<id>` 下，并在一分钟后重试；重试间隔逐次翻倍，最大为一小时，直到成功。

### 8. 执行器的变量

```ts
  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_WEBHOOK_CONVERSATION', description: {
      zh: '接下工单的 webhook 对话；工单不是从这个来源来的时为空',
      en: 'The webhook conversation that started the ticket; empty when the ticket did not start on this Source' } }],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_WEBHOOK_CONVERSATION: trigger?.source === 'webhook' ? String(trigger.meta.conversation ?? '') : '' }),
  },
```

即使来源已禁用，“执行”设置仍会在准备命令旁显示声明的 `variables`。来源启用时，`values` 会利用部署、配置和发起工单的触发，提供该工单专用的变量值。

准备命令读取环境变量；工作程序在其指令中读取其值。请使用 `DSH_SUPERAGENT_<KIND>_…` 前缀，对于来自其他“来源”的工单返回空值，且绝不要包含凭据。

### 9. 插件入口及其循环

```ts
export const name = 'dsh-superagent-webhook'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(webhookKind), 'webhook: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, webhookKind)
    const controller = new AbortController()
    // DSH ends its process on an unhandled rejection, so a failure that escapes the loop becomes the Source's health.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('webhook', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
```

该插件注入了 `orchestrator`。其第一个效果是注册该类型，并在销毁时取消注册。第二个效果运行一个使用 `SourceContext` 的轮询循环。销毁会中止该循环并等待完成，包括在应用停止或重启时。

```ts
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then the Source reads nothing.
  if (!ctx.configured()) { ctx.report('webhook', health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<WebhookConfig>('webhook')
    if (!config) ctx.report('webhook', health('paused', 'sourceOff'))
    else {
      const at = new Date().toISOString()
      try {
        const { read, unreadable } = await pollQueue(ctx, signal)
        failures = 0
        ctx.report('webhook', { state: 'ready', detail: `${read} messages, ${unreadable} unreadable`, at })
      } catch (error) {
        failures += 1
        // One network failure is retried on the next round; three in a row need a person.
        if (!signal.aborted && failures >= 3) {
          ctx.report('webhook', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
        }
      }
    }
    await delay((config?.pollSeconds ?? 30) * 1000, undefined, { signal }).catch(() => {})
  }
}

/** Read the queue after the cursor, take in each message, then move the cursor past them. */
export async function pollQueue(ctx: SourceContext, signal: AbortSignal): Promise<{ read: number; unreadable: number }> {
  const after = ctx.state.get(KV.webhook.cursor) ?? 0
  const output = await ctx.commands.withSignal(signal).run('hookq', ['pull', '--after', String(after), '--json'])
  const page = PageSchema.parse(JSON.parse(output))
  let unreadable = 0
  for (const item of page.items) {
    if (signal.aborted) throw new Error('The webhook Source stopped during the read')
    const message = MessageSchema.safeParse(item)
    if (!message.success) { unreadable++; continue }
    const trigger = webhookTrigger(message.data, page.me)
    if (!trigger) continue
    await ctx.receive(trigger)
    const conversation = { label: { zh: '对话', en: 'Conversation' }, value: message.data.conversation }
    for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { facts: { conversation } })
  }
  ctx.state.set(KV.webhook.cursor, page.next)
  return { read: page.items.length, unreadable }
}
```


- **设置与开关。** 等待 `ctx.ready`，在 `ctx.configured()` 为 false 时不读取任何内容。每轮都读取 `ctx.config(kind)`：来源关闭时，其值为 undefined。
- **游标。** 使用 `KV` 中的类型化条目（`src/kv.ts`）将读取位置存储到 `ctx.state` 中，例如 `webhook: {cursor: record<number>('webhook-cursor')}`。`tests/store.spec.ts` 要求键字面量仅出现在该注册表中。外部包可通过导出的 `record` 和 `family` 定义键。将值设为 `undefined` 会移除记录；`ctx.atomic` 会将写入操作分组为事务。

  仅在所有已覆盖的触发都已存储后才推进游标。中断的轮次保持游标不变；稳定 ID 保证重放安全。对于时间戳游标，`src/sources/poll.ts` 中的 `cursorAt(started)` 会减去五秒，以容许远程写入延迟。
- **线程元数据。** 接收触发后，调用 `ctx.threads.describe(key, {label, url, facts})` 填充其显示信息。`ctx.threads.patch(key, meta)` 委托给 `threads.patchMeta`，设置归来源所有的键，或在值为 `undefined` 时删除它们。两者都忽略不存在的线程，包括被过滤的触发所属的线程。
- **逐项错误。** 统计格式错误的条目并继续处理，不让整个批次失败。`src/infra/commands.ts` 中的 `validItems(item, list, tally)` 支持此模式。对于独立轮询的线程，使用 `src/sources/poll.ts` 中的 `pollThreads`，它会把每次失败记录为 `pollError`。其 `polled` 判定条件保留活跃订阅，并保留从最后一个触发时间与工单结束时间两者中较晚者起算的两周窗口。
- **健康状态。** 仅通过 `ctx.report` 写入声明的条目。`health(state, code, values)` 提供固定消息，如 `setupPending`、`sourceOff` 和 `pollFailures`。在报告 `error` 前，统计连续失败次数。
- **中止。** 将信号传递给 `ctx.commands.withSignal(signal)` 和 `delay`，并在项目间检查该信号，以便停止或重启能立即结束循环。

本例不发送由来源发起的通知。需要此类通知的来源可调用 `ctx.notify`；Outbox 会像投递其他回复一样投递它们。

它还不会将线程绑定到工单完成。只有当来源的线程生命周期决定工作是否完成时（例如 GitHub 拉取请求），才应使用 `ctx.tickets.bindThread` 和 `threadClosed`。引擎仍决定工单何时结束。

### 10. 注册插件

将模块作为 `tsdown.config.ts` 中的独立入口进行构建：

```ts
entry: { index: 'src/index.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts',
  'webhook-watch': 'src/sources/webhook.ts' },
```

然后在 `package.json` 的 `exports` 中添加 `"./webhook-watch": "./lib/webhook-watch.js"`，导出构建后的文件，并将插件加入插件包的 `cordis.patch.yml` 的 `insert` 列表，像飞书插件一样默认禁用：

```yaml
    - id: dsh-superagent-webhook
      name: dsh-superagent/webhook-watch
      disabled: true
```

在配置文件的 `cordis.patch.yml` 中，用 `id: dsh-superagent-webhook` 和 `disabled: false` 启用插件。构建并重启。新来源会出现在“来源”设置以及 **评估 → 每个来源** 下。

将该模块及其测试文件加入 [007 架构](007-architecture.zh-CN.md) 的模块表和测试表。`tests/docs.spec.ts` 会检查两个索引是否完整。

### 11. 测试

按 `tests/sources.spec.ts` 中的模式创建 `tests/webhook.spec.ts`：临时目录中的真实 Store、带 `HealthBoard` 的 `SourceRegistry`、使用替身端口的 Engine，以及由 `sourceContextOf` 创建的 `SourceContext`。

通过监听 `Commands.run` 来模拟 CLI 调用。同时监听 `withSignal`，因为它通常会返回一个新的 `Commands` 实例。

```ts
function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'webhook-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({
    sources: { webhook: { enabled: true, config: { conversations: [{ id: 'ops', listen: 'mentions' }] } } },
    policy: { sources: { webhook: { allowed: [{ id: 'alice' }] } } },
  }))
  // The registry claims the kind's health entries on the board, where the test reads them.
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(webhookKind)
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const receive = vi.fn((trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  // The Source's own notices go to the outbox, which keeps their receipts and sends nothing here.
  const deps: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources,
    deployment: testDeployment(), ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  return { ...deps, store, engine, commands, receive, health: board.all, ctx: sourceContextOf(deps, webhookKind) }
}
/** The queue as `hookq` answers it. */
function queue(h: ReturnType<typeof host>, answer: () => unknown) {
  vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
  return vi.spyOn(h.commands, 'run').mockImplementation(async () => JSON.stringify(answer()))
}

it('takes in what the queue holds after the cursor, once, and moves the cursor after it', async () => {
  const h = host()
  queue(h, () => ({ me: 'agent', items: [message('m1'), { id: 'broken' }, message('m2', { conversation: 'elsewhere' })], next: 3 }))
  expect(await pollQueue(h.ctx, new AbortController().signal)).toEqual({ read: 3, unreadable: 1 })
  expect(await h.receive.mock.results[0]!.value).toBe('stored')
  expect(await h.receive.mock.results[1]!.value).toBe('filtered')
  expect(h.store.get(KV.webhook.cursor)).toBe(3)
  // An allowed sender who mentions the agent makes an explicit request.
  expect(h.engine.candidate(key('webhook', 'm1'))?.strength).toBe('explicit')
  await pollQueue(h.ctx, new AbortController().signal)
  expect(await h.receive.mock.results[2]!.value).toBe('duplicate')
  h.store.close()
})
```

`message(id, fields)` 创建一个队列项。需覆盖至少以下内容：

- 事件转换：稳定的 ID、线程、行为者、`human` 和 `addressed`，以及智能体自身的消息不产生触发；
- 一轮轮询：触发只存储一次，范围外的触发被标记为 `filtered`，游标在处理完后推进，允许发送者的提及被评估为 `explicit`；
- 一轮被提前终止，其游标保持不变；
- `send`：成功时返回 `sent`，仅遇到 410 时返回 `gone`，其他失败均抛出异常，CLI 错误由 `commandError` 构造；
- 线程上下文：一页的消息和下一页游标，参考 `tests/registry.spec.ts` 通过 `SourceRegistry.threadContext` 读取某个来源类型的线程的方式；
- 插件：`apply` 注册来源类型，并在等待设置时报告 `setupPending`；清理函数注销类型；逃逸出循环的失败会被记为来源健康问题，而不会成为未处理的 Promise 拒绝；
- 来源的策略部分及其准入行，如 `tests/registry.spec.ts` 和 `tests/policy.spec.ts` 检查飞书来源的。

### 检查清单

1. 映射触发、线程、行为者、渠道地址和接收范围。
2. 编写来源类型：`schema`、`fields`、`health`，以及设置检查可派生事实时的 `facts`。
3. 将事件转换为触发，并使用稳定的 ID，同时丢弃智能体自身的触发。
4. 决定来源在 `scope` 中接收的内容，仅从 `meta` 中获取。
5. 为其提供渠道，让 `send` 对每条消息只发送一次，且仅在对话永远无法接收消息时返回 `gone`。
6. 如果来源能读取线程，就为研判提供线程上下文。
7. 提供策略的一部分，包含 `allowed` 以及准入行。
8. 注册其执行环境变量。
9. 编写插件入口和轮询循环：等待设置完成、遵循启用开关、在 `receive` 之后推进游标、逐项处理错误、报告健康状态，并在中止时停止；在 `KV` 中定义游标键。
10. 添加构建入口、导出和 `cordis.patch.yml` 插入项，并在 007 的表格中列出模块及其测试文件。
11. 按 `tests/sources.spec.ts` 测试其他来源的方式进行测试。
