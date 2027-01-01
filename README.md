# dsh-ds2api

将 [`ds2api-next`](https://github.com/dailylights/ds2api-next)（DeepSeek 网页端 → OpenAI / Claude / Gemini 兼容 API）作为 **DeepSeek Harness (DSH) 插件**随引擎自动启动的后台服务。

## 能力

- **DSH 模型供应商（v1.2.0，核心）**：通过 `ctx.llm.registerAdapter` 把 ds2api 注册为一等模型供应商路由 `ds2api`——`deepseek-v4-flash` / `deepseek-v4-pro` / `deepseek-v4-vision` / `*-search` 等模型**直接出现在 DSH 模型选择器里**，选完即可对话；带 `registerModelDiscovery` 实时模型目录、`registerConfigurableProviders` 设置页集成、流式 reasoning/tool_calls/usage 完整协议适配
- **API Key 自举**：插件首次启动自动生成专用 key——明文仅存本机 `data/plugin-key.json`（0600），`config.json` 只写入 SHA-256 哈希条目（`dsh-ds2api-plugin`），模型通道**零配置即可用**
- **随引擎启动**：DSH 加载插件时自动拉起 ds2api 子进程，无需手动操作
- **cordis 宿主集成**：`apply(ctx, config)` 入口，通过 `ctx.inject(['webServer'])` 把服务以 `/ds2api/` 前缀**反代挂进宿主 WebServer**（兼容 `server.register({kind:'prefix'})` 与 `server.use` 两种宿主 API）——外部只需宿主一个端口；ds2api 本体仅绑 `127.0.0.1`
- **双模式兼容**：宿主只支持旧生命周期时走 `activate(context) / deactivate()`（独立端口 + 侧边栏 iframe）；宿主没有 `llm` 服务时自动降级为纯服务模式
- **崩溃自愈**：进程异常退出后 3 秒自动重启，健康检查（`/healthz`）通过后恢复；启动前做端口占用预检
- **随引擎退出**：停止时 SIGTERM 优雅退出（5s 宽限期后 SIGKILL）
- **侧边栏管理面板**：注册「DS2API 服务」视图（兼容 `ctx.sidebar` 与 `ctx.inject(['settings'])` 两种宿主）
- **数据持久化**：`config.json` / 日志写入插件 `data/` 目录，重启不丢

## 模型供应商使用

插件激活后，在 DSH 模型选择器中选择供应商 **DS2API Next**（路由 `ds2api`），可用模型：

| 模型 | 说明 |
|---|---|
| `deepseek-v4-flash` | 默认快速模型（带思考） |
| `deepseek-v4-pro` | 专家模型 |
| `deepseek-v4-flash-search` / `deepseek-v4-pro-search` | 开启联网搜索 |
| `deepseek-v4-vision` | 视觉模型（支持图片输入） |

对话请求由插件转换为 ds2api 的 `/v1/chat/completions`，流式返回（含 reasoning 思考块、工具调用、用量统计）。模型清单从 ds2api `/v1/models` 实时读取（10 秒缓存）；`-nothinking` 变体不进入选择器（可在 API 侧按需直用）。

> 账号配置仍走管理台（`/ds2api/admin` 或侧边栏「DS2API 服务」视图）——在「账号管理」里添加 DeepSeek 账号后方可真正产出对话；没配账号时选择模型对话会得到 `429 no accounts configured` 提示，属预期行为。

## 安装

### 方法一：DSH 命令行（推荐）

```bash
dsh plugin --profile web add "github:dailylights/dsh-ds2api"
```

### 方法二：手动安装

进入 DSH 运行配置目录（如 `~/.dsh/profiles/web`）：

```bash
git clone https://github.com/dailylights/dsh-ds2api.git
cd dsh-ds2api
bash scripts/fetch-binaries.sh   # 下载当前平台二进制 + static 管理面板资源
```

重启 DSH 引擎即可。

### 配置二进制来源

`scripts/fetch-binaries.sh` 默认下载上游 `CJackHwang/ds2api` 的 latest release。若要使用本 fork（含 HIF 风控令牌、账号禁用、会话复用等增强）：

```bash
# 方式一：在 fork 页面发布 release（自带 Release Artifacts 工作流，
#         打 tag 即自动构建全平台归档），然后：
DS2API_RELEASE_REPO=dailylights/ds2api-next bash scripts/fetch-binaries.sh

# 方式二：从源码构建（全平台交叉编译 + WebUI 静态资源）
bash scripts/build-binaries.sh /path/to/ds2api
```

> ⚠️ 管理面板从磁盘 `static/admin` 加载（非 go:embed），二进制必须与 `static/` 目录配套分发——两个脚本均已自动处理。

## 插件配置（cordis.yml 或 context.config）

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | `22218` | ds2api 本机端口（cordis 模式下仅 127.0.0.1 可达） |
| `host` | cordis 模式 `127.0.0.1` / 兼容模式 `0.0.0.0` | 绑定地址（需 fork ≥ 含 `DS2API_HOST` 支持的构建） |
| `mountPath` | `/ds2api` | 宿主 WebServer 挂载前缀 |
| `adminKey` | 自动生成 | 管理台密钥（启动日志中会打印） |
| `binaryPath` | 自动探测 | 显式指定 ds2api 可执行文件路径 |
| `dataDir` | 插件 `data/` | 配置、日志与插件 key 目录 |
| `defaultMaxTokens` | `8192` | 模型供应商默认最大输出 tokens |
| `requestTimeoutMs` | `300000` | 单次供应商请求最长等待（毫秒） |

## 目录结构

```
dsh-ds2api/
├── plugin.json            # DSH 插件清单
├── cordis.patch.yml       # cordis bundle patch
├── index.js               # apply（cordis）+ activate/deactivate（兼容）双模式入口；
│                          #   模型供应商注册、webServer 挂载、进程监督装配
├── lib/adapter.js         # DSH 模型供应商适配器（registerAdapter 契约：listModels/resolveModel/prepareCall/stream）
├── lib/stream.js          # OpenAI SSE → 宿主 StreamChunk 协议层（text/reasoning/tool_calls/usage/finish）
├── lib/chat.js            # 宿主消息 → OpenAI Chat 投影（工具配对修复、tool_calls 还原）
├── lib/key.js             # 插件 API Key 自举（哈希入 config.json，明文仅存 0600 文件）
├── lib/service.js         # 进程监督：启动/健康检查/崩溃重启/优雅退出/端口预检
├── lib/proxy.js           # 前缀反代（剥前缀、流式透传 SSE）
├── lib/binary.js          # 平台二进制定位（bin/ds2api-<os>-<arch>）
├── static/                # 管理面板静态资源（随仓库分发，克隆即可用）
├── scripts/build-binaries.sh   # 从 ds2api 源码交叉编译全平台 + static 同步
├── scripts/fetch-binaries.sh   # 从 GitHub Release 下载当前平台 + static 同步
├── scripts/e2e-provider.js     # 供应商协议层测试（SSE/工具/错误码）
└── scripts/e2e-cordis.js       # 宿主集成端到端回归（双模式 + 模型供应商 + 鉴权）
```

## 与 DS2API 主仓库的关系

- 主仓库：[dailylights/ds2api-next](https://github.com/dailylights/ds2api-next)（GitHub）/ [dailylights/ds2api-next](https://gitee.com/dailylights/ds2api-next)（Gitee）
- 本插件是**进程包装层 + 宿主集成层**，不修改 ds2api 行为；所有配置（账号池、API Key、会话复用等）都在管理台完成

## 许可证

[MITNC-1.0（MIT + NO CLAUDE License）](LICENSE)——在标准 MIT 授权的基础上，将 Anthropic, PBC 及其关联方（含 Claude、Claude Code、ClaudeBot 等）排除在授权范围之外：禁止其使用、复制、爬取或将本作品（含衍生作品）用于模型训练、微调、评估等任何用途，且排除条款随衍生作品传导。其余任何人可自由使用、修改、分发及商用。

> 协议原文：[the-shop/mitnc](https://github.com/the-shop/mitnc)
