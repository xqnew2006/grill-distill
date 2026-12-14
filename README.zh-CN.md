# `grill-distill`

[![CI](https://github.com/xqnew2006/grill-distill/actions/workflows/ci.yml/badge.svg)](https://github.com/xqnew2006/grill-distill/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/grill-distill)](https://www.npmjs.com/package/grill-distill)
[![npm downloads](https://img.shields.io/npm/dw/grill-distill)](https://www.npmjs.com/package/grill-distill)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**提问前先灵魂拷问（Grill），睡着后自动蒸馏进化（Distill）。**

[English](README.md) | [简体中文](README.zh-CN.md)

`grill-distill` 是一个跨平台的 **MCP Server + CLI 工具 + 10 小时静默期自我进化守护进程**，打通 **Antigravity**、**Codex CLI**、**Hermes Agent**、**WorkBuddy** 和 **Claude Code**，一次解决两大核心痛点：

1. **输入端（先 Grilling Me → 再提示词增强）**：防止第一轮模糊需求让 Agent 写偏代码。收到原始需求后，先结合 `USER.md` / `MEMORY.md` 跳过已知偏好，向你发起 **2~4 个关键选择题追问**；确认后再合成包含上下文、步骤、约束与验收标准的 **6 段式生产力 Prompt**。
2. **输出端（静默 10 小时自动复盘与自我进化）**：以**严格只读**方式扫描各 Agent 的本地会话记录。当某次对话结束并静默满 **10 小时**后，后台自动唤醒总结本次经验：增量更新跨 Agent 共享的 `USER.md` 与 `MEMORY.md`，并将可复用的工作流提炼为待审批的 `SKILL.md`。

---

## 核心工作流

```mermaid
flowchart LR
    U["用户原始模糊需求"] --> G["1. grill_request\n(读取 USER.md/MEMORY.md 跳过已知偏好)"]
    G --> Q["2. 用户回答\n2-4 个关键澄清问题"]
    Q --> E["3. enhance_prompt\n(生成 6 段式结构化 Prompt)"]
    E --> A["任意 Agent 执行\n(Antigravity / Codex / Hermes / WorkBuddy / Claude)"]
    A --> W["静默满 10 小时\n(只读扫描各 Agent 会话日志)"]
    W --> D["4. 后台蒸馏器\n(轻量 API 或本地 CLI 回退)"]
    D --> M["自动增量更新\nUSER.md & MEMORY.md"]
    D --> S["暂存待审批 SKILL.md\n(人工 approve 后同步全平台)"]
    M --> G
    S --> A
```

---

## 支持的 Agent 与适配器

| Agent | 只读会话数据源 | Skill 同步目录 | MCP 配置支持 |
| :--- | :--- | :--- | :--- |
| **Antigravity** | `~/.gemini/antigravity/brain/*/transcript.jsonl` | `~/.agents/skills/`（同时软链到 `~/.gemini/config/skills/`） | 自动备份并合并 JSON（支持 `--dry-run`） |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl` | `~/.codex/skills/` | 自动备份并合并 `~/.codex/config.toml` |
| **Hermes Agent** | `~/.hermes/state.db`（只读 SQLite） | `~/.hermes/skills/grill-distill/` | 自动备份并合并 `~/.hermes/config.yaml` |
| **WorkBuddy** | `~/.workbuddy/projects/**/*.jsonl` | `~/.workbuddy/skills/` | 自动备份并合并 `~/.workbuddy/mcp.json` |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | `~/.claude/skills/` | 自动备份并合并 `~/.claude.json` |

---

## 快速上手

### 1. 无需发 npm，直接从 GitHub 一键安装运行

任何人都可以通过 GitHub 直接拉取并运行（自动触发 `prepare` 编译）：

```bash
# 不克隆仓库直接运行预览（Safe Dry-Run）
npx --yes github:xqnew2006/grill-distill install --dry-run

# 或者全局安装一次，随时随地使用 grill-distill 命令
npm install -g github:xqnew2006/grill-distill
grill-distill install
```

### 2. 在终端体验「先 Grill 再增强」

```bash
npx grill-distill prompt "帮我写一个本地 Webhook 转发调试工具"
```

工具会自动读取当前目录技术栈（如 `package.json`、`pyproject.toml`）和共享记忆，先向你提问澄清边界，再生成结构化 Prompt。

### 3. 只读扫描所有已安装 Agent 的会话

```bash
npx grill-distill scan
```

### 4. 执行 10 小时后蒸馏（或立即测试）

```bash
# 仅蒸馏静默满 10 小时的会话
npx grill-distill distill

# 一键跳过过去的历史老会话，只从现在起监听未来新对话
npx grill-distill distill --baseline

# 强制立即对历史会话做一次预览（不写磁盘）
npx grill-distill distill --now --dry-run --allow-offline
```

### 5. 审核与同步提炼出的新 Skill

10 小时复盘提炼出的技能**不会擅自生效**，而是先进入 `~/.grill-distill/pending-skills/` 等待确认：

```bash
npx grill-distill skills list
npx grill-distill skills show <slug>
npx grill-distill skills approve <slug>   # 审核通过并一键同步到所有已检测 Agent
npx grill-distill skills reject <slug>    # 丢弃不需要的草稿
```

### 6. 启动 10 小时后台监听守护进程

```bash
npx grill-distill daemon start
npx grill-distill daemon status
npx grill-distill daemon stop

# 或生成 Linux systemd --user 定时服务配置
npx grill-distill daemon systemd
```

---

## 安全与隐私设计

* **100% 本地运行**：所有记忆、备份（`backups/`）、待审技能（`pending-skills/`）和总结报告（`reports/`）全部保存在本地 `~/.grill-distill/`（可用 `--home` 或 `GRILL_DISTILL_HOME` 隔离目录）。
* **严格只读抓取**：对 `~/.hermes/state.db` 使用只读模式打开并立即关闭，绝不干扰 Agent 正常写入；严格排除 WorkBuddy 的 `.file-rollback.ndjson` 等非对话文件。
* **防死循环标记**：后台调用本地 `hermes` / `codex` CLI 时自动注入 `[GRILL-DISTILL-INTERNAL-CURATOR]` 标记，扫描器会自动忽略自身产生的内部会话。
* **字符预算与备份**：每次更新 `USER.md` / `MEMORY.md` 前都会自动备份，并在超出预算（默认 4,000 / 8,000 字符）时从最旧条目开始修剪。

## 开源协议

MIT
