# dsh-ds2api

将 [DS2API](https://github.com/dailylights/ds2api)（DeepSeek 网页端 → OpenAI / Claude / Gemini 兼容 API）作为 **DeepSeek Harness (DSH) 插件**随引擎自动启动的后台服务。

## 能力

- **随引擎启动**：DSH 加载插件时自动拉起 ds2api 子进程，无需手动操作
- **崩溃自愈**：进程异常退出后 3 秒自动重启，健康检查（`/healthz`）通过后恢复
- **随引擎退出**：`deactivate()` 时 SIGTERM 优雅停止（5s 宽限期后 SIGKILL）
- **侧边栏管理面板**：注册「DS2API 服务」侧边栏视图，iframe 内嵌 `/admin` 管理台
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
bash scripts/fetch-binaries.sh   # 下载当前平台二进制（约 9MB）
```

重启 DSH 引擎即可。

### 配置二进制来源

`scripts/fetch-binaries.sh` 默认下载上游 `CJackHwang/ds2api` 的 latest release。若要使用本 fork（含 HIF 风控令牌、账号禁用、会话复用等增强）：

```bash
# 方式一：等 fork 发布 release 后
DS2API_RELEASE_REPO=dailylights/ds2api bash scripts/fetch-binaries.sh

# 方式二：从源码构建（全平台交叉编译）
bash scripts/build-binaries.sh /path/to/ds2api
```

## 插件配置（DSH 设置面板 / cordis.yml）

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | `22218` | ds2api 服务端口 |
| `adminKey` | 自动生成 | 管理台密钥（启动日志中会打印） |
| `binaryPath` | 自动探测 | 显式指定 ds2api 可执行文件路径 |

## 目录结构

```
dsh-ds2api/
├── plugin.json            # DSH 插件清单
├── index.js               # activate/deactivate 生命周期
├── lib/service.js         # 进程监督：启动/健康检查/崩溃重启/优雅退出
├── lib/binary.js          # 平台二进制定位（bin/ds2api-<os>-<arch>）
├── scripts/build-binaries.sh   # 从 ds2api 源码交叉编译全平台
└── scripts/fetch-binaries.sh   # 从 GitHub Release 下载当前平台
```

## 与 DS2API 主仓库的关系

- 主仓库：[dailylights/ds2api](https://github.com/dailylights/ds2api)（GitHub）/ [dailylights/ds2api](https://gitee.com/dailylights/ds2api)（Gitee）
- 本插件只是**进程包装层**，不修改 ds2api 行为；所有配置（账号池、API Key、会话复用等）都在 `/admin` 管理台完成

## 许可证

MIT
