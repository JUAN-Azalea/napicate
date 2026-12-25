# napicate

Lightweight NapCat (OneBot v11) bridge for [Pi Coding Agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — silent group listening, per-`(scene, user)` Bubblewrap sandboxes, recursive merged forwards, and on-demand vision/files.

**napicate** 是一个面向 Linux 宿主机部署的轻量级 QQ AI 桥接服务：通过 OneBot v11 反向 WebSocket 对接 NapCat，将 [Pi Coding Agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 接入私聊与群聊，同时用零守护进程的 **Bubblewrap (`bwrap`) + Path Jail** 为每个 `(场景, 用户)` 提供独立、可读写、可执行 bash/Python 的安全工作区。

---

## 核心特性

- **`(场景, 用户)` 1:1 彻底隔离**：
  - 私聊会话键 `private_<userId>` 对应 `<workspacesRoot>/users/u_<userId>/private/`；
  - 群聊会话键 `group_<groupId>_u_<userId>` 对应 `<workspacesRoot>/users/u_<userId>/g_<groupId>/`；
  - 不同群、私聊与不同用户之间会话上下文与文件工作区完全隔离，互不串群、互不阻塞并发。
- **零守护进程双层沙箱（`bwrap` + `path-jail`）**：
  - `read` / `write` / `edit` / `ls` 全部通过 `fs.realpath` 锁定在当前 `/workspace`，阻断 `../` 越界与外部符号链接逃逸；
  - 每条 `bash` 命令在瞬时 `/usr/bin/bwrap` 命名空间中执行（`--unshare-pid`、`--unshare-ipc`、`--unshare-uts`、`--unshare-net`、`--clearenv`、`--die-with-parent`），宿主机目录、API Key 与 OneBot Token 均不可见；
  - 显式禁用工作区内 extensions / skills / context files 加载，防止恶意文件向宿主进程注入代码；
  - `web_fetch` 内置 DNS 解析后 SSRF 拦截（阻断回环、RFC1918、CGNAT、链路本地、IPv6 私网与非 HTTP(S) 协议）。
- **按用户汇总磁盘配额**：
  - 即使单个用户在私聊与多个群拥有彼此隔离的子目录，磁盘配额仍统一按用户根目录 `users/u_<userId>/` 汇总计算（默认普通用户 `500 MB`，管理员 `5 GB`）。
- **群聊全量静默监听 + 游标增量同步（`N=50`）**：
  - 群内所有消息、机器人回复及 `notice.group_upload` 事件均静默持久化至 `<workspacesRoot>/group-history/g_<groupId>.json`（每群滚动保留最近 `500` 条，原子写入，重启不丢）；
  - 非触发消息零 OneBot API 调用、零下载、零 LLM 消耗；
  - 每个群会话维护独立游标 `group_cursor.json`：首次触发或 `/new` 后送入最近 `50` 条，后续仅增量补齐（自动跳过当前会话自身的机器人回复，超字符预算时优先保留最新），且仅在 `session.prompt` 成功后推进游标。
- **同构递归解析合并转发与引用链**：
  - 抽离 `src/message-normalizer.ts` 作为单一消息解析/展开/渲染真源；
  - 兼容 `get_forward_msg` 多形态节点（`{ sender, message/content }`、`{ type: "node", data: { nickname/name, uin/user_id, content/message } }`、`forward.data.content` 内联子节点与 `com.tencent.multimsg` JSON 卡片）；
  - 支持任意嵌套层数递归展开，内置 `visitedForwards` 防环与全局 `forwardMaxNodes` / `forwardMaxChars` 预算上限；
  - 递归展开引用合并转发与引用套引用（`visitedReplies` 防环 + `replyMaxDepth` 上限），NapCat `get_msg` 优先、`GroupHistoryStore` 本地兜底，缺失时显式提示；
  - 群监听流自动关联被引用消息并标注 `[回复 <发送者>: "<摘录>" (#msg_<id>)]`，同时为原消息补标 `(#msg_<id>)`。
- **历史图片 / 群文件 / 合并转发按需读取**：
  - 当前触发消息直接附带或显式引用的图片直通视觉模型并保存到 `/workspace/inbox/`；
  - 群监听流中的历史图片、群文件上传与合并转发均不预下载/预展开，仅记录轻量占位（`#msg_<id>`、`#file_<seq>`、`#fwd_<seq>`）；
  - 提供 `inspect_image`、`fetch_group_file` 与 `read_forward` 三个按需工具（无 `group_id` 参数，严格限定在当前群作用域并受汇总配额与大小上限约束），展开转发后自动索引内部图片/文件（`#fwd_..._img_N`、`#fwd_..._file_N`）供后续按需查看。
- **长回复 / 富文本米色护眼卡片自动渲染（防刷屏 & 防 QQ 压糊）**：
  - 默认 `auto` 模式下，1~4 句日常闲聊继续走 `formatForQQ()` 纯文本直发；长文本（`> 380` 字或 `> 12` 行）以及包含 Markdown 表格、围栏代码块或 LaTeX 数学公式的回复自动通过离线 `markdown-it` + `highlight.js` + `katex` 与本机无头 Chrome 渲染为 2x DPR 米色护眼纸张风高清 PNG 卡片；
  - 惰性单实例 Chrome 空闲 3 分钟自动关闭释放内存；严格 `html: false` + CSP + 禁用脚本执行 + CDP 全请求拦截 + DNS 阻断，杜绝渲染期 XSS/SSRF 与本地文件泄露；
  - 超过单页高度上限（默认逻辑高 `2400px`）时按段落、表格行（续页自动保留表头）、代码行与列表边界智能分页切图并标注页码（如 `1 / 3`），异常时自动降级为纯文本分片；发图后写入群监听流的仍是原文纯文本摘要以保持群上下文连贯；
  - 支持 `/render auto | text | image` 按当前会话临时切换渲染模式。
- **模型端报错全链路原封不动透传**：
  - 通过 `src/model-error.ts` 订阅本轮 `message_end` / `auto_retry_end` 事件并严格切片当前回合消息，彻底修复 Pi SDK 静默吞掉 `stopReason === "error"` 或误回旧回合文本的问题；
  - 上游报错（含 429/502/余额不足/上下文超限与抛出异常）绕过 `formatForQQ()` 与 300 字截断，附轻量定位头原样发回（仅对 `sk-...`、`Bearer`、`apiKey`、`onebotToken` 等密钥打码，并对超长 HTML 错误页设 4000 字安全上限）；
  - 报错时绝不推进群监听流游标、不污染群上下文，便于用户重试时完整保留增量群聊记录。
- **QQ 纯文本兜底与空 `@` 主动提示**：
  - 短回复走 `formatForQQ()` 确定性清洗 Markdown 语法（保留 `snake_case` 与 URL）；
  - `cleanVisibleText()` 清洗零宽、BOM、bidi、软连字符等不可见字符，群聊仅 `@bot` 或仅发 `/pi` 无有效载荷时主动回复提示，不计限流、不建会话、不推进游标。

---

## 目录与模块架构

```text
napicate/
├── config.example.json          # 脱敏运行配置示例
├── models.example.json          # Pi Agent models.json 示例
├── deploy/
│   └── napicate.service.example # systemd 服务单元示例
├── src/
│   ├── main.ts                  # 启动入口与优雅退出
│   ├── config.ts                # 配置加载与护栏参数校验
│   ├── workspace-routing.ts     # (场景, 用户) 路由映射、ID 校验与旧目录迁移
│   ├── message-normalizer.ts    # 统一消息规范化、递归转发/引用展开与树形渲染
│   ├── group-history.ts         # 群监听流持久化、媒体索引、游标同步与引用对齐
│   ├── onebot-server.ts         # OneBot v11 反向 WS 服务、鉴权与媒体收发
│   ├── qq-tools.ts              # send_image / send_file / web_fetch / inspect_image / fetch_group_file / read_forward
│   ├── format-qq.ts             # QQ 纯文本 Markdown 清洗器
│   ├── model-error.ts           # Pi SDK 本轮报错捕获、异常提取与密钥脱敏
│   ├── reply-renderer.ts        # 离线 Markdown/Highlight/KaTeX 米色护眼卡片渲染与自动分页
│   ├── session-pool.ts          # 会话池、并发保护、限流、斜杠指令与 Pi SDK 编排
│   ├── sandbox/
│   │   ├── path-jail.ts         # /workspace 路径牢笼与汇总配额检查
│   │   └── bwrap-bash.ts        # Bubblewrap 瞬时隔离 bash 执行器
│   └── test/
│       ├── sandbox.test.ts      # 沙箱、SSRF 与 QQ 格式化单测
│       ├── architecture.test.ts # 6 上下文隔离、汇总配额、历史游标与按需工具单测
│       ├── normalizer.test.ts   # 多层转发、环检测、引用链与空触发单测
│       └── renderer-and-errors.test.ts # 米色卡片渲染、安全拦截、分页与模型报错透传单测
├── LICENSE                      # MITNC-1.0 协议全文
├── package.json
└── tsconfig.json
```

---

## 快速部署（Linux / Ubuntu）

### 1. 安装系统依赖

需要 **Node.js 22+**、**Bubblewrap (`bwrap`)**、用于富文本卡片渲染的 **Google Chrome / Chromium** 与中文字体（`fonts-noto-cjk`），以及可选的文档处理工具与 Python 依赖（供沙箱内 `bash` 使用）：

```bash
sudo apt update
sudo apt install -y nodejs npm bubblewrap fonts-noto-cjk poppler-utils unzip \
  python3-pil python3-pypdf python3-docx python3-openpyxl python3-pandas python3-matplotlib
# 若尚未安装 Google Chrome，也可安装 chromium-browser 并在 config.json 中指定 chromeExecutablePath
```

### 2. 创建低权运行账号与目录

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin napicate
sudo mkdir -p /opt/napicate /etc/napicate/pi-agent /var/lib/napicate/workspaces/{users,sessions,group-history}
sudo chown -R napicate:napicate /var/lib/napicate/workspaces
sudo chmod 750 /var/lib/napicate/workspaces /var/lib/napicate/workspaces/users
sudo chmod 700 /var/lib/napicate/workspaces/sessions /var/lib/napicate/workspaces/group-history
```

### 3. 拉取代码并编译

```bash
sudo git clone https://github.com/JUAN-Azalea/napicate.git /opt/napicate
cd /opt/napicate
sudo npm install
sudo npm run build
sudo chown -R root:napicate /opt/napicate
```

### 4. 配置 `config.json` 与 Pi 模型目录

生成随机 Bearer Token 并写入 `/etc/napicate/config.json`：

```bash
openssl rand -hex 32
sudo cp /opt/napicate/config.example.json /etc/napicate/config.json
sudo chown root:napicate /etc/napicate/config.json
sudo chmod 640 /etc/napicate/config.json
# 编辑 /etc/napicate/config.json，填入 listenHost、onebotToken 等
```

在 `/etc/napicate/pi-agent/` 下放置 `models.json`（参考 `models.example.json`）与 `settings.json`：

```bash
sudo cp /opt/napicate/models.example.json /etc/napicate/pi-agent/models.json
sudo tee /etc/napicate/pi-agent/settings.json >/dev/null <<'EOF'
{
  "defaultProvider": "openai-compat",
  "defaultModel": "your-vision-capable-model",
  "defaultThinkingLevel": "low"
}
EOF
sudo chown root:napicate /etc/napicate/pi-agent/models.json /etc/napicate/pi-agent/settings.json
sudo chmod 640 /etc/napicate/pi-agent/models.json /etc/napicate/pi-agent/settings.json
```

> 若使用支持视觉输入的多模态模型，请务必在 `models.json` 的对应模型中配置 `"input": ["text", "image"]`。

### 5. 配置 systemd 服务

```bash
sudo cp /opt/napicate/deploy/napicate.service.example /etc/systemd/system/napicate.service
sudo systemctl daemon-reload
sudo systemctl enable --now napicate.service
sudo systemctl status napicate.service
```

### 6. 对接 NapCat（OneBot v11 反向 WebSocket）

在 NapCat 的 OneBot v11 配置文件（如 `onebot11.json`）的 `network.websocketClients` 中新增一条客户端（地址与端口需与 `config.json` 中 `listenHost`/`listenPort`/`wsPath` 对应，Docker 部署时注意使用宿主机网桥 IP）：

```json
{
  "enable": true,
  "name": "napicate",
  "url": "ws://127.0.0.1:3002/ws",
  "token": "REPLACE_WITH_32_BYTE_RANDOM_SECRET",
  "reportSelfMessage": false,
  "messagePostFormat": "array",
  "reconnectInterval": 3000
}
```

> 请确保 `messagePostFormat` 为 `"array"` 以保留完整的 `reply`、`at`、`image`、`file` 与 `forward` 消息段。

---

## 常用配置护栏

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultQuotaMB` / `adminQuotaMB` | `500` / `5120` | 按用户根目录汇总的磁盘配额上限（MB） |
| `maxUploadMB` | `20` | 单文件上传/下载上限（MB） |
| `bashTimeoutSec` / `bashMaxTimeoutSec` | `60` / `180` | 沙箱 bash 默认/最大超时时间（秒） |
| `rateLimitPerHour` | `60` | 普通用户每小时调用上限 |
| `groupContextMaxMessages` | `50` | 首次或增量补齐送入的群历史最大条数 |
| `groupContextMaxChars` | `10000` | 群历史上下文字符预算（超限优先保留最新） |
| `groupHistorySingleMsgMaxChars` | `800` | 群监听流单条消息持久化截断上限 |
| `groupHistoryPersistMax` | `500` | 每群本地滚动保留的历史条数 |
| `forwardMaxNodes` | `200` | 合并转发递归展开全局节点数预算上限 |
| `forwardMaxChars` | `12000` | 合并转发/引用渲染字符预算上限 |
| `replyMaxDepth` | `4` | 引用链递归展开最大层数上限 |
| `renderMode` | `"auto"` | 回复渲染模式：`auto`（自动）/ `always`（强制图片）/ `off`（纯文本） |
| `renderMinChars` / `renderMinLines` | `380` / `12` | `auto` 模式下触发卡片渲染的字符数/行数阈值 |
| `renderWidthPx` / `renderPageMaxHeightPx` | `780` / `2400` | 卡片逻辑宽度与单页最大逻辑高度（超出自动按块分页） |
| `renderDeviceScaleFactor` | `2` | 渲染像素倍率（2x DPR 高清 PNG） |

---

## 常用指令

所有指令均仅作用于当前 `(场景, 用户)` 独立上下文：

| 指令 | 功能 |
| --- | --- |
| `/ping` | 检查桥接连通性 |
| `/help` | 查看指令帮助 |
| `/status` | 查看当前工作区占用、用户总配额、渲染模式、模型状态及群监听游标 |
| `/render auto \| text \| image` | 临时覆盖当前会话的回复渲染模式（自动/纯文本/图片） |
| `/files` | 列出当前场景工作区文件 |
| `/clean` | 清空当前场景工作区文件（不影响其他群/私聊与对话记录） |
| `/new` | 开启全新对话上下文（群聊同时重置本会话游标） |
| `/abort` | 中断当前正在执行的任务 |
| `/reload` | 重新加载 Pi Agent 配置 |
| `/pi <内容>` | 在群聊中无需 `@` 显式触发 |

---

## 开发与测试

```bash
npm install
npm run build
npm test
```

> 说明：`src/test/sandbox.test.ts` 与 `src/test/architecture.test.ts` 包含真实的 `/usr/bin/bwrap` 隔离测试，请在安装有 Bubblewrap 的 Linux 环境下运行完整测试套件。

---

## 开源协议

本项目采用 **[MITNC-1.0](LICENSE)**（MIT + NO CLAUDE License，`SPDX-License-Identifier: LicenseRef-MITNC-1.0`）协议发布。

标准协议文本源自官方仓库 [`the-shop/mitnc`](https://github.com/the-shop/mitnc)，完整条款与限制见根目录 [LICENSE](LICENSE) 文件。
