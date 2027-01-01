# Retenixa DSH 适配插件

DeepSeek Harness（DSH）的 Retenixa 适配插件，提供持久工作流绑定、请求持久化恢复、插件详情页可视化设置以及左侧栏内置只读记忆查看器入口。核心 Rust MCP 服务独立运行，本插件负责自动拉起与会话级托管。

| 项目 | 说明 |
| --- | --- |
| 插件包名与版本 | `@retenixa/dsh-adapter` `0.1.18` |
| DSH 兼容范围 | `0.3.x`（从 `0.3.0-rc.1` 起）、`0.4.x`（从 `0.4.0-alpha.1` 起，含 `0.4.1` 预发布版） |
| 已验收 DSH 版本 | `0.3.0-rc.1` 至 `rc.5`、`0.4.0-alpha.1` 至 `alpha.3`、`0.4.0-rc.1` 至 `rc.2`、`0.4.1-alpha.1` 至 `alpha.2`（官方隔离 SDK） |
| Node.js 要求 | `^24.22.3 || >=26.13.1`（与 DSH 一致） |
| 所需 Retenixa 核心版本 | `0.1.2`（提供只读 `locate` 命令与受控 Git 探测；同时包含 Web 查看器） |

## 安装与配置

### 1. 准备核心程序

本插件**不内嵌**核心可执行文件，请先从 [GitHub Releases](https://github.com/MUKAPP/Retenixa/releases) 下载 Windows 核心压缩包，或从仓库源码构建 `retenixa.exe`。

### 2. 通过 DSH 原生方式安装插件

升级到 DSH `0.4.x` 时，请使用 `0.1.17` 或更新的适配器，或直接链接本目录。旧包若声明 `dsh <0.4.0-0`，会在加载前被宿主拒绝。

DSH 支持通过原生 **CLI** 或 **GUI** 安装 `.tgz` 压缩包或本地包目录。安装 `.tgz` 时，DSH 的包管理器会安装随包声明的依赖；安装本地目录时，DSH 只链接该目录（`link:`）。选用本地目录时，先在仓库根目录运行：

```bash
npm --prefix ./adapters/dsh install --legacy-peer-deps --ignore-scripts --no-package-lock --no-audit --no-fund
```

此命令在适配器目录安装 `zod` 和 MCP Client 及其依赖；DSH 的 `peerDependencies` 由宿主提供，不在源码目录另装一份。如果目录已经链接，但插件显示启用却没有 Retenixa 工具，补装依赖后完全退出并重新打开 DSH，无需重装插件或重填配置。

#### 方式一：DSH CLI 安装

> 桌面版与 Web 版使用相互隔离的 profile（桌面版为 `desktop`，Web 版通常为 `web`）。操作桌面版前须先启动过一次完成初始化，并在执行命令前**完全退出桌面应用**（Windows 请从系统托盘退出），避免进程锁冲突。

```bash
# 安装从 GitHub Releases 下载的 .tgz（Web 版将 desktop 替换为 web 或对应 profile 名）
dsh plugin --profile desktop add ./retenixa-dsh-adapter-0.1.18.tgz

# 或直接安装本地源码目录（支持绝对路径或 file: 前缀）
dsh plugin --profile desktop add ./adapters/dsh
```

如需卸载，执行：

```bash
dsh plugin --profile desktop remove @retenixa/dsh-adapter
```

如需自行从仓库源码打包 `.tgz`（目标目录须先存在，不执行安装脚本）：

```bash
npm pack ./adapters/dsh --ignore-scripts --pack-destination ./target/packages
```

#### 方式二：DSH GUI 安装

1. 打开 DeepSeek Harness 桌面版或 Web UI。
2. 点击左侧栏「**插件**」（或「**设置 → 插件**」），点击「**添加插件**」。
3. 填入本地 `.tgz` 绝对路径或本地包目录路径，点击安装。
4. 安装完成后按界面提示启用并重启生效。

### 3. 填写设置

在 DSH 插件详情页（说明下方、组件列表上方）填写并保存以下字段（若旧版安装停用了组件，请先启用）：

| 设置项 | 说明 |
| --- | --- |
| **Retenixa 可执行文件**（`command`） | `retenixa.exe` 的绝对路径（必填） |
| **共享数据目录**（`dataDir`） | 默认 `%LOCALAPPDATA%/Retenixa`（与核心不带 `--data-dir` 一致）；与其他客户端共享记忆时改为同一路径 |

- `command` 未填时组件保持启用，方便直接在表单补齐；填好后自动连接核心服务。
- `dataDir` 与核心保持相同的平台默认值：Windows 使用 `%LOCALAPPDATA%/Retenixa`；macOS 使用 `$HOME/Library/Application Support/Retenixa`；其他 Unix 使用绝对路径 `$XDG_DATA_HOME/retenixa`，否则使用 `$HOME/.local/share/retenixa`。缺少相应环境变量时留空，需手动填写。路径按原值使用，保留目录名中的空格。
- 保存配置会自动重连已打开的会话，同时保留持久绑定与原请求记录；若其他页面并发修改，将拒绝覆盖并保留当前输入供重新载入。

也可通过当前 profile 的用户补丁（`cordis.patch.yml`）配置（`config` 为整项替换，仅写需要覆盖的字段；省略 `dataDir` 时使用默认值）：

```yaml
- id: retenixa-dsh-adapter
  disabled: false
  config:
    command: 'D:/Tools/Retenixa/retenixa.exe'
    dataDir: 'D:/Data/Retenixa'
```

> 适配器自行管理 Retenixa stdio 子进程，同一作用域下无需再单独配置普通 Retenixa MCP 服务。

### 4. 目录绑定与切换行为

- **自动跟随工作目录**：适配器通过核心 `locate --workspace-path` 只读查询身份，Git 探测与超时清理由核心统一执行；该命令不创建记忆数据库。项目目录取自 DSH 的 `workingDirectory` 服务（旧配置中的 `workspacePath` 已不再用于插件绑定）。各会话独立选择目录，切换项目或 worktree 后，下一次工具调用会自动切至对应目录；同一 Git 仓库的 worktree 共享项目身份并保留各自工作区观测。
- **普通目录初始化 Git**：初始化后沿用原项目及该会话原有的绑定能力与待确认请求。若旧版曾为主目录与 worktree 分别建过项目，请按 [运维、迁移与发布](../../docs/OPERATIONS.md) 中的 `project-merge` 流程预演并整合（插件报错会直接给出源项目、目标项目与原因）。
- **未确认请求保护**：原目录存在结果未知的请求时，切换目录会被拒绝；请先切回原目录，使用 `pending_requests` / `retry_request` 核查结案后再切换。

### 5. 在 DSH 左侧栏打开只读记忆查看器

启用插件、配置 **Retenixa 核心 `0.1.2` 或更新版本**（需提供 `locate`、`web` 与 `--require-web-token`，旧核心会在启动阶段明确报错）并保存 `dataDir` 后，DSH 左侧栏会出现「**Retenixa**」入口（支持「更多」菜单固定/取消固定）：

- 点击入口后在 DSH 中间主区直接打开 Retenixa 只读 WebUI，不中断当前会话，并自动同步 DSH 明暗主题、配置变更与切页前的浏览位置。
- 后端通过 `ctx.webServer` 挂载同源鉴权代理路径 `/retenixa-ui/`（仅允许已认证的 `owner` 访问且仅开放 `GET`/`HEAD`），按需懒启动 `retenixa web --require-web-token --port 0 --data-dir <dataDir>`，通过子进程环境传入随机访问能力并在代理上游请求头中注入，浏览器不会取得上游能力；配置变更、插件停用或空闲 10 分钟后自动退出子进程。维护共享锁仅在读取请求执行期间持有。
- 独立运行的 `retenixa web` 仍保持严格的防嵌入与本机来源校验不变。

### 6. 查看工具调用

会话中的 15 个 Retenixa 工具使用 DSH 自带图标和中英文标题。折叠行显示操作摘要，例如「查询任务列表 · 进行中」中的「进行中」是任务筛选条件。点击调用行可展开参数和结果，失败或中断时会显示状态。

## Agent 使用规则

将 [AGENTS.md 规则模板](../../docs/AGENT_RULES.md) 中的**通用规则**与 **DSH 补充规则**加入目标项目的代理指令。插件仅负责工具接入与协议提示，任务阶段保存、验证归因与结案由 Agent 按规则执行。

- 核心暴露 `task_release` 时，适配器按普通写入流程代管其 `request_id`；主动交接前先保存阶段检查点，再释放任务。
- 仅关闭 DSH 或终止 stdio 子进程不会释放任务，原工作流可在可信宿主重启后继续恢复。

## 宿主依赖与运行边界

- **Peer 依赖**：使用对应 DSH 发行版提供的 Cordis（4.2 / 4.3）和 Schemastery（3.20 / 3.21），具体预发布版本范围见 [package.json](package.json)。宿主需提供 `agents`、`tools`、`workingDirectory`、`sessionData`、`systemPrompt`、持久会话及 `storageDomain` 后端；`@modelcontextprotocol/client` 与 `zod` 随包安装。
- **客户端依赖**：使用宿主共享的 React 19。`dsh.client.inject` 声明语言服务、工具调用视图、设置、插件管理、侧栏、布局、UI primitives 与主题插件。查看器通过 Slot 标准 `useTheme` 钩子的 `active.colorScheme` 同步明暗主题。
- **工具可见性**：DSH `0.4.1-alpha.2` 的桌面端和 Web 端默认使用智能体模式（`ptc`），可直接使用 Retenixa，无需切换到传统模式。部分版本的 `chat` 预设只开放网页搜索与抓取；若已启用插件但看不到 Retenixa 工具，请先检查会话模式和预设的工具白名单。
- **从 0.3 升级到 0.4**：插件按会话读取 `workingDirectory`，不以 Workspace 标识推断目录。`sessionData` 中的 `retenixa-call-index` 及两个持久域的名称和格式不变，无需迁移插件数据。
- **故障策略**：核心服务不可用时，工具调用直接报错，不会退回本地缓存或静默写入其他位置。

## 验收与测试

默认在仓库根目录执行 `cargo build --locked`，验收脚本使用当前平台的 `target/debug/retenixa`（Windows 为 `target/debug/retenixa.exe`）。如需验证其他构建产物，可向 `verifyDsh` 或 `verifyHandoff` 传入 `binaryPath`。验收数据写入 `target/dsh-verification/`。

### 隔离 SDK 验收（`verify-dsh.mjs`）

[scripts/verify-dsh.mjs](../../scripts/verify-dsh.mjs) 基于真实 DSH JSONL 持久 session 与 `storageDomain`，验证重启续接同 workflow、`generation` 推进、服务提交后响应丢失按原 ID 确认以及未知外部操作保留。

仓库脚本仍使用旧版宿主引导；以下命令仅在内存中替换引导模块和已移除的 AgentLoop 配置，复用原有验收断言。使用符合上表要求的 Node.js，在仓库根目录执行，并将 `TARGET` 替换为隔离 SDK 的根目录（该目录下应有 `node_modules`）：

```bash
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const script = path.resolve('scripts/verify-dsh.mjs');
let source = await readFile(script, 'utf8');
for (const [from, to] of [
  ["'dsh-session','dsh-session-projection'", "'dsh-session-store','dsh-session-data-persisted','dsh-session-projection'"],
  ["'dsh-tool-executor-native'", "'dsh-tool-registry-native'"],
  ["await mount('dsh-agent-loop',{agents:[]});", "await mount('dsh-agent-loop');"],
]) {
  assert.ok(source.includes(from), from);
  source = source.replace(from, to);
}
source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(script).href));
const { verifyDsh } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const report = await verifyDsh({ dshRoot: 'TARGET', projectRoot: process.cwd() });
console.log(report.status, report.dshVersion, report.root);
NODE
```

隔离宿主需提供同版本官方模块：`dsh-session-store`、`dsh-session-data-persisted`、`dsh-session-projection`、`dsh-agent`、`dsh-llm`、`dsh-system-prompt`、`dsh-tools`、`dsh-tool-registry-native`、`dsh-session-persistence-jsonl`、`dsh-storage`、`dsh-storage-json`、`dsh-storage-domain`、`dsh-agent-loop` 及 `package.json` 声明的依赖。直接挂载的是 `dsh-session-store` 和 `dsh-session-data-persisted`；`dsh-session` 在新版中是库，不再作为宿主插件挂载。上表列出的版本均已在 Node.js `24.22.3` 下通过上述隔离验收，确认重启续接同一 workflow、`generation` 从 1 推进到 2、响应丢失后按原请求 ID 确认提交且任务不重复、未知外部操作保留。

上述验收直接调用 `index.js` 的 `install`，以 `config.workspacePath` 指定目录。通过时 `report` 返回 `status: passed`、`dshVersion`、同一会话的两次 `generation` 及保留的未知外部操作。

**插件入口验收**：在隔离宿主中额外挂载 `dsh-fs-local` 和 `dsh-working-directory`，从打包后的 `@retenixa/dsh-adapter` 加载 `plugin.js`。在同一会话切换两个独立 Git 项目再切回，确认恢复原工作流。清空并重新填写 `command` 时，工具应移除后重新出现。

将空的 `command` 改为有效路径后立即重启插件，重复数次。检查宿主日志和 Cordis 注册表：注册项总数应保持稳定，不能累积没有实例的 `retenixaSessionTools` 记录。停用插件后，工具及其注册项都应移除。

### 跨客户端交接验收（`verify-handoff.mjs`）

[scripts/verify-handoff.mjs](../../scripts/verify-handoff.mjs) 导出 `verifyHandoff`，在 `verifyDsh` 基础上追加 Codex 客户端交接验收；需提供本机 `codex` 可执行文件路径。该脚本同样沿用旧版宿主引导，运行于 DSH `0.3.x` 或 `0.4.x` 时需先按上节调整其所调用的 `verifyDsh` 引导。

## 实现说明（开发者参考）

日常安装与使用无需阅读本节。

### 源码结构

| 文件 | 职责 |
| --- | --- |
| [plugin.js](plugin.js) | 插件入口：定义原生 Config 的 `volatile` 字段与 `settings` 表单接口，监听 `loader/volatile-update` 响应配置变更，并可选挂载只读查看器同源代理 |
| [web-proxy.js](web-proxy.js) | WebUI 托管与反代：在 `ctx.webServer` 上注册要求宿主鉴权的 `/retenixa-ui` 同源代理，仅允许宿主传入的 `owner` 访问；按需启动 `retenixa web`，改写同源帧策略并兼容旧版路径 |
| [client.js](client.js) | 浏览器端入口：注册 `tool.call.toolview` 工具调用行、`plugins.bundle.config` 设置表单、`sidebar.panellist` 左侧栏入口与 `main` 主区查看器面板，负责主题同步与浏览位置恢复 |
| [index.js](index.js) | 核心适配逻辑：按 Agent 作用域注册工具，排队调用前校验会话当前目录；嵌入模式调用 `install(ctx, config, hostRequire)` 时仍支持显式 `workspacePath` |

### 关键行为约定

- **字段代管与隐私边界**：宿主代填 `context_id`、变更 `request_id` 与 `snapshot.workspace`，拒绝调用方自行传入；私有绑定能力不进入模型 Schema 或日志。`checkpoint_save` 仅接收 `related_paths` 与可选 `base_commit`，现场观测由核心服务采集。
- **请求持久化与重试**：支持原生、PTC 与嵌套调用写入（能唯一关联持久根工具事件时沿用事件索引，其余生成独立索引）。仅在请求 ID、完整载荷与待确认身份索引全部落盘成功后才发往核心服务。`context_open` 读取任务索引，`pending_requests` 列出待确认原请求，`retry_request` 仅确认或重投已持久化载荷；遇到 `STALE_ATTACHMENT` 立即停止旧实例。
- **错误结案策略**：版本冲突、归属冲突或引用不可用等明确业务拒绝会结案并移出待确认列表，重试原请求直接返回原错误、不再重发；传输、存储及过期附着错误则保留待确认状态。已确认提交的请求释放原载荷，后续只查回执；回执或记录缺失时立即停止，不将旧请求当作新操作。
- **双域持久存储**：宿主持久存储分为 `retenixa`（轻量绑定、请求身份索引与待确认列表，v2）与 `retenixa_requests`（逐请求记录）。请求确认后不再保留完整正文与重复回执；版本升级时先逐条落盘旧请求再清理旧正文，支持中断重入。若宿主为 Retenixa 单独配置了 `storageDomain` 的 `routes`，请确保两个域指向同一后端。
- **备份边界**：绑定能力文件位于数据目录 `host-bindings/dsh/`，待确认请求完整载荷存于宿主持久域，两者均不包含在 SQLite 数据库备份中。
