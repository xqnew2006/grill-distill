# `grill-distill`

[![CI](https://github.com/xqnew2006/grill-distill/actions/workflows/ci.yml/badge.svg)](https://github.com/xqnew2006/grill-distill/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/grill-distill)](https://www.npmjs.com/package/grill-distill)
[![npm downloads](https://img.shields.io/npm/dw/grill-distill)](https://www.npmjs.com/package/grill-distill)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Grill before you prompt. Distill while you sleep.**

[English](README.md) | [简体中文](README.zh-CN.md)

`grill-distill` is a universal **MCP Server + CLI + 10-hour Post-Session Curator** that bridges two missing pieces across AI coding agents (**Antigravity**, **Codex CLI**, **Hermes Agent**, **WorkBuddy**, and **Claude Code**):

1. **Before Execution (`Grill -> Enhance`)**: Stops vague first-turn prompts from derailing your agent. It first **grills you** with 2–4 sharp clarifying questions (automatically skipping preferences already recorded in `USER.md` / `MEMORY.md`), then synthesizes your answers into a structured, memory-aware 6-part production prompt.
2. **After Idle Sleep (`10h REM Distillation`)**: Monitors transcripts across all your installed agents in strict **read-only** mode. Once a session sits idle for **10 hours** (confirming you're truly done), it wakes up, summarizes the session, updates your shared `USER.md` & `MEMORY.md`, and stages reusable `SKILL.md` candidates for your approval.

---

## How It Works

```mermaid
flowchart LR
    U["Raw User Request"] --> G["1. grill_request\n(Skip known USER.md/MEMORY.md)"]
    G --> Q["2. User Answers\n2-4 Clarifying Choices"]
    Q --> E["3. enhance_prompt\n(6-Part Production Prompt)"]
    E --> A["Any Coding Agent\n(Antigravity / Codex / Hermes / WorkBuddy / Claude)"]
    A --> W["10h Idle Window\n(Read-Only Transcript Scan)"]
    W --> D["4. Post-Session Distiller\n(API or Local CLI Fallback)"]
    D --> M["Auto-Update\nUSER.md & MEMORY.md"]
    D --> S["Stage Pending SKILL.md\n(Approval-Gated Sync)"]
    M --> G
    S --> A
```

---

## Supported Agents

| Agent | Session Source (Read-Only) | Skill Sync Target | MCP Setup |
| :--- | :--- | :--- | :--- |
| **Antigravity** | `~/.gemini/antigravity/brain/*/transcript.jsonl` | `~/.agents/skills/` (+ `~/.gemini/config/skills/` symlink) | Auto-merge JSON with `.bak` backup |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl` | `~/.codex/skills/` | Auto-merge `~/.codex/config.toml` with `.bak` backup |
| **Hermes Agent** | `~/.hermes/state.db` (`readOnly` SQLite) | `~/.hermes/skills/grill-distill/` | Auto-merge `~/.hermes/config.yaml` with `.bak` backup |
| **WorkBuddy** | `~/.workbuddy/projects/**/*.jsonl` | `~/.workbuddy/skills/` | Auto-merge `~/.workbuddy/mcp.json` with `.bak` backup |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | `~/.claude/skills/` | Auto-merge `~/.claude.json` with `.bak` backup |

---

## Quickstart

### 1. Zero-Config Install Directly from GitHub (or npm)

No npm registry account needed — anyone can run or install directly from GitHub:

```bash
# Run directly without cloning
npx --yes github:xqnew2006/grill-distill install --dry-run

# Or install globally once
npm install -g github:xqnew2006/grill-distill
grill-distill install
```

*(If published to npm: `npx grill-distill install --dry-run` / `npx grill-distill install`.)*

### 2. Run the Interactive `Grill -> Enhance` Gateway in Your Terminal

```bash
npx grill-distill prompt "Build a webhook relay service"
```

1. `grill-distill` inspects your workspace (`package.json`, `tsconfig.json`, `pyproject.toml`, etc.) and reads `~/.grill-distill/USER.md` + `MEMORY.md`.
2. It asks 2–4 high-leverage multiple-choice questions **before** prompt enhancement.
3. It outputs a ready-to-paste 6-section production prompt.

### 3. Scan Sessions Across All Installed Agents

```bash
npx grill-distill scan
```

### 4. Run 10-Hour Distillation (or Test Immediately)

```bash
# Distill only sessions idle >= 10 hours
npx grill-distill distill

# Mark all past historical sessions as seen so only future conversations are distilled
npx grill-distill distill --baseline

# Force immediate distillation (dry-run preview first)
npx grill-distill distill --now --dry-run --allow-offline
```

### 5. Review & Approve Distilled Skills

New skills extracted from sessions are **never activated silently** — they wait in `~/.grill-distill/pending-skills/`:

```bash
npx grill-distill skills list
npx grill-distill skills show <slug>
npx grill-distill skills approve <slug>   # Promotes & syncs to all detected agents
npx grill-distill skills reject <slug>
```

### 6. Background 10-Hour Watcher Daemon

```bash
# Start background Node watcher
npx grill-distill daemon start
npx grill-distill daemon status
npx grill-distill daemon stop

# Or generate Linux systemd --user service & timer units
npx grill-distill daemon systemd
```

---

## MCP Tools Exposed (`grill-distill mcp`)

When connected via stdio MCP (`grill-distill mcp`), every compatible agent gets 4 tools:

- `grill_request`: Generates 2–4 clarifying questions before prompt enhancement, respecting known `USER.md` and `MEMORY.md` entries.
- `enhance_prompt`: Builds the 6-part memory-enriched production prompt from `rawRequest` + `grillAnswers`.
- `remember_preference`: Immediately persists a standing rule into `USER.md` or `MEMORY.md`.
- `distill_status`: Reports memory budget usage, daemon status, pending skills awaiting approval, and recent reports.

---

## Dual-Mode LLM Backend (for 10h Distillation & `--llm`)

`grill-distill` never locks you into one vendor:

1. **OpenAI-Compatible API (Preferred)**: Auto-detects `GRILL_DISTILL_API_KEY` (with `GRILL_DISTILL_BASE_URL` & `GRILL_DISTILL_MODEL`), `GEMINI_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, or `OLLAMA_MODEL`.
2. **Local Agent CLI Fallback**: If no API key is configured, falls back to local `hermes chat --oneshot` or `codex exec` with `[GRILL-DISTILL-INTERNAL-CURATOR]` loop protection so internal distillation calls are never re-distilled.

---

## Privacy, Safety & Local Sovereignty

- **100% Local**: All memories (`USER.md`, `MEMORY.md`), backups (`backups/`), pending skills (`pending-skills/`), and reports (`reports/`) live locally under `~/.grill-distill/` (override with `--home` or `GRILL_DISTILL_HOME`).
- **Strict Read-Only Ingestion**: Agent databases (`state.db`) and `.jsonl` transcripts are opened read-only and never modified.
- **Character Budgets & Backups**: Every memory update writes a timestamped backup first and prunes oldest bullets once `userMaxChars` (4,000) or `memoryMaxChars` (8,000) is reached.
- **Approval-Gated Skills**: Extracted skills require explicit `grill-distill skills approve <slug>` before syncing to your agents.

## License

MIT
