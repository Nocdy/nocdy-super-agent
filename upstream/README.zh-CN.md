# dsh-superagent

> **本项目是供参考的研究原型，并非 DeepSeek 官方产品。** 代码源自我们团队的日常开发工作，其中大部分工程实现由编程智能体完成。它仍处于研究阶段，尚未达到生产可用标准。代码可能存在缺陷，编码风格和工程实践也可能不一致。在自己的环境中使用前，请先审阅代码，并按实际情况调整。
>
> 为便于公开发布，我们对代码做了调整，因此本版本与团队内部版本以及《探索超级智能体设计：迈向更自主的智能体系统》（*Exploring Super-agent Design: Towards a More Autonomous Agent System*）一文描述的实现有所不同。文中的一些设计是未来的开发方向，当前原型尚未实现。

dsh-superagent 是一个面向单个 GitHub 仓库的主动式编程智能体，以 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 插件包的形式提供。它监听 GitHub 事件，也可以接收飞书消息。当有权限的人请求它工作时，它会创建工单，在自己的会话和目录中完成任务，再回到原对话答复，例如提交一个拉取请求。Web 面板会列出需要人工处理的事项。

它也体现了一种与智能体协作的方式：**尽可能少地占用人的注意力，尽可能多地提供价值。** 能代表整个团队行动的智能体，也可能浪费整个团队的注意力。因此，它只在收到请求或团队编写的规则允许时行动，也只在需要有人采取行动或可以用上结果时发言。[000 设计理念](docs/000-philosophy.zh-CN.md) 说明了这条原则及其对操作者的要求。

## 安装与配置

安装配置涉及多个步骤，可以请编程智能体和你一起完成。你可以这样对它说：

> 请阅读本仓库的 SETUP.zh-CN.md，和我一起安装并配置 dsh-superagent。

智能体会按[安装配置指南](SETUP.zh-CN.md)操作，每次只问一个简短的问题，再一次性列出完整计划。你确认后，它就会安装并配置各项组件。

## 文档

请按编号顺序阅读。每篇文档只依赖排在它之前的篇章。

- [000 设计理念](docs/000-philosophy.zh-CN.md)
- [001 领域模型](docs/001-domain.zh-CN.md)
- [002 授权](docs/002-authorization.zh-CN.md)
- [003 执行](docs/003-execution.zh-CN.md)
- [004 提示词](docs/004-prompts.zh-CN.md)
- [005 面板](docs/005-panel.zh-CN.md)
- [006 部署](docs/006-deployment.zh-CN.md)：手动安装、配置、升级及故障排除
- [007 架构](docs/007-architecture.zh-CN.md)
- [008 开发实践指南](docs/008-cookbook.zh-CN.md)：添加一个来源

## 开发

`pnpm check` 执行类型检查、测试和构建。

## 许可证

[MIT](LICENSE)
