# 006 部署

使用本指南来安装、配置和操作 dsh-superagent。内容涵盖账户设置、启动检查、升级和故障排除，基于 [001 领域模型](001-domain.zh-CN.md) 至 [005 面板](005-panel.zh-CN.md)。

## 运行内容

- **一个专用的 DeepSeek Harness 配置文件**，本指南中称为 `superagent`。请从 Web 配置模板创建。它加载插件包，并在 `127.0.0.1` 上提供面板。请将其与日常工作使用的配置文件分开：插件会修改整个进程的 `PATH` 和 git 设置，其进程需要独立重启和升级。
- **一个智能体 GitHub 账户。** 智能体通过仅登录该账户的 GitHub CLI，以该账户身份发表评论、推送分支和创建拉取请求。
- **可选：** 一个用于处理聊天请求的飞书机器人。

插件配置保存状态目录和机器资源限制。其他配置均通过面板完成：在“来源”中设置仓库和账户，在“策略”中设置允许列表，在“执行”中设置工作目录和命令。

### 权限与隔离

插件包为执行器定义了 `dsh-superagent-worker`，为主 Session 定义了 `dsh-superagent-router`。它们出现在 DeepSeek Harness 预设列表中，但仅供 dsh-superagent 使用。请勿为个人 Session 选择这些预设，也不要禁用其配置行。应用需要它们来创建和恢复 Session。

在 Web 界面中打开一个空的受管 Session 时，可能会选中配置文件的默认预设。dsh-superagent 会在第一个回合之前恢复该角色专用的预设。

两个预设均以操作员的操作系统用户身份、使用 `danger-full-access` 运行，并读取已订阅线程中的消息。账户包装器默认选用智能体的凭据；它们并不隔离进程。工作进程可通过路径执行程序并读取操作员的主目录。若需要隔离，请使用仅包含智能体凭据的专用操作系统账户。

## 先决条件

- Node.js 22.19+ 或 24+, pnpm, git 2.32+, Python 3.8+ 以及 tmux
- GitHub CLI (`gh`) 2.48 或更高版本。来源的 CLI 字段必须指向 `gh` 或 `lark-cli` 包装器；宿主依赖它们的子命令和输出格式。
- 一个位于 github.com 的仓库；不支持 GitHub Enterprise Server。为每个工单创建一个检出副本，需保持一个本地克隆，以便 prepare 命令可以添加工作树。如果该仓库使用 Git LFS，则需安装 `git-lfs`。
- 为 DeepSeek Harness 配置模型提供商。dsh-superagent 使用配置文件的默认模型，除非“评估”或“执行”设置指定了其他模型。
- 对于飞书：`lark-cli`（已测试版本 1.0.90）以及一个飞书或 Lark 应用及其机器人

## 账户

### 智能体 GitHub 账户

1. 为智能体创建一个 GitHub 用户账户，并授予该账户对仓库的写入权限。GitHub App 不能充当智能体，因为 dsh-superagent 会读取该账户的通知。
2. 为其配置一个仅使用自身凭据的 GitHub CLI：

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   以智能体账户登录；最后一条命令会打印其用户名。dsh-superagent 以相同方式读取用户名。

### 飞书机器人（可选）

1. 创建一个具备机器人能力的自建应用。授予该应用接收消息事件、读取和发送聊天消息、读取聊天成员的权限，然后发布应用版本。
2. 为机器人配置专属的 `lark-cli` 配置，限制为机器人身份，并提供一个包装器：

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   第一条命令从标准输入读取应用密钥。使用独立的配置目录：`lark-cli` 每个应用 ID 对应一个配置文件，你的个人配置中可能已经包含该应用的用户登录信息。

   宿主会拒绝能够以用户身份操作的 CLI。它从机器人配置中读取应用 ID、飞书或 Lark 品牌，以及机器人的 `open_id`。

   两个配置共享应用密钥的钥匙串条目。若仅要移除机器人配置，请删除其目录；不要运行 `lark-cli config remove`，否则将影响共享的密钥。

## 安装

在尚未配置 `superagent` 的机器上运行此代码块一次：

```sh
npm install -g @deepseek-ai/dsh@0.2.1-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

上面的固定版本是公开的；其他版本必须满足 `package.json` 中的 `engines.dsh`。

第四条命令会从 DeepSeek Harness Web 模板创建 `~/.dsh/profiles/superagent`。第五条命令安装此包。可通过设置 `DSH_HOME` 来重定位默认的 `~/.dsh` 目录。

仅在新安装时运行配置文件创建命令。如果配置文件已存在，该命令将替换它并删除其 `cordis.patch.yml`，包括机器配置。升级时不要使用该命令。

## 机器配置

将 [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) 复制到 `~/.dsh/profiles/superagent/cordis.patch.yml`，替换该文件，并替换所有 `<placeholder>`。对于飞书，还需在该文件中启用 `dsh-superagent-feishu` 条目。`webserver` 条目设置面板的端口。

| 键 | 必填 | 含义 |
| --- | --- | --- |
| `stateDir` | 是 | 绝对路径：数据库、锁、`worker-bin` 中的命令代理、智能体的 Git 配置，以及默认情况下 `work` 目录中的工单目录。升级前请备份该路径 |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | 否 | 可保存的提示词配置大小上限，以及一次研判在限定时间内读取的线程页数上限 |

首次启动后，可通过 **设置 → 部署** 或 DeepSeek Harness 插件管理器编辑机器限制。更改无需重启即可生效。`stateDir` 无法在此处修改。无效值或未知的配置键将阻止启动，日志会标识该键。

## 启动和停止

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` 在 tmux 会话 `dsh-superagent` 中运行 `dsh --profile superagent`；使用其他配置文件时，会话名为 `dsh-<profile>`。它最多等待一分钟，直到运行时就绪或报告设置要求。首次运行时会打印缺失的设置信息。它拒绝启动重复实例，包括已有实例在本脚本之外启动的情况。

`stop` 和 `restart` 请求正常关闭，并最多等待执行器五分钟。它们从不强制终止进程，也不会操作其他 tmux 会话。

`status` 打印进程 ID、健康状态和配置问题。对于不同的配置文件或端口，可使用 `--profile` 和 `--url`，或设置 `DSH_SUPERAGENT_PROFILE` 和 `DSH_SUPERAGENT_URL`。

`status`、`start` 和 `restart` 以以下四种代码之一退出：

| 代码 | 含义 |
| --- | --- |
| 0 | 服务正常运行 |
| 1 | 服务未运行、存在两个实例、无响应，或运行时报告错误；重启可能解决 |
| 2 | 服务在运行，但除运行时之外的其他部分（如来源或策略同步 (`sync:<source id>`)）报告错误；重启无法解决 |
| 3 | 服务在运行并等待设置；重启无法解决 |

仍处于启动中的来源视为正常运行。设置检查无法检查的飞书机器人也视为正常运行。

`status` 会在 `errors` 字段中返回失败的部分及其详细信息，在 `setup` 字段中返回设置要求。`start` 和 `restart` 会以行的形式打印这些问题；如果服务从未启动，则退出码为 1。只有主动执行的 `stop` 会暂停自动恢复。

每个配置文件在 `.artifacts/` 目录下存储日志和控制文件：

- 启动日志：`dsh-superagent-<profile>-<date>-<time>-<pid>.log`，其中 pid 属于脚本本身。最近的 20 条日志会被保留。
- 控制文件：`control/profiles/<profile>/`，包含停止标记、锁文件和进程 ID。

打开日志中打印的 URL，然后在侧边栏中选择 **Superagent**。

### 每小时检查

在你通常使用的 DeepSeek Harness 配置文件中创建每小时检查任务，而不是在 `superagent` 中创建。该任务必须在智能体服务宕机时仍持续运行。请让该配置文件中的智能体创建一个每小时的调度任务，使用以下提示，同时填入检出路径：

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` 保留主动停止状态。只有 `stop` 会写入标记；`start` 会清除该标记。`restart` 不写入标记，因此检查任务可以恢复在关闭阶段超时的重启操作。

## 设置

在轮询或工作开始之前，必须成功完成设置。概览会列出缺失的要求并链接到相应设置页面。更改设置会重新运行设置检查。如果你在应用外修复了问题（例如 CLI 身份验证），请选择 **重新检查**。

1. **来源。** 设置 GitHub 仓库（`owner/name`）和智能体 CLI，例如 `/home/me/.local/bin/gh-agent`。请求通常通过智能体账户的通知到达。新 Issue 或评论中提及该账户的请求将在下一次轮询时出现；编辑现有 Issue 内容并添加提及不会触发此行为。请直接发布新评论。对于飞书，需设置机器人 CLI、聊天室、每个聊天室的“接收全部消息”或“仅接收提及”模式，以及是否接收私聊消息。
2. **策略。** 两条示例规则可以编辑或删除。打开 **在各来源上**，添加有权请求工作的 GitHub 账户和飞书用户；在允许列表至少包含一人之前，任何请求都不能成为工单。对于飞书，可以选择一个聊天，从其成员列表同步允许列表；同步会在启动时和点击 **立即同步** 时执行。
3. **执行。** 设置目录根路径和准备命令。要为每个工单提供仓库检出副本：

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   列出个人 CLI，例如已登录到您自己的账户的 CLI，作为被阻止的命令。
4. **提示词。** 设置团队部分：GitHub 披露声明、审查机器人、提交作者和自动合并条件。

### 管理 API

面板使用本地 HTTP API，智能体也可以调用。`SETUP.md` 使用该 API 保存设置，服务脚本读取 `GET state`。

向 `http://127.0.0.1:<port>/orchestrator/api/` 发送请求，并包含 `x-orchestrator-request: 1` 头。主机必须为 `127.0.0.1:<port>` 或 `localhost:<port>`。缺少头信息或来自其他站点的 `Origin` 将返回 403。

API 保存操作具有面板的权限，可以修改执行环境和设置中的账户字段；通过主 Session 工具保存时没有这些权限。

智能体可以依赖这些路由和字段。`src/app/api.ts` 中的其他路由服务于面板，并会随面板变化而变化。

| 请求 | 响应 |
| --- | --- |
| `GET state` | 所有页面读取的内容：`setup`，包含 `problem` 和 `feishuProblem`，两者分别为 `null` 或含有 `place`、`code`、`values` 和 `detail` 的设置问题，以及设置解析出账户后提供的 `accounts`；`health`，每个部分对应一个条目（见下文），包含 `state`（`starting`、`ready`、`paused` 或 `error`）、`detail` 和 `at`；`load`，包含正在运行的执行器 Session 数 `running`、排队的工单数 `queued` 和 `maxWorkers`；`paused`；以及 `masterId` |
| `GET settings` | `blocks`：`policy`、`eval` 和 `executor`，各自包含 `value` 和 `revision`；`sources`：来源实例，每个实例包含 `id`、`kind`、`installed`、其配置块的 `value`（即 `{"enabled": …, "config": {…}}`）和 `revision`、所属类型的表单，以及存在设置问题时的 `problem`；`policyVersion`；还有 `environment`，即执行环境的 `root` 和 `variables` |
| `GET sources` | 各来源的状态：`state`（`missing`、`off`、`error`、`setup`、`starting`、`paused` 或 `ready`）、各部分的 `health`、设置 `problem`、最近一天的 `stats`、当天被 `filtered` 的触发，以及当天被 `dropped` 的消息。消息按最近丢弃时间倒序排列，每条包含 `channel`、`preview`、若属于工单则包含 `ticket`（`id` 和 `title`）、若存储中有对应线程则包含 `thread`，以及 `dropped.at` 和 `dropped.reason`（值为 `channelGone` 或 `channelIgnored`） |
| `PUT settings/<block>` 附带 `{"value": …, "revision": n}` | 保存一个块：`saved`，该块的新`revision`，`policy_changed`和`restarting`。`value`为整个块，与`GET settings`中保持一致；缺失的键使用其默认值 |
| `POST executor/pause` 附带 `{"paused": true}` 或 `false` | 暂停或恢复处理：`paused` |
| `POST setup/check` | 通过重启dsh-superagent重新运行设置：`restarting: true`。当设置无修复内容时被拒绝 |
| `POST policy-sync/<source id>` | 立即同步该来源的允许列表：`policy`，即保存后的该来源策略部分 |
| `GET prompts`, `PUT prompts` 附带 `{"config", "baseRevision"}` | 读取提示配置：`current`，包含其`revision`和`config`，`defaults`，`sections`，按Sessions读取顺序的团队部分，`skillName`，团队技能名称的模式，`builtin`，团队技能不可使用的名称，以及`skillPrefix`，即Sessions加载技能名称时使用的前缀。或保存它：新的`revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | 重试或停止一个工单，与面板操作一致 |

健康条目按责任分组：

| 条目 | 报告 |
| --- | --- |
| `runtime` | 应用程序本身 |
| `models` | 正在等待模型预算重试的 Session |
| `evals` | 最近一小时内尚无后续判断、也未被忽略的未完成评估 |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | [003 执行](003-execution.zh-CN.md) 中介绍的持久化工作；delivery 统计等待中的工作，reply 则涵盖渠道消息 |
| `worker` | 执行器 Session 事件处理；首次失败后出现 |
| `github`, `feishu`, `history` | 来源轮询、事件和历史恢复 |
| `sync:<source id>` | 允许列表同步 |

拒绝响应包含状态码和 `error`，后者为英文错误文本：

- 400：无效值（`issues`，每个带有 `path`），账户验证失败（`setup`），固定拒绝（`code` 和 `values`），或请求体不是 JSON 或过大。
- 404：所请求的内容不存在。
- 409：版本已过期。
- 500：其他情况。

区块内容：

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`。GitHub 的配置包含 `repository` 和 `cli`，以及开关 `observeIssues`、`observePulls`、`observeComments` 和 `observeCi`，默认关闭，这些开关会接收仓库中每个新 Issue、每个新的拉取请求和评论，以及默认分支的 CI；飞书的配置包含 `cli`、`chats`，格式为 `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]`（或 `"all"`），`directMessages`，以及 `otherChats` 为 `"none"` 或 `"mentions"`。
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`。`bots` 列出其消息可以成为推断候选的机器人。`admission` 行在飞书中以聊天 ID、`other` 或 `direct` 为键，GitHub 中为 `issues`、`pulls`、`comments` 或 `ci`；未设置的单元格采用默认值（参见 [002 授权](002-authorization.zh-CN.md)）。
- `eval`: `mode`、`timeoutSeconds` 和 `model`。
- `executor`: `model`、`maxWorkers`、`directory`、`prepare` 和 `blockedCommands`。处理暂停是其自身的设置，由 `paused` 控制，通过 `POST executor/pause` 命令设置。

更改仓库或 CLI 会先运行相应的设置检查。检查失败返回 400，并在 `setup` 中提供详细信息。账户更改成功，或设置尚未完成时的任何保存操作，都会返回 `restarting: true`。应用重启期间 API 暂时不可用。

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## 设置检查

设置使用 DeepSeek Harness 子进程服务，与工作 shell 相同。它会移除环境变量名称中包含 KEY、PASSWORD、SECRET 或 TOKEN 的变量。

设置会验证 GitHub 仓库以及智能体的推送权限，写入工作环境，并检查 git 仅使用智能体凭据访问 github.com。飞书设置失败仅禁用飞书来源。

设置写入的进程环境：

- **命令代理**（shims）位于 `<stateDir>/worker-bin`，首先添加到 `PATH`：`gh` 执行智能体的 CLI；`lark-cli` 执行机器人 CLI；被阻止的命令将失败。代理在运行目标前会自行从 `PATH` 中移除其所在目录。
- **git 配置**位于 `<stateDir>/worker-gitconfig`：替换操作员的全局和系统 git 配置。它将智能体 CLI 作为 github.com 的凭据助手，将 GitHub SSH 地址重写为 HTTPS，并定义 Git LFS 过滤器。个人 git 设置（如 HTTP 代理）不生效。此处未设置提交身份，git 从不会提示输入凭据，且 `GH_TOKEN` 和 `GITHUB_TOKEN` 被移除。

位于 `worker-bin` 或 `worker-gitconfig` 中未由 dsh-superagent 写入的文件将导致设置失败。位于 git 仓库内的工单目录，若其自身配置添加了凭据，则该工单将失败。

## 尝试使用

从允许列表中的 GitHub 账户创建 Issue 或发表评论，内容包含 `@<agent login> <request>`。在一个轮询间隔内（默认为一分钟），概览应显示一个工单。智能体会确认请求，在自己的 Session 和目录中工作，并在原始对话中交付结果。对于飞书，请在已配置的聊天中提及机器人。

## 升级

1. 等待直到没有执行器正在执行回合。
2. 备份 `<stateDir>/orchestrator.sqlite`。
3. 运行 `git pull && pnpm install && pnpm build`。
4. 运行 `scripts/dsh-superagent restart` 并检查其状态。

重启会结束正在运行的派工，并带着恢复说明启动替代派工。团队文本和被覆盖的提示词部分会保留；未被覆盖的部分会采用新的默认值。升级后，请检查标记为 **默认内容已更新** 的部分。

由较新版本迁移的数据库无法被较旧版本打开。因此，回滚需要使用升级前的备份。在升级 DeepSeek Harness 本身后，需重启正在运行的实例，以便面板加载匹配的构件。

### 智能体预设

工作器和路由器预设会在 5 秒后将 shell 命令移至后台。Session 缺少自身的预设就无法加载。在使用这些 Session 期间，请保留 `cordis.patch.yml` 中的 `dsh-superagent-worker` 和 `dsh-superagent-router` 配置行，否则恢复会失败并报错 `agent-preset/not-found`。

## 故障排除

设置问题会在概览中以面板所用的语言显示，并附有修复链接；日志和 API 则显示下列英文文本。

| 错误现象 | 原因和解决方法 |
| --- | --- |
| `The agent GitHub CLI is not set.` | 在 GitHub 卡上设置智能体的 CLI |
| `The agent GitHub CLI was not found.` | 设置包装器的绝对路径，或在 `PATH` 中指定命令名称 |
| `The agent GitHub CLI cannot read its account` | 使用 `auth login` 登录该包装器 |
| `@… cannot read …` or `@… cannot push to …` | 给智能体账号授予仓库的写入权限 |
| `The GitHub Source names no repository.` | 为 GitHub 卡设置仓库，`owner/name` |
| 工单失败并报错 `The prepare command failed: …` | 输出会指出原因，例如克隆路径错误；修正命令后重试工单 |
| `git does not read the github.com credential configuration dsh-superagent writes` | 安装 git 2.32 或更高版本 |
| 工单失败并报错 `The git configuration of the repository in … sets …` | 从克隆的 `.git/config` 中移除指出的凭据设置或 `http.*.extraheader` 设置 |
| `… was not written by dsh-superagent` | 将指定文件从 `<stateDir>/worker-bin` 或 `<stateDir>/worker-gitconfig` 中移出，或选择另一个 `stateDir` |
| `The bot lark-cli allows user identities` | 将飞书来源指向仅限机器人身份的配置，具体见上文“飞书机器人” |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | 检查配置中的应用 ID 和密钥 |
| `The Feishu bot is not a member of the chat.` | 在聊天室设置中将机器人添加到聊天室；下一次尝试成功 |
| `status` 退出码为 2 | 部分组件报告错误，重启无法修复：`errors` 列出每个部分的名称，如管理 API 所列，附带详细信息；每个部分在恢复正常后会自行清除该条目 |
| `status` 退出码为 3 | 配置等待中：`setup` 说明缺少什么，概览链接指向可修复的设置 |
| `status` 退出码为 1 | 服务未运行、存在两个实例、无响应，或运行时报告错误；输出和最新日志会说明具体原因 |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | 命令行工具未打印原因而失败；请以操作员身份手动运行指定程序以查看其自身消息 |
| 控制面板显示 dsh-superagent 无响应 | 该服务正在重启，或因配置问题未启动；DeepSeek Harness 日志会说明原因 |
| `dsh-superagent configuration has keys it does not use` (log) | 删除指定的键；消息中说明了每个值当前的位置 |
| 日志显示插件与当前运行的 dsh 不兼容 | 安装一个位于 `engines.dsh` 范围内的 DeepSeek Harness 版本 |
| DeepSeek Harness 升级后面板显示 "Failed to load plugins" | 重启正在运行的实例 |
| 在提及之后没有任何反应 | 检查作者是否在来源的允许列表中，来源是否已开启，且处理未暂停。在 GitHub 中，通过编辑问题正文添加的提及不会被接收；应在评论中提及智能体 |
