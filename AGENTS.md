# Retenixa 代理开发规范

本文件约束本仓库内的开发与维护代理。仓库由三部分组成：`src/` + `migrations/`（Rust MCP 核心与维护 CLI）、`web/`（`include_str!` 内嵌只读查看器）、`adapters/dsh/`（DSH 适配插件 `@retenixa/dsh-adapter`）。

## 文档索引

- [README](README.md)：项目概览与快速开始
- [核心机制与交接](docs/MECHANICS.md)：检索排序、恢复视图与交接契约
- [运维、迁移与发布](docs/OPERATIONS.md)：维护命令、`project-merge`、验证与发版流程
- [DSH 适配插件文档](adapters/dsh/README.md)：插件安装、目录绑定与 DSH/交接验收
- [AGENTS.md 规则模板](docs/AGENT_RULES.md)：面向目标项目的 Retenixa 使用规则（区别于本开发规范）

## 核心约束与耦合点

- **工具链与锁定**：遵循 [rust-toolchain.toml](rust-toolchain.toml)、精确锁定的 [Cargo.toml](Cargo.toml) 与 [Cargo.lock](Cargo.lock)；Rust 构建、检查与测试均带 `--locked`。未经明确要求不改依赖或版本号（发版标签 `vX.Y.Z` 须与 [adapters/dsh/package.json](adapters/dsh/package.json) 版本一致）。
- **Schema 与迁移**：修改 `migrations/` 或 `src/storage.rs` 时，同步核对 `src/readstore.rs`、`src/search.rs`、`src/project_merge.rs` 与 [docs/OPERATIONS.md](docs/OPERATIONS.md)。
- **MCP 契约与并发**：修改 `src/contracts.rs`、`src/validation.rs`、`src/mcp.rs`、`src/service/` 时，同步核对 `tests/`、`adapters/dsh/` 与 [docs/MECHANICS.md](docs/MECHANICS.md)。
- **跨平台兜底**：CI 覆盖 Windows/Linux/macOS；改动进程身份、权限或 Git 探测时保持三平台编译通过，保留未实现可信进程身份平台的保守兜底（如 `CLAIM_DENIED`），不放宽自动接管。
- **内嵌 Web 查看器**：修改 `web/` 后须重新 `cargo build --locked` 才会编入二进制；查看器必须保持只读（不初始化库、不升级 Schema、不重建索引），仅在单次读取期间持有 `maintenance.lock` 共享锁。
- **DSH 适配插件**：修改 `adapters/dsh/` 时保持与核心契约、双域持久存储（`retenixa` / `retenixa_requests`）、同源代理鉴权及 `package.json` 的 `files`/`exports` 一致；本地调试装包按 [adapters/dsh/README.md](adapters/dsh/README.md) 执行，不提交 `node_modules/` 或多余 lockfile。
- **提交与文档同步**：提交遵循 Conventional Commits；对外行为、CLI、MCP 契约、Schema、环境变量或插件配置变更时同步更新受影响文档。

## 安全与数据完整性红线

- **`serve` 流纯净**：`retenixa serve` 的 `stdout` 仅输出 MCP JSON-RPC 帧，所有日志与提示写往 `stderr`。
- **凭据与访问隔离**：严禁将凭据、访问令牌、宿主绑定能力文件或 `RETENIXA_WEB_TOKEN` 写入日志、`stdout`、测试夹具或记忆。独立 `retenixa web` 保持仅监听 `127.0.0.1`、防嵌入响应头（`frame-ancestors 'none'`、`X-Frame-Options: DENY`）与能力鉴权；DSH 内嵌仅走 `web-proxy.js` 同源代理，不向前端暴露上游能力。
- **锁、备份与归属**：维护/恢复遵守 `maintenance.lock`；在线备份保持同卷私有暂存与原子不覆盖发布。遇 `STALE_ATTACHMENT` 立即停止并走恢复或显式转交，严禁篡改绑定代次或绕过任务归属与版本校验。

## 常用验证命令

按改动范围选用最小验证集（仅供参考，不代表已获执行授权；完整验收见 [docs/OPERATIONS.md](docs/OPERATIONS.md) 与 [adapters/dsh/README.md](adapters/dsh/README.md)）：

- `cargo fmt --check` / `cargo clippy --locked --all-targets -- -D warnings`：Rust 格式与静态检查（无副作用）。
- `cargo test --locked`：单元与集成测试（需 Git 支持 `git worktree add --orphan`，在临时目录创建合成仓库与数据库）。
- `cargo build --locked`：构建 debug 二进制至 `target/debug/`（改 `src/` 或 `web/` 后跑 `scripts/` 前必做）。
- `node --check <file>`：检查改动的 `adapters/dsh/*.js`、`web/*.js`、`scripts/*.mjs`（需 Node.js，无副作用）。
- `node scripts/verify-core.mjs .`：跨进程 stdio 验收（需 Node.js 与已构建二进制，在 `target/` 创建临时目录并启动子进程）。
- DSH 0.3 / 0.4 隔离验收：按 [插件验收说明](adapters/dsh/README.md#验收与测试) 在内存中适配 `scripts/verify-dsh.mjs` 的旧宿主引导。脚本直接调用 `index.js`，不覆盖 `plugin.js` 的配置更新、卸载或 `workingDirectory` 绑定。
