# 翼龙：统一部署 OpenCode 原生 Telegram Bot

这一部署包将 nodejs-sshx 的探针、终端和网络组件，与 docker-opencode 的原生 TG 插件整合到同一个 Node.js 启动入口。OpenCode、SDK 和插件由程序安装；模型配置、会话、工作区和 TG state 使用同一个持久化目录。所有进程使用翼龙当前运行用户，路径由服务器根目录解析。

## 部署

1. 使用 Node.js 22 或更新的容器镜像。上传并在服务器根目录解压完整部署包，保留现有 `application.properties`。包内需要 `integrations/opencode/` 整个目录。
2. 打开包内的 `index.html`，在「运行设置 → OpenCode 原生 Telegram Bot」勾选启用，填写 Bot token、自己的数字用户 ID、模型 API 地址、API key 和模型 ID。模型 API 使用 OpenAI 兼容格式，地址应包含供应商要求的 `/v1` 等前缀。
3. 将页面生成的整行 `install=` 配置复制到 `application.properties`。TG 凭据和模型 key 也可放在面板的私密环境变量中；配置文件中的非空值优先。
4. 面板 Startup command 填 `npm install && node index.js`，重启。首次安装需要访问 npm 和供应商依赖源，后续同版本复用已安装文件。
5. 给 Bot 发 `/status`、`/new`，再发一个任务。OpenCode 启动后会自动触发插件初始化，无需先访问网页。

也可以直接填写普通配置；不要把占位内容当作实际凭据：

```properties
oc-enable=true
tg-token=你的BotToken
tg-users=你的数字用户ID
oc-base-url=https://你的模型服务/v1
oc-api-key=你的模型APIkey
oc-model=供应商支持的模型ID
oc-data-dir=.opencode-panel
oc-port=4097
```

自带运行时默认只监听 `127.0.0.1:4097`。TG 使用长轮询，无需公网入站端口。已有网络组件的端口应与 OpenCode 分开。若需要网页，可以设置 `oc-mode=web`、`oc-host` 并通过已配置的端口或隧道访问。

## 配置和数据

| 参数 | 环境变量 | 用途 |
|---|---|---|
| `oc-enable` | `OPENCODE_ENABLE` | `true` 启用；部署模板默认关闭，填好配置后开启 |
| `tg-token` | `TELEGRAM_BOT_TOKEN` | BotFather token |
| `tg-users` | `TELEGRAM_USER_IDS` | 允许操作的数字用户 ID，逗号分隔 |
| `tg-chats` | `TELEGRAM_CHAT_IDS` | 允许的群组 ID；私聊可留空 |
| `oc-base-url` | `OPENCODE_BASE_URL` | OpenAI 兼容模型 API 基础地址 |
| `oc-api-key` | `OPENCODE_API_KEY` | 模型 API key；本地无鉴权服务可填其接受的占位值 |
| `oc-model` | `OPENCODE_MODEL` | 模型 ID，自动注册为 `panel/模型ID` |
| `oc-data-dir` | `OPENCODE_DATA_DIR` | 默认服务器根目录下 `.opencode-panel` |
| `oc-port` | `OPENCODE_PORT` | 默认 4097 |
| `oc-mode` | `OPENCODE_MODE` | 默认 `serve`，也支持 `web` |
| `oc-host` | `OPENCODE_HOST` | 默认 `127.0.0.1` |

默认数据树如下；重启复用，备份整个 `.opencode-panel/` 即可保存工作区与 OpenCode 数据：

```text
.opencode-panel/
├── runtime/                         # 固定版本 OpenCode，由 npm 安装
├── workspace/                       # Bot 控制的项目工作区
└── home/
    ├── .config/opencode/
    │   ├── panel.json               # 自动生成模型配置；key 使用环境变量引用
    │   ├── plugins/telegram.js      # 原生插件入口
    │   └── telegram/                # 随包携带的插件代码
    ├── .local/share/opencode/       # 原生会话数据库、认证及工具输出
    ├── .local/state/opencode/telegram/ # TG 会话映射、游标及按钮状态
    └── .cache/                      # 依赖缓存
```

现有 `/home/container/.local/bin/opencode`、登录用户的 `.profile`、Komari 的 HOME、`tg-watchdog.sh` 和 `oc-supervisor.sh` 都不会参与这套安装。旧数据保留在原位置；这个新工作区从空配置开始。部署后使用同一个 Bot 时应只运行这套入口，旧 Python bridge 或手工 watchdog 不应同时启动。

## 使用和验证

TG 直接使用 OpenCode 的真实会话、模型、工具、权限、MCP、压缩和 Agent。可用 `/new`、`/sessions`、`/status`、`/history`、`/model`、`/shell`、`/files`、`/get`、`/pending` 等命令；模型发起的 Bash 工具默认需要在 TG 按钮中确认。完整功能见 [原生插件文档](https://github.com/zv201413/docker-opencode/blob/main/docs/telegram.md)。

终端使用相同运行时和模型配置，无需修改 PATH：

```bash
npm run opencode -- --version
npm run opencode
```

不带参数的 CLI 默认 attach 到同一个运行中的 OpenCode 服务，让 TUI 和 TG 使用同一事件流及真实会话。显式 CLI 命令使用同一工作区和模型配置，并关闭该 CLI 进程的 TG 接入，避免重复轮询。日志位于 `FILE_PATH/opencode.log`，默认 `.npm/opencode.log`，沿用原项目的日志大小上限。正常停止会终止整个 OpenCode 进程组；异常退出后自动重试。首次安装错误、配置缺失或依赖下载失败会明确记录；依赖安装中断后自动重试，不会启动旧后端。

## 维护和验收

插件源保留在 sibling `docker-opencode` 项目。维护者执行 `npm run sync:opencode` 将原生插件和启动器同步到 root / Altare 的 `integrations/opencode/`，记录版本及 SHA256；执行 `npm run build:deploy` 或 `python3 scripts/build-deploy.py --profile altare` 生成完整包。云服务器不需要下载这两个 Git 仓库。

```bash
npm test
npm run test:opencode
```

后者在全新临时目录中自动安装真实 OpenCode，用本地模拟 Telegram / 模型 API 验证创建会话、模型密钥注入、回复、Bash 执行确认、追问及重启后绑定恢复，不使用真实 Bot 或付费模型。
