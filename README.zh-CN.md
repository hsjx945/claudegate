<div align="center">

# DevDock (`claudegate`)

**macOS & Windows 原生托盘/菜单栏 Claude / Anthropic 防封号代理门禁、7 项网络风控体检与 Clash Verge Rev (Mihomo) 一键修复工具**

[English](./README.md) | **简体中文** | [llms.txt (AI 检索摘要)](./llms.txt)

[![macOS 13+](https://img.shields.io/badge/macOS-13%2B%20(arm64%20%7C%20x64)-000000?logo=apple&logoColor=white)](https://github.com/hsjx945/claudegate/releases/latest)
[![Windows 10/11](https://img.shields.io/badge/Windows-10%2F11%20x64-0078D6?logo=windows&logoColor=white)](https://github.com/hsjx945/claudegate/releases/latest)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Clash Verge Rev](https://img.shields.io/badge/Clash%20Verge%20Rev-Mihomo-2563EB)](https://github.com/clash-verge-rev/clash-verge-rev)
[![零解密透传](https://img.shields.io/badge/TLS-%E9%9B%B6%E8%A7%A3%E5%AF%86%E9%80%8F%E4%BC%A0-10B981)](./README.zh-CN.md#%E6%9E%B6%E6%9E%84%E5%8E%9F%E7%90%86)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

</div>

**DevDock**（仓库名 `claudegate`）是一款支持 **macOS 菜单栏** 与 **Windows 系统托盘** 的本地零解密前置安全门禁、网络环境体检与流量审计工具，专为 **Clash Verge Rev (Mihomo)** 用户打造。它可在连接建立前的 **0 字节阶段（Fail-Closed）** 拦截直连或受限地区出口，并在 Clash 离线或系统代理与 TUN 均未开启导致网络未走代理时**弹窗并发出提示音告警**；内置 **7 项 IP 纯净度与泄漏检测（DNS / IPv6 / WebRTC）** 及 **一键自动修复**。

> **免安装 Node.js 开箱即用版下载**：前往 [**GitHub Releases 页面**](https://github.com/hsjx945/claudegate/releases/latest) 直接获取 **macOS (Apple Silicon / Intel)** `.dmg`/`.zip` 与 **Windows x64** 绿色压缩包（内置便携 Node.js 运行时）。

---

## 为什么 Claude / Claude Code 账号容易触发风控或封号？

绝大多数非主观违规的封号或频繁人机验证，源于代理链路里的隐蔽失误：

1. **Clash 误切直连或 `GLOBAL -> DIRECT`**：切换测试网络后忘记改回规则模式，导致请求裸奔直连。
2. **节点落入受限地区**：策略组或自动测速切到了受限国家/地区节点（默认拦截 `CN, HK, MO, RU, KP, IR, BY, SY, CU`）。
3. **29 个 Claude 生态关联域名规则缺失**：即使 `claude.ai` 走了代理，关联的 `claudeusercontent.com`、`downloads.claude.ai`、`statsig.com`、`sentry.io`、`stripe.com`、`intercom.io`、`modelcontextprotocol.io` 等仍可能走兜底 `MATCH` 甚至直连，造成同会话多 IP 混杂。
4. **TUN 模式直连泄漏 / DNS 泄漏 / IPv6 泄漏**：终端 CLI（如 Claude Code）绕过系统代理直接走 TUN 网卡，或 DNS/IPv6 未被代理接管。
5. **机房/代理标记 IP 与跨国频繁跳变**：使用高风险数据中心 IP 或节点频繁跨国家切换。

---

## 仅使用 Clash Verge Rev vs. 使用 DevDock + Clash Verge Rev

| 核心能力对比 | 仅用 Clash Verge Rev | DevDock + Clash Verge Rev |
| :--- | :---: | :---: |
| **连接前 0 字节防直连熔断** | ❌ 规则缺失直接直连 | ✅ 在 HTTP / `CONNECT` / SOCKS5 握手前 0 字节拦截 |
| **TLS 指纹完整性** | ✅ | ✅ **绝不解密 TLS（无 MITM）**，纯 TCP 透传 |
| **29 个 Claude 生态域名审计** | ❌ 需手动逐条排查 | ✅ 实时规则匹配检查 + 一键写入 `Script.js` |
| **TUN 直连泄漏自动掐断** | ❌ | ✅ 发现后调用 `DELETE /connections/:id` 立即掐断并弹窗 |
| **7 项 IP / DNS / IPv6 / WebRTC 体检** | ❌ | ✅ 5 维度加权评分（`S` / `A` / `B` / `C` / `F`） |
| **一键自动修复 + 实时热重载** | ❌ | ✅ 自动修复模式、`GLOBAL`、受限节点、规则与 `ipv6: false` |
| **原生 macOS 菜单栏状态卡片** | 基础 | ✅ 出口国家码角标、主节点、24h 流量、开机自启 |
| **历史流量与拦截审计留存** | 仅内存实时 | ✅ 本地 SQLite（`~/.claudeban/claudeban.db`，自动清理 90 天前数据） |

---

## 架构原理

DevDock 仅监听本地 `127.0.0.1`：代理门禁端口为 `17890`，控制台端口为 `17891`。所有受控请求先经过前置策略引擎校验目标域名与 Clash Verge 状态（通过 `/var/run/clash-verge-service/users/<uid>/verge-mihomo.sock` 自动发现或 TCP 控制端口通信），确认安全后再纯 TCP 透传至上游 Clash（默认 `127.0.0.1:7897`）。**全程不安装根证书、不解密 HTTPS 载荷、不破坏客户端 TLS 指纹。**

```mermaid
flowchart LR
    A["Claude 网页端 / Claude Code CLI / macOS 系统代理"] -->|"HTTP / HTTPS CONNECT / SOCKS5 (127.0.0.1:17890)"| B["DevDock 前置防直连门禁"]
    B -->|"前置 GuardEngine 实时校验"| C{"规则模式 + 非直连 + 合规出口 IP ?"}
    C -->|"存在风险（0 字节放行）"| D["立即阻断连接 + macOS 通知 + 审计日志"]
    C -->|"安全"| E["纯 TCP 透传（零解密）-> 上游 Clash (127.0.0.1:7897)"]
    F["实时哨兵 & 7 项网络体检引擎"] <-->|"Mihomo Unix Socket / REST API"| G["Clash Verge Rev 内核 (Mihomo)"]
    F -->|"掐断 TUN 直连泄漏 & 写入统计"| H["本地 SQLite (~/.claudeban/claudeban.db)"]
    I["原生 Swift 菜单栏 App & WKWebView 控制台 (127.0.0.1:17891)"] <--> F
```

---

## 核心功能

### 1. 0 字节 Fail-Closed 本地代理门禁 (`127.0.0.1:17890`)
- 单端口同时支持 **HTTP**、**HTTPS `CONNECT`** 与 **SOCKS5**，无需修改或解密 TLS。
- 默认守护 **29 个 Claude / Anthropic 生态域名**（并支持在控制台自定义新增）：
  - 核心与开发者域：`anthropic.com`、`claude.ai`、`claude.com`、`claude.app`、`claude.dev`、`claude.new`、`claude.site`、`clau.de`、`chatbotclaude.com`、`ant.dev`、`antspace.dev`、`anthropic.team`、`claudeacademy.com`、`claudestudio.com`、`servd-anthropic-website.b-cdn.net`
  - Artifacts 与 MCP：`claudeusercontent.com`、`downloads.claude.ai`、`modelcontextprotocol.io`、`claudemcpclient.com`、`claudemcpcontent.com`
  - 遥测、计费与客服：`sentry.io`、`statsig.com`、`growthbook.io`、`usefathom.com`、`http-intake.logs.us5.datadoghq.com`、`browser-intake-us5-datadoghq.com`、`stripe.com`、`intercom.io`、`intercomcdn.com`
- 当 Clash 未启动、处于 `direct` 直连模式、`GLOBAL -> DIRECT`、域名规则指向 `DIRECT` 或出口 IP 位于受限地区时，在连接建立瞬间 **0 字节阻断**。
- 支持恢复安全时的防误报跨国跳变判定（从受限地区如 `CN` 恢复到 `JP` 不会误判为频繁跳变）。

### 2. 7 项网络风险与 IP 纯净度检测 (`S`–`F` 分级评分)
内置 **网络体检** 标签页，从 5 个维度综合评分（满分 100，`S / A / B / C / F` 分级）：
1. **国内直连基准 IP**：确认本地直连出口对照基准。
2. **代理出口 IP 纯净度**：识别住宅/原生 ISP 与机房（Datacenter / Hosting）或代理标记 IP。
3. **出口稳定性探测**：多次连续采样校验出口 IP 是否一致。
4. **DNS 泄漏检测**：通过 `edns.ip-api.com` 检测递归解析出口及 Clash TUN `dns-hijack` 配置。
5. **IPv6 泄漏检测**：校验 Mihomo `ipv6: false` 与公网 IPv6 暴露情况。
6. **WebRTC UDP 泄漏检测**：在界面端通过 `RTCPeerConnection` 检测是否存在真实公网 IP 候选泄漏。
7. **环境一致性 & Anthropic 三端可达性**：比对本机时区与代理时区，并实测 `claude.ai`、`api.anthropic.com`、`platform.claude.com` 的可达性、状态码与延迟。

### 3. Clash Verge Rev 一键自动修复 (`POST /api/actions/auto-fix`)
发现安全隐患后点击一次即可完成全链路修复：
- 自动将 Clash 模式恢复为 `rule`；
- 将 `GLOBAL` 策略组从 `DIRECT` 切换为安全代理节点；
- 若 Claude 主节点落在受限地区，自动过滤无效信息项并切换为合规节点；
- 将缺失的 29 条显式代理规则与 `ipv6: false` 写入 Clash Verge 全局扩展脚本 `Script.js`（订阅更新不丢失），并通过内联 YAML 调用 `PUT /configs?force=true` 立即热重载生效，同时**完整保留其余所有策略组的既有节点选择**。

### 4. TUN 直连泄漏强杀哨兵 & SQLite 流量审计
- 每秒通过 Mihomo Socket 巡检活动连接，发现任意进程绕过代理、在 TUN 下走 `DIRECT` 访问受保护域名时，自动执行 `DELETE /connections/:id` 掐断并弹出 macOS 原生通知。
- 按小时持久化全网及 Claude 生态流量（支持按域名、代理节点、本地进程榜单查看），存储于 `~/.claudeban/claudeban.db`（使用 Node.js 内置 `node:sqlite`，自动清理 90 天前数据）。

### 5. 原生 macOS 菜单栏 App (`Swift + AppKit + WKWebView`)
- 右上角菜单栏常驻应用（`LSUIElement = true`），直观显示当前出口国家码（如 `JP`）或拦截警示。
- 下拉面板采用高对比度自适应状态卡片（运行状态、Clash 模式/TUN/版本、出口 IP、主节点、24h 流量、系统代理接管状态），快捷操作与系统功能分区清晰。
- 支持一键开关 **开机自动启动**（`LaunchAgents`）、一键接管 **macOS 系统代理**、一键脱敏遮罩界面 IP、清空审计日志及自定义端口与探测间隔。

---

## 快速开始

### 环境要求
- **macOS 13+**（Apple Silicon `arm64` 或 Intel `x86_64`）
- **Node.js 22.x 需 22.13 及以上，或使用 23.4 及以上版本**（可直接加载内置的 [`node:sqlite`](https://nodejs.org/api/sqlite.html)）
- **Xcode Command Line Tools**（构建原生 `.app` 时需要 `swiftc` 和 `iconutil`）
- **Clash Verge Rev**（或其他暴露标准 Mihomo REST API / Unix Socket 的内核，默认混合端口 `7897`）

### 方式一：直接下载 Release 客户端（macOS & Windows 免配环境）

前往 [**Releases 页面**](https://github.com/hsjx945/claudegate/releases/latest) 下载对应平台包（已内置 Node.js 22 运行时）：
- **macOS (Apple Silicon M 系列)**：`DevDock-<version>-macos-arm64.dmg` —— 拖入「应用程序」，首次若提示未识别开发者执行 `xattr -cr /Applications/DevDock.app` 即可打开。
- **macOS (Intel)**：`DevDock-<version>-macos-x64.dmg`
- **Windows 10 / 11 (x64)**：`DevDock-<version>-windows-x64.zip` —— 解压后双击 `DevDock.exe` 在系统托盘常驻运行。

### 方式二：从源码编译构建桌面端 App

**macOS 菜单栏 App：**

```bash
git clone https://github.com/hsjx945/claudegate.git
cd claudegate
npm install

# 编译并安装到 /Applications/DevDock.app
bash scripts/build-app.sh --install
open /Applications/DevDock.app
```

**Windows 系统托盘 App：**

```powershell
git clone https://github.com/hsjx945/claudegate.git
cd claudegate
npm install
powershell -ExecutionPolicy Bypass -File scripts/build-windows.ps1
```

### 方式二：CLI / 后台模式

```bash
npm install
npm run build

# 1. 只读体检当前 Clash Verge 配置与出口 IP
npm run check

# 2. 启动 DevDock 门禁 (17890) 与控制台 (17891)
npm start
```

启动后浏览器访问 **`http://127.0.0.1:17891`**。

### 终端 / Claude Code CLI 代理环境变量

```bash
export HTTP_PROXY=http://127.0.0.1:17890
export HTTPS_PROXY=http://127.0.0.1:17890
export ALL_PROXY=socks5://127.0.0.1:17890
export NO_PROXY=localhost,127.0.0.1,::1
```

### CLI 一键开关 macOS 系统代理

```bash
node dist/src/index.js proxy-on   # 将 macOS 系统代理接入 127.0.0.1:17890
node dist/src/index.js proxy-off  # 恢复接管前的原始系统代理（如 127.0.0.1:7897）
```

---

## 常见问题（FAQ）

**DevDock 会解密 HTTPS 流量或安装根证书吗？**
不会。HTTPS `CONNECT` 与 SOCKS5 全程采用纯 TCP 透传，不做任何 TLS MITM 解密，完整保留浏览器和 Claude Code 客户端原生 TLS 指纹。

**如果我在 Clash Verge Rev 里不小心切成了 Direct 直连模式会怎样？**
只要访问受保护的 29 个 Claude/Anthropic 域名，DevDock 会在握手前 **0 字节直接阻断**（返回 `503` 与阻断原因），并在开启 TUN 保护时主动掐断已有直连泄漏连接、发出桌面通知。其他非 Claude 流量不受影响。

**点击「一键修复」会破坏 Clash 订阅或打乱其他策略组（如流媒体/游戏）的节点吗？**
不会。规则与 `ipv6: false` 会注入 Clash Verge 全局 `Script.js`（订阅更新也不会丢失），并在热重载后自动恢复所有非问题策略组原有的节点选择。

**是否会上传任何隐私数据、IP 或账号信息？**
不会。所有日志、配置与流量统计均仅保存在本机 `~/.claudeban/` 目录；网络体检仅在手动或定时触发时直接请求公共诊断接口（`ip-api.com`、`edns.ip-api.com`、`cloudflare.com` 及 Anthropic 公开端点）。

---

## 本地测试

```bash
npm test
```

执行 TypeScript 编译与 `node --test` 单元测试及端到端测试。

---

## 开源协议

[MIT](./LICENSE) © 2026 hsjx945

### macOS 14+ 的 Codex 账号面板

首次打开「控制台 → Codex 账号」后，菜单栏显示地区、套餐和主要窗口余额，例如「JP Team 78%」。优先显示 5 小时余额，周额度先耗尽时标明「周 0%」。仅有月额度时显示月余额。感叹号代表缓存或工作区限制。刘海旁空间不足时仅显示盾牌，展开可看当前账号各窗口的余额和重置时间。网络详情、出口检测、紧急锁定和修复收在「网络安全」子菜单。控制台的「网络安全」页汇总出口、代理和诊断，通过页内标签切换网络概览、网络体检、规则审计和流量统计。展开「切换账号」可比较其他账号的额度、刷新全部额度或选择目标并确认。登录失效的账号可点选重新登录。额度用完会显示预计恢复时间，若两个窗口同时用完则取较晚时间。缓存不推算恢复时间。

账号页宽屏并排对照账号和额度，窄屏自动换行。每个账号显示上次额度更新时间。展开「用量明细」可查看本机汇总的未缓存输入、缓存读取、输出与模型明细，切换账号不会清空本机统计。

账号模块随 DevDock 运行，关闭窗口仍会刷新。点击账号行并确认可切换，切换会关闭并重开 ChatGPT 桌面端，请先保存工作。点击「添加账号」进入官方登录，已有账号可用行内「重新登录」。新登录先在独立目录完成身份核对，错号或取消不覆盖原档案。账号档案和额度缓存与原切换器共用，请勿同时运行两个切换器。DevDock 单独保存设置，默认关闭预热和自动续聊。

按账号查看服务返回的 5 小时及周剩余额度。401 需要重新登录。首次打开总开关默认选择全部适用的已保存账号，也可直接单独打开某一行的「恢复后预热」。新增账号需单独勾选。每个账号独立记录窗口截止时间，后台账号不会切换桌面登录。到期至少 30 秒后，在下一次成功轮询时复核周额度、窗口、账号和设置，再运行独立只读临时请求。电脑休眠或离线时会延后。预热消耗额度，不能提高限额。当前账号选择了关联会话后还会检查会话是否空闲。开启 5 小时重置通知后会同时提醒预热异常。行内「测试预热」需确认，会发出一次真实请求，成功不代表新窗口已启动。

### 定时预热

在「设置 → Codex 账号 → 定时预热」选择每天的本地时间，或选「仅一次」指定日期和时间。勾选账号后点「保存并启用」。目前只保存一份计划，重新保存会替换原计划。每天跟随 Mac 本地时区，单次按保存时确定的时刻执行。可以取消计划。

- 选中账号优先等待定时预热。取消或单次计划到期后，原有的「恢复后预热」会重新生效。如果不想在其他时间启动窗口，请关闭该账号的「恢复后预热」。自动续聊与手动使用仍可能提前开窗。
- DevDock 需运行，Mac 需保持清醒并联网。到点发起检查，身份、额度、会话状态和服务响应都可能造成延迟。仅在计划时间起 5 分钟内尝试，不主动唤醒电脑。如果原窗口还在计时，不会提前重置。每个账号每个计划时刻最多发送一次。请求会消耗额度，是否开窗看服务返回的重置时间。
- 例子：若凌晨 02:30 成功开窗，07:00 起床后有约 30 分钟使用本轮剩余额度，07:30 到期后的首条消息才开启下一轮。睡眠不会暂停倒计时。未使用的时间不会追加到下一轮，周额度仍适用。详见 [OpenAI 用量说明](https://help.openai.com/en/articles/20001516-managing-usage-with-gpt-6-astra-in-work-and-codex)。

源码基于本机 Codex Account Switcher 工作副本（基线 a481e4d，含未提交改动，许可见 macos/Codex/LICENSE）。参考 [Antigravity Tools 的账号行](https://github.com/lbjlaq/Antigravity-Manager/blob/d013b91d7df1976fc216011f954c80c1fe7e8d84/src/components/accounts/AccountRow.tsx) 和 [Usage Window Starter 的空闲判定](https://github.com/foksa/usage-window-starter/blob/c1ba0a240965771e86cbe19e2f9189e7dddfd9ac/src/go/core/codex.go)。

运行策略检查用 `swiftc macos/Codex/*.swift tests/macos/QuotaChecks.swift -o /tmp/cg-checks && /tmp/cg-checks`。

### macOS 节点切换自动核验

DevDock 按 Claude.ai 实际路由的末端节点建立基线。节点变化时暂停受保护请求、断开已跟踪的受保护连接，自动探测最新节点出口。探测失败会重试，重启后继续核验。出口符合地区要求后自动解除临时暂停，仍执行原门禁规则。

仅用 TUN 时，巡检通过 Clash 控制器关闭可识别的受保护连接，存在轮询延迟。未经过网关、未被 Clash 识别的流量无法保证阻断。声音遵循系统音量。切换无关代理组或同名节点的出口 IP 变化不会触发节点变更核验。

多账号隔离检查用 `swiftc macos/Codex/*.swift tests/macos/AccountChecks.swift -o /tmp/cg-accounts && /tmp/cg-accounts`。

### 额度提醒与任务保护

在「Codex 账号 → 设置」调整低额度提醒（默认 15%，可关闭）、账号恢复通知（默认开启），或点击「测试提醒」。普通浮窗 5 秒，可点右上角关闭。可在同一页静音。达到阈值及用完分别提醒一次。恢复以实测为准，5 小时、周或月窗口仍为零、工作区受限时不报恢复。已有的「5 小时额度恢复提醒」单独控制 macOS 通知中心与切换动作。

当前账号的 5 小时额度用完后，下一次成功刷新会显示 8 秒提示。只在这一轮实测可用的账号中推荐一个，优先有 5 小时窗口且两项余额较充足的账号。可单独关闭切换提示。「测试限额提示」只模拟按钮，不重启桌面端。

「绑定并开启原账号续跑」只会在原账号恢复额度、选定会话仍打开且确认为限额中断时尝试继续。可依次添加多个同账号会话，每轮最多续跑一条，跳过运行中和等待审批的任务。逐条移除或停止全部监控。切换到其他账号不会转移会话。未经兼容性验证的桌面版本会暂停自动续跑。

状态栏、账号页和通知切换都会检查桌面任务。桌面端运行时，独立读取器未发现任务也不能证明桌面端空闲。检测到运行中或无法确认时默认取消，选择继续可能中断任务。

### 默认代理区域

「日志与设置 → 默认代理区域」选日本等地区并保存。新安装默认不限区域。限制适用于配置的受保护域名，含 Claude 和 Anthropic。选择不限区域仍保留原有门禁。地区来自代理出口探测，不依赖节点名称。区域不符、探测失败或过期时暂停访问，切换后自动重新探测，区域匹配后自动恢复。只检查地区，不自动改动 Clash 节点。

直接经过 DevDock 的受保护连接在门禁拒绝时被拦截。仅 TUN 模式下按秒尝试关闭已识别连接，无法保证首包阻断。分流规则可能令探测出口和实际请求不同，未接管流量、未识别域名及 IDE 进程不在保证范围内。

### Claude 退出与受管访问锁定（macOS）

- 菜单栏「清理残留」先退出已识别的 Claude，再清理残留。残留清理只处理没有桌面主进程、父进程为 launchd 且连续两次识别到的 Claude Helper。网络子菜单可开启「Claude 退出后自动清理残留」，默认关闭。
- 退出操作会请求桌面端退出，向已识别的 Claude Code 发送正常终止信号，并复查残留。可能中断运行中的任务。默认先确认，可在网络子菜单中开启跳过确认。不会按关键字关闭 Node、编辑器、浏览器、共享 MCP 或 DevDock。拒绝退出、重新启动或非标准安装的进程可能保留。
- 「紧急停止并锁定 Claude」始终确认，先锁定门禁再尝试退出。锁定记录保留在数据目录中的 `claude.lock`，重启后继续生效。解除锁定后需重新核验出口。锁定操作失败时仍会执行进程退出，并单独报告结果。
- 自动出口核验仅使用与 Claude 主站解析到相同代理节点的 Cloudflare HTTPS 探测地址。控制接口离线、结果过期、探测失败或目标分流节点不一致时暂停受管访问。网络路径变化、唤醒及 TUN 状态变化会触发核验。手动网络体检中的 Claude 端点检查也经过门禁。
- 这些限制适用于经过本地门禁且能识别域名的请求。系统代理指向上游、应用自行联网、仅提供 IP 的连接及独立 UDP 流量可能绕过前置检查。TUN 巡检仅能事后处置可见连接。保护范围提示和受管请求计数不能证明全部客户端已接管。

### 系统代理接管与验证

接管当前 macOS 网络服务时，HTTP、HTTPS、SOCKS 均需指向本机门禁，且不能同时启用 PAC 或自动发现。接管前保存该服务的代理配置。门禁运行期间，每 3 秒检查已托管服务是否被改回本机 Clash 或关闭了代理，仅在同一服务上恢复接管。新的网络服务、其他端口、远程代理及自动代理配置不会被自动覆盖。需要停止接管时，主动恢复系统代理。控制台「设置 → 通用」中的「重启界面（保留代理）」和菜单栏底部的「退出界面（保留代理）」都保留后台代理进程。界面退出后，资源库定时同步和界面提供的网络变化监听暂停，代理引擎仍独立巡检。真正的网络切换、睡眠唤醒和出口异常仍会触发保护性复检。

每个可放行的受保护域名连接在拨号前再次检查 Clash 控制面。核验期间检测到变化时拒绝本次连接。请求计数只统计门禁处理过的请求，已阻断的请求不算作已放行。控制面快照与实际拨号之间仍有时间窗口，系统代理也不能覆盖自行直连的客户端。

本机可用 `swift scripts/check-system-path.swift` 复查 macOS URLSession 是否使用代理。先运行 `npm run build`，再用 `node scripts/test-mihomo-transition.mjs` 启动独立 Mihomo 做切换、停止与重启验证。测试用两个回环出口和受控的出口核验结果，不更改系统路由或正在运行的 VPN。

### 开发者资源库（macOS）

点击主窗口顶部「资源库」。可切换 Codex、共享、Claude，或添加项目目录。项目范围管理所选目录的 `AGENTS.md`、`AGENTS.override.md` 和 `.agents/skills/<名称>/SKILL.md`。移除项目只移除列表记录。资源库显示磁盘文件，客户端实际加载规则以对应工具为准。

- 支持搜索、筛选、新建、编辑、定位与历史恢复。独立文件保存前自动备份到 `~/.claudeban/resource-history`。文件被其他程序修改时拒绝覆盖。选中文件后点右侧路径旁的「在访达中显示」，或在文件树中右键点击文件，可在访达里直接选中该文件。链接和 Tiny 安装副本只读，托管项另有「维护源」按钮。
- 选中 Skill 后，左栏保留资源列表，中栏展开「技能文件」目录树，右栏预览和编辑。宽度不足 940 点时通过「切换资源」展开列表。可以搜索文件、折叠目录，也可以通过新建文件图标输入相对路径。点击文件切换 SKILL.md、references、scripts 和其他子目录的文件。可预览并编辑 2 MiB 以内的 UTF-8 文本。每个文件独立备份，保存保留脚本执行权限。二进制文件可定位，脚本不会自动执行。
- 「导入」支持单独的规则文件、SKILL.md、包含 SKILL.md 的技能文件夹和本工具的 ZIP。单独选择 SKILL.md 不包括配套脚本。确认前显示目标、文件清单与冲突，自动跳过同名项，不执行脚本。
- 「导出与备份 → 导出当前列表」使用当前范围与筛选结果。ZIP 使用根目录下的规则文件和 `skills/名称/...`，最多 24,000 个文件，解压后不超过 256 MiB。默认排除隐藏文件、缓存、依赖、projects 目录等。含可疑凭据、内部链接或无法安全读取的资源会被阻止或列为跳过。敏感内容识别不能替代分享前的人工检查。

- 「导出与备份 → GitHub 备份所选资源」保存完整 Skill 或规则；「GitHub 备份当前列表」按当前筛选范围打包。需先安装 GitHub CLI 并登录 github.com，填写有写权限的现有私有仓库名（owner/repo）。逐项核对文件清单后确认上传。超过 16 MiB 时自动使用独立的分块备份频道，保存提示中的频道名用于恢复。
- 小包备份在默认分支 DevDock/ 下新增一个 ZIP 提交，仓库成员能访问内容，提交可能触发仓库工作流。建议使用独立私有仓库。这个手动备份入口独立于下方同步频道。恢复时从 GitHub 下载 ZIP 并通过「导入」选择目标范围，已有同名项会跳过。

### 多机同步与历史恢复（macOS）

1. 打开「资源库 → GitHub 设置」。先在每台电脑上登录 GitHub CLI，再选本地范围，粘贴私有仓库网址、填写 owner/repo，或点击「读取私有仓库」选择有写权限的仓库。列表最多列出最近推送的 100 个仓库。「测试连接」只读检查仓库身份、可见性和写权限。对应范围使用相同频道（如 `codex`），不同项目请用独立频道。可用「仅选当前资源」快速设定范围。保存设置会暂停自动同步，不上传文件。确认后可在「云端版本与恢复」预览、开启自动同步或恢复历史。
2. 默认白名单为空。只勾选明确允许同步的 Skill 和规则文件。新建的 Skill、AGENTS.md 和 AGENTS.override.md 都默认不参与。已勾选 Skill 的新增子文件也在同步范围内，隐藏项和缓存目录除外。链接与托管项不可直接写入。旧版排除名单升级后暂停自动同步，需重新选择。
   - 空白设备可先连接，再点「白名单」选择云端已有资源。修改白名单后需重新启用自动同步。取消勾选会保留两端现有文件，云端版本中其他资源的内容保持原样。
   - 点击「预览并同步」查看上传、下载、新增、修改、大小、执行权限变化，点文件查看文本变动区间。确认前不会写入，取消不产生提交。
   - 上传前检查敏感文件名、凭据模式和私钥。疑似凭据会阻止整次上传，需清理后重试。可疑本机路径、联系方式、内部链接和二进制文件会暂停自动上传，请先手动复核。检测不能保证找到所有敏感信息。独立手动备份会检查所选内容并单独确认，不套用同步白名单。
3. 在需要的设备上分别打开自动同步。界面启动约 15 秒后开始检查，随后每轮完成后等待 5 分钟。编辑、导入、云端设置窗口打开时跳过本轮。断网保留本机改动，下一轮重试。整个频道解压后上限 256 MiB、24,000 个文件。大包按内容分块保存，沿用原频道的历史路径，路径虽以 .zip 结尾，分块版本需要用新版 DevDock 恢复。启用后通过筛查的白名单变动无需逐次确认，务必使用可信仓库。
4. 各端独立修改不同文件会自动合并。同一文件有分歧时暂停，点击「预览并同步」选择保留本机或云端。删除不跨设备传播，缺失文件会补回。断开只移除本机绑定。
5. 「恢复此版」会先展示变动，确认后仅恢复该版本中属于当前白名单的文件，保留其他文件。覆盖本机前会在 `~/.claudeban/resource-history/sync/` 保存 ZIP。云端有内容变化时在默认分支 `DevDock/sync/<频道>.zip` 创建新提交，其他设备可在下一轮拉取。版本列表只包括该频道的提交，早期手动备份仍可下载后导入。


#### 大资源同步和恢复

每个项目、共享目录和 Codex 使用不同频道。超过 16 MiB 的资源采用压缩索引和 Git 对象，未改动的对象可复用。下载校验文件长度、SHA-256 和执行权限。相同频道的设备请一起升级。

「恢复此版」会对选中范围生成变更预览，确认后将恢复结果同步到云端。「恢复到新目录」只下载选中范围的副本，不改动当前工作目录和云端。链接和 Tiny 托管项允许确认来源后上传只读副本，原地写入会被拦截。链接目标变化需要重新核对并保存设置。恢复出的文件为独立文件，不能替代原工具的安装流程。
