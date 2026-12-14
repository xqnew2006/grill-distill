---
name: grill-distill
description: Run a quick pre-execution "Grilling Me" clarification and memory-aware prompt enhancement BEFORE coding on ambiguous first-turn requests, and record durable user preferences across sessions.
---

# Grill & Distill Protocol

Follow this workflow whenever the user gives a broad, ambiguous, or multi-step request on the first turn of a task:

## 1. Pre-Prompt Grilling (`grill_request`)

1. Before editing files or launching deep implementation, call the MCP tool `grill_request` with:
   - `rawRequest`: the user's exact request
   - `projectCwd`: the active workspace path (if known)
2. Present the returned clarifying questions concisely to the user (with the `(Recommended)` default clearly marked).
3. Wait for the user's answers before writing code.
   - Skip this step if the request is a simple one-line factual question or the user explicitly says "don't ask, just do it".

## 2. Memory-Aware Prompt Enhancement (`enhance_prompt`)

1. Once the user answers the grilling questions, call the MCP tool `enhance_prompt` with:
   - `rawRequest`: the original request
   - `grillAnswers`: a key-value map (or summary string) of the user's answers
   - `projectCwd`: the active workspace path
2. Use the returned 6-part Enhanced Prompt (which incorporates `USER.md` preferences and `MEMORY.md` project lessons) as your execution specification.

## 3. Recording Durable Preferences (`remember_preference`)

- Whenever the user states a standing preference (e.g., "Always use `uv` instead of `pip`" or "Never delete unrelated comments"), call `remember_preference` with `target: "user"` or `target: "memory"` so every future session and agent inherits it automatically.
