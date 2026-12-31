# dsh-ds2api

将 [`ds2api-next`](https://github.com/dailylights/ds2api-next)（DeepSeek 网页端 → OpenAI / Claude / Gemini 兼容 API）作为 **DeepSeek Harness (DSH) 插件**随引擎自动启动的后台服务。

## 能力

- **随引擎启动**：DSH 加载插件时自动拉起 ds2api 子进程，无需手动操作
- **cordis 宿主集成（v1.1.0）**：`apply(ctx, config)` 入口，通过 `ctx.inject(['webServer'])` 把服务以 `/ds2api/` 前缀**反代挂进宿主 WebServer**——外部只需宿主一个端口，API（`/ds2api/v1/...`）与管理台（`/ds2api/admin`）统一走宿主；ds2api 本体仅绑 `127.0.0.1` 不对外暴露
- **双模式兼容**：宿主只支持旧生命周期时走 `activate(context) / deactivate()`（独立端口 + 侧边栏 iframe）
- **崩溃自愈**：进程异常退出后 3 秒自动重启，健康检查（`/healthz`）通过后恢复；启动前做端口占用预检
- **随引擎退出**：停止时 SIGTERM 优雅退出（5s 宽限期后 SIGKILL）
- **侧边栏管理面板**：注册「DS2API 服务」视图（兼容 `ctx.sidebar` 与 `ctx.inject(['settings'])` 两种宿主）
- **数据持久化**：`config.json` / 日志写入插件 `data/` 目录，重启不丢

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
| `dataDir` | 插件 `data/` | 配置与日志目录 |

## 目录结构

```
dsh-ds2api/
├── plugin.json            # DSH 插件清单
├── cordis.patch.yml       # cordis bundle patch
├── index.js               # apply（cordis）+ activate/deactivate（兼容）双模式入口
├── lib/service.js         # 进程监督：启动/健康检查/崩溃重启/优雅退出/端口预检
├── lib/proxy.js           # 前缀反代（剥前缀、流式透传 SSE）
├── lib/binary.js          # 平台二进制定位（bin/ds2api-<os>-<arch>）
├── static/                # 管理面板静态资源（随仓库分发，克隆即可用）
├── scripts/build-binaries.sh   # 从 ds2api 源码交叉编译全平台 + static 同步
├── scripts/fetch-binaries.sh   # 从 GitHub Release 下载当前平台 + static 同步
└── scripts/e2e-cordis.js       # 双模式端到端回归测试
```

## 与 DS2API 主仓库的关系

- 主仓库：[dailylights/ds2api-next](https://github.com/dailylights/ds2api-next)（GitHub）/ [dailylights/ds2api-next](https://gitee.com/dailylights/ds2api-next)（Gitee）
- 本插件是**进程包装层 + 宿主集成层**，不修改 ds2api 行为；所有配置（账号池、API Key、会话复用等）都在管理台完成

## 许可证

[MITNC-1.0（MIT + NO CLAUDE License）](LICENSE)——在标准 MIT 授权的基础上，将 Anthropic, PBC 及其关联方（含 Claude、Claude Code、ClaudeBot 等）排除在授权范围之外：禁止其使用、复制、爬取或将本作品（含衍生作品）用于模型训练、微调、评估等任何用途，且排除条款随衍生作品传导。其余任何人可自由使用、修改、分发及商用。

> 协议原文：[the-shop/mitnc](https://github.com/the-shop/mitnc)
