# Docker 本地试用

部署面向 macOS 上的 Docker Desktop。Ollama 需能通过容器内的 `host.docker.internal:11434` 访问，并已安装 `gemma4:26b`。从项目根目录执行以下命令。

首次部署时，复制示例文件，再填写目标 GitHub 仓库、对该仓库有写权限的机器人账号，以及唯一可向机器人分配任务的 GitHub 用户名。

```sh
cp -n deploy/.env.example deploy/.env
```

构建基础镜像和运行镜像，再启动服务。具名卷保存配置、会话和机器人登录状态，重复执行时会复用该卷。已有试用环境使用新版脚本时，也需要重建运行镜像并重新创建容器，使账号参数生效。

```sh
docker build -f deploy/superagent.Dockerfile -t super-agent-lab/superagent:trial .
docker volume create superagent-trial-home
docker compose -f deploy/compose.yaml up -d --build
sh deploy/finish-setup.sh
```

首次登录时，使用机器人账号完成 GitHub CLI 显示的设备授权。执行 `python3 deploy/open-panel.py` 可在本机打开控制台。服务绑定在 `127.0.0.1:3082`，默认以观察模式运行，合并操作交给人工处理。
