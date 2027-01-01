# dsh-ds2api

将 [`ds2api-next`](https://github.com/dailylights/ds2api-next)（DeepSeek 网页端 → OpenAI / Claude / Gemini 兼容 API）作为 **DeepSeek Harness (DSH) 插件**随引擎自动启动的后台服务。

## 能力

- **DSH 模型供应商（核心）**：通过 `ctx.llm.registerAdapter` 把 ds2api 注册为一等模型供应商路由 `ds2api`——`deepseek-v4-flash` / `deepseek-v4-pro` / `deepseek-v4-vision` / `*-search` 等模型**直接出现在 DSH 模型选择器里**，选完即可对话；带 `registerModelDiscovery` 实时模型目录、`registerConfigurableProviders` 设置页集成、流式 reasoning/tool_calls/usage 完整协议适配
- **宿主凭据自动注入（v1.3.0）**：插件首次启动把自举 key 自动写入 DSH 凭据体系（凭据名 **`DS2API_API_KEY`**），装完即用；解析优先级 **宿主凭据 → 环境变量 `DS2API_API_KEY` → 插件自举 key**；监听 `credentials/reference-updated`，在设置页改 key 会自动同步 `config.json` 并重启服务使其生效
- **API Key 自举**：未配置任何凭据时，首次启动自动生成专用 key——明文仅存本机 `data/plugin-key.json`（0600），`config.json` 只写入 SHA-256 哈希条目（`dsh-ds2api-plugin`）；生效 key 为外部凭据时改用 `dsh-ds2api-credential` 条目并移除自举条目（旧 key 立即失效）
- **原生 React 面板（v1.3.0）**：`lib/client.js` 以宿主 web 客户端模块形态注册 `sidebar.panellist` / `main` / `plugins.bundle.config` 三个 slot——**不再是 iframe 外壳**；配色全部走宿主主题 token（`--dsw-alias-*`），亮/暗色自动跟随；页签：**状态**（服务/凭据/用量 + 自定义 key 管理）、**模型**、**账号**（启用/禁用开关）、**设置**、**完整管理台**（同源嵌入 ds2api 自带 SPA + color-scheme 同步）
- **面板数据隔离**：浏览器只访问宿主同源 `POST /api/ds2api/`（sameOrigin 校验），由宿主端用 `adminKey` 代理访问 ds2api 管理端——adminKey 永不下发到前端
- **cordis 严格注入兼容（v1.3.1）**：所有宿主服务（`llm` / `webServer` / `settings` / `credentials` / `sidebar`）均经 `ctx.get()` 或 `ctx.inject([...])` 作用域安全获取——修复 dsh-app 手机端 `cannot get property "llm" without inject` 导致模型供应商未注册的问题
- **管理台 `/admin` 直通（v1.3.2）**：ds2api 管理前端把 `/admin/...` 绝对路径写死在静态资源引用、接口调用与 React Router basename 中，`/ds2api/admin` 子路径下资源会 404 白屏。现在宿主根 `/admin` 原样直通到 ds2api 管理台（资源/接口/路由完全自洽），旧地址 `/ds2api/admin*` 自动 `302` 到 `/admin*`；同时修复真实 cordis 下 `this` 未绑定导致插件 entry 未激活的 `this.registerSidebar is not a function` 错误
- **网页登录自动抓取（v1.4.0）**：插件把 `/login`、`/cd`、`/api/v0` 最小同源前缀挂进宿主 WebServer，管理台「网页登录」及原生面板「账号 → 网页登录」可直接在手机/桌面浏览器打开 DeepSeek 官方登录页，用户按正常流程完成登录（含短信/图形二次验证与 WAF 挑战）后，自动抓取 `token` + `cookies` + `deviceId` 并写入账号池，无需手工复制；密码只在你与 DeepSeek 之间传输
- **WAF 429 自动化（v1.4.3，配套内核 v4.8.2）**：
  - **书签一键回传（零粘贴）**：降级页签发一次性 `state` 并生成可保存的书签脚本；你在自己的浏览器（手机网络）登录 DeepSeek 后点一下书签，自动读取 token 与 Cookie 回传本机入库，彻底绕开服务器出口 WAF
  - **多出口自动故障切换**：`DS2API_LOGIN_PROXY` 支持逗号/分号分隔多个代理（末尾隐含直连兜底），检测到 429 / `server: CW` 自动切换下一个出口并重试，被拦出口进入冷却
  - **出口诊断与登录态过期检测**：原生面板「账号」页新增「出口诊断」「检测登录态」按钮与过期提醒
- **书签入口直达面板（v1.4.5）**：
  - 宿主反代显式挂载 `/login/fallback`（解决部分宿主只放行精确路径导致 `127.0.0.1:22118/login/fallback` 报 `ERR_CONNECTION_REFUSED`）
  - 原生面板「网页登录」弹窗头部常驻「复制一键回传书签」按钮，直接签发一次性 state 并生成指向 ds2api 本机端口的 `javascript:` 书签代码（含复制按钮与操作步骤），**无需打开降级页也能完成回传**
- **登录页「网络异常」修复（v1.4.4，配套内核 v4.8.4）**：
  - 采集脚本依据官方 `__appKit_userInfo`（游客态 `{id:null}`）做本地身份门控，游客态**零 `/api/v0/users/me` 请求**，不再与登录流程争抢出口触发 WAF；WAF 429 走 60 秒退避
  - `/api/v0/*` 遭 WAF 拦截返回明确 429 JSON（而非 HTTP 200 降级 HTML，后者会让官方登录页只弹「网络异常，请检查你的网络状况」）；出口诊断同时探测 HTML 与登录 API
  - 打开网页登录弹窗时自动诊断，出口受限时直接展示书签一键回传引导页（新增 `/login/fallback`），避免误判为用户手机网络故障
- **网页登录实测修复（v1.4.3，配套内核 v4.8.3）**：
  - **弹窗闪退根因**：DeepSeek 官方前端在未登录时也会向 `localStorage` 预写匿名（游客）token，旧采集脚本抓到就上报——登录弹窗因此「没看到登录页就自动关闭」，账号池混入无效 token（绿色但对话 401）
  - 现在采集脚本对候选 token 先做 `/api/v0/users/me` 预校验，只有解析出真实用户才入库；未登录时页面标题显示「当前为未登录状态」并继续等待，弹窗不再闪退
  - **「刷新 token」变红根因**：网页登录抓取的账号没有密码，旧逻辑强制密码重登必然失败并标红；现在对无密码账号直接用现有登录态创建会话校验，token 过期时提示「请通过网页登录重新抓取」且不再破坏已存 token
- **实测缺陷修复（v1.4.1）**：
  - 进程监督：首次启动写 `data/ds2api.pid` 并以 detached 进程组运行；宿主被 SIGKILL 后残留子进程仍健康时新实例**直接复用**（不再报「端口已被占用」），停止/重启时按 pidfile 精确回收孤儿
  - WAF 429 降级：出口 IP 被 `chat.deepseek.com` WAF 拦截（429 `server: CW`）时，`/login` 返回同源引导页（打开官方登录页 + 粘贴 token/Cookie 自动解析导入），并支持 `DS2API_LOGIN_PROXY` 自定义出口代理（v1.4.3 进一步提供书签一键回传与多出口切换）
  - 二进制一致性：打包前校验所有平台二进制 `vcs.revision` 与源码 HEAD 一致且 `vcs.modified=false`；不再发出落后提交的构建
  - 命名空间收敛：不再抢注 `/static`、`/manifest.json`、`/favicon.ico`；可通过 `mountRootLogin:false` 关闭 `/login`、`/sign_in`、`/cd`、`/api/v0` 根挂载；面板检测磁盘版本与运行版本不一致时提示重启宿主

- **随引擎启动**：DSH 加载插件时自动拉起 ds2api 子进程，无需手动操作
- **cordis 宿主集成**：`apply(ctx, config)` 入口，通过 `ctx.inject(['webServer'])` 把服务以 `/ds2api/` 前缀**反代挂进宿主 WebServer**（兼容 `server.register({kind:'prefix'})` 与 `server.use` 两种宿主 API）——外部只需宿主一个端口；ds2api 本体仅绑 `127.0.0.1`
- **双模式兼容**：宿主只支持旧生命周期时走 `activate(context) / deactivate()`（独立端口 + 旧式侧边栏 iframe 兜底）；宿主没有 `llm` 服务时自动降级为纯服务模式；宿主没有 `credentials` 服务时回退到环境变量/自举 key
- **崩溃自愈**：进程异常退出后 3 秒自动重启，健康检查（`/healthz`）通过后恢复；启动前做端口占用预检
- **随引擎退出**：停止时 SIGTERM 优雅退出（5s 宽限期后 SIGKILL）
- **数据持久化**：`config.json` / `settings.json` / 日志写入插件 `data/` 目录（`settings.json` 与 `plugin-key.json` 权限 0600），重启不丢

## 模型供应商使用

插件激活后，在 DSH 模型选择器中选择供应商 **DS2API Next**（路由 `ds2api`），可用模型：

| 模型 | 说明 |
|---|---|
| `deepseek-v4-flash` | 默认快速模型（带思考） |
| `deepseek-v4-pro` | 专家模型 |
| `deepseek-v4-flash-search` / `deepseek-v4-pro-search` | 开启联网搜索 |
| `deepseek-v4-vision` | 视觉模型（支持图片输入） |

对话请求由插件转换为 ds2api 的 `/v1/chat/completions`，流式返回（含 reasoning 思考块、工具调用、用量统计）。模型清单从 ds2api `/v1/models` 实时读取（10 秒缓存）；`-nothinking` 变体不进入选择器（可在 API 侧按需直用）。

> 账号配置推荐点击管理台「**网页登录**」（同源 `/login`，完成官方登录与二次验证后自动抓取 token/cookies 入池），也可在「账号管理」里用账号密码或手工 token 添加；没配账号时选择模型对话会得到 `429 no accounts configured` 提示，属预期行为。原生面板「账号」页签提供网页登录入口与启用/禁用开关。

## 原生面板

侧边栏点击 **DS2API** 图标进入主面板（设置 → 插件页也有入口卡片）：

| 页签 | 内容 |
|---|---|
| **状态** | 服务运行状态/端口/PID/宿主反代状态、模型通道密钥（来源=宿主凭据/环境变量/插件自举、掩码显示、自动注入标记）、用量统计（请求数/错误数/平均延迟/运行时长）、自定义 key 保存/清除 |
| **模型** | 当前注册进 DSH 模型选择器的模型清单（ID、上下文窗口、能力徽标） |
| **账号** | DeepSeek 账号列表 + 启用/禁用开关（即时生效），附管理台入口提示 |
| **设置** | 单次输出上限（`defaultMaxTokens`）、请求超时（`requestTimeoutMs`）——即时生效并落盘 `data/settings.json` |
| **完整管理台** | 同源嵌入 ds2api 管理台（主题 color-scheme 同步），支持新窗口打开；添加账号、Cookie、代理、API Key 等完整功能在此完成 |

**key 管理语义**：

- 首次启动：生成自举 key → 写入宿主凭据 `DS2API_API_KEY` → 模型通道零配置可用
- 面板保存自定义 key：写入宿主凭据 → `config.json` 切换为 `dsh-ds2api-credential` 哈希 → 重启服务 → 旧 key 立即失效
- 清除自定义 key：从宿主凭据移除 → 回退自举 key → 重启服务
- 在 DSH 设置/环境里直接改 `DS2API_API_KEY`：插件监听变更事件自动同步并重启服务

> 如果 `config.json` 里手工配置了 `admin_password_hash`（管理台独立密码），插件 `adminKey` 将无法访问管理端：原生面板的状态/账号/用量会提示到完整管理台登录，不影响模型通道与 key 管理。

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

> ⚠️ 升级插件代码后**必须重启 DSH 宿主**（无 HMR），否则旧 supervisor 仍占用端口且新路由不会挂载；面板检测到运行版本落后于磁盘版本时会给出黄色提示。

重启 DSH 引擎即可。

### 方法三：离线完整包（无需联网拉二进制）

仓库 `dist/` 目录随仓库提交了完整打包版 `dsh-ds2api-1.4.5.zip`（约 44MB，内含**全平台** ds2api 二进制、`static/` 管理台资源、全部代码与脚本），解压即可用：

```bash
cd ~/.dsh/profiles/web          # DSH profile 目录（如 ~/.dsh/profiles/web）
unzip /path/to/dsh-ds2api-1.4.5.zip   # 解压出 dsh-ds2api/ 目录
# 重启 DSH 引擎
```

- 压缩包内顶层目录就是 `dsh-ds2api/`，解压后与「方法二 git clone」的目录结构完全一致，仍可后续 `git pull` 升级
- 不依赖外网下载 release，适合内网/离线环境
- 重新生成：`bash scripts/package-plugin.sh`（产物在 `dist/`，同时写入 `dist/SHA256SUMS`）
- 校验：`cd dist && sha256sum -c SHA256SUMS`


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
| `mountRootLogin` | `true` | 是否在宿主根挂 `/login`、`/sign_in`、`/cd`、`/api/v0` 同源登录路由；宿主命名空间冲突时设 `false`（独立端口仍可用） |
| `adminKey` | 自动生成 | 管理台密钥（启动日志中会打印；不下发前端） |
| `binaryPath` | 自动探测 | 显式指定 ds2api 可执行文件路径 |
| `dataDir` | 插件 `data/` | 配置、日志、插件 key 与设置目录 |
| `defaultMaxTokens` | `8192` | 模型供应商默认最大输出 tokens（可被面板设置覆盖） |
| `requestTimeoutMs` | `300000` | 单次供应商请求最长等待（毫秒，可被面板设置覆盖） |

环境变量：

| 变量 | 说明 |
|---|---|
| `DS2API_API_KEY` | 模型通道 API key（优先级低于宿主凭据、高于自举 key；与宿主凭据同名） |
| `DS2API_PORT` | 未配置 `port` 时的端口回退 |
| `DS2API_LOGIN_PROXY` | 空 | `/login` 同源反代的出口代理，支持逗号/分号分隔多个（如 `http://127.0.0.1:7890,http://127.0.0.1:7891`），末尾隐含直连；429/CW 自动切换下一个出口 |
| `DS2API_LOGIN_PROXY_COOLDOWN` | `300` | 被 WAF 拦截出口的冷却秒数 |
| `DS2API_LOGIN_VERIFY` | `true` | 捕获 token 时是否调用上游 `/api/v0/users/me` 校验 |

## 目录结构

```
dsh-ds2api/
├── plugin.json            # DSH 插件清单
├── package.json           # exports ./index.js + ./client，dsh.client 声明（web / immediately）
├── cordis.patch.yml       # cordis bundle patch
├── index.js               # apply（cordis）+ activate/deactivate（兼容）双模式入口；
│                          #   凭据解析注入、模型供应商注册、webServer 双前缀挂载、进程监督装配
├── lib/adapter.js         # DSH 模型供应商适配器（registerAdapter 契约：listModels/resolveModel/prepareCall/stream）
├── lib/stream.js          # OpenAI SSE → 宿主 StreamChunk 协议层（text/reasoning/tool_calls/usage/finish）
├── lib/chat.js            # 宿主消息 → OpenAI Chat 投影（工具配对修复、tool_calls 还原）
├── lib/key.js             # API Key 管理（自举 key + config.json 哈希条目精确对齐）
├── lib/credential.js      # 宿主凭据体系集成（DS2API_API_KEY 解析优先级 / 自动注入）
├── lib/settings.js        # 面板可调设置（data/settings.json，0600）
├── lib/panel.js           # 宿主端面板 API（/api/ds2api/：状态/模型/账号启停/设置/重启/key 管理，sameOrigin）
├── lib/client.js          # 浏览器端原生 React 面板（slots：sidebar.panellist / main / plugins.bundle.config）
├── lib/service.js         # 进程监督：pidfile/detached/健康复用/孤儿回收/崩溃重启/优雅退出
├── lib/proxy.js           # 前缀反代（剥前缀、流式透传 SSE）
├── lib/binary.js          # 平台二进制定位（bin/ds2api-<os>-<arch>）
├── static/                # 管理面板静态资源（含网页登录弹窗，随仓库分发，克隆即可用）
├── scripts/build-binaries.sh   # 从 ds2api 源码交叉编译全平台 + static 同步
├── scripts/fetch-binaries.sh   # 从 GitHub Release 下载当前平台 + static 同步
├── scripts/package-plugin.sh   # 打离线完整包（dist/dsh-ds2api-<version>.zip / .tar.gz）
├── scripts/e2e-provider.js     # 供应商协议层测试（SSE/工具/错误码）
├── scripts/e2e-client.js       # 原生面板单元测试（模块加载/slots/各页签渲染）
└── scripts/e2e-cordis.js       # 宿主集成端到端回归（凭据优先级 + 面板 API + 双模式）
```

## 与 DS2API 主仓库的关系

- 主仓库：[dailylights/ds2api-next](https://github.com/dailylights/ds2api-next)（GitHub）/ [dailylights/ds2api-next](https://gitee.com/dailylights/ds2api-next)（Gitee）
- 本插件是**进程包装层 + 宿主集成层**，不修改 ds2api 行为；所有配置（账号池、API Key、会话复用等）都在管理台完成

## 许可证

[MITNC-1.0（MIT + NO CLAUDE License）](LICENSE)——在标准 MIT 授权的基础上，将 Anthropic, PBC 及其关联方（含 Claude、Claude Code、ClaudeBot 等）排除在授权范围之外：禁止其使用、复制、爬取或将本作品（含衍生作品）用于模型训练、微调、评估等任何用途，且排除条款随衍生作品传导。其余任何人可自由使用、修改、分发及商用。

> 协议原文：[the-shop/mitnc](https://github.com/the-shop/mitnc)
