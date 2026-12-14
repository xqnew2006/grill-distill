import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { INTERNAL_MARKER } from '../adapters/types.js';
import { GrillDistillConfig } from '../store/home.js';

export interface LlmDriver {
  completeJson<T, D extends z.ZodTypeDef = z.ZodTypeDef, I = unknown>(
    systemPrompt: string,
    userPrompt: string,
    schema: z.ZodType<T, D, I>,
  ): Promise<{ data: T; backend: string }>;
  completeText(systemPrompt: string, userPrompt: string): Promise<{ text: string; backend: string }>;
  describeAvailability(): {
    apiConfigured: boolean;
    apiLabel?: string;
    cliAvailable: string[];
  };
}

interface ApiEndpointConfig {
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

/**
 * Resolves the first configured OpenAI-compatible API endpoint from config or environment.
 */
export function resolveApiEndpoint(config?: GrillDistillConfig): ApiEndpointConfig | null {
  const customEnvName = config?.llm.apiKeyEnv?.trim();
  if (customEnvName && process.env[customEnvName]?.trim()) {
    return {
      label: `api:${config?.llm.model || customEnvName}`,
      baseUrl: (config?.llm.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: process.env[customEnvName]!.trim(),
      model: config?.llm.model || 'gpt-4o-mini',
    };
  }

  if (process.env.GRILL_DISTILL_API_KEY?.trim()) {
    const model = config?.llm.model || process.env.GRILL_DISTILL_MODEL?.trim() || 'gpt-4o-mini';
    const baseUrl = (
      config?.llm.baseUrl ||
      process.env.GRILL_DISTILL_BASE_URL?.trim() ||
      'https://api.openai.com/v1'
    ).replace(/\/+$/, '');
    return {
      label: `api:${model}`,
      baseUrl,
      apiKey: process.env.GRILL_DISTILL_API_KEY.trim(),
      model,
    };
  }

  if (process.env.GEMINI_API_KEY?.trim()) {
    return {
      label: `api:${config?.llm.model || 'gemini-2.5-flash'}`,
      baseUrl: (
        config?.llm.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai'
      ).replace(/\/+$/, ''),
      apiKey: process.env.GEMINI_API_KEY.trim(),
      model: config?.llm.model || 'gemini-2.5-flash',
    };
  }

  if (process.env.OPENAI_API_KEY?.trim()) {
    return {
      label: `api:${config?.llm.model || 'gpt-4o-mini'}`,
      baseUrl: (config?.llm.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: process.env.OPENAI_API_KEY.trim(),
      model: config?.llm.model || 'gpt-4o-mini',
    };
  }

  if (process.env.DEEPSEEK_API_KEY?.trim()) {
    return {
      label: `api:${config?.llm.model || 'deepseek-chat'}`,
      baseUrl: (config?.llm.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
      apiKey: process.env.DEEPSEEK_API_KEY.trim(),
      model: config?.llm.model || 'deepseek-chat',
    };
  }

  if (process.env.OLLAMA_MODEL?.trim()) {
    return {
      label: `api:ollama/${process.env.OLLAMA_MODEL.trim()}`,
      baseUrl: (config?.llm.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, ''),
      apiKey: 'ollama',
      model: process.env.OLLAMA_MODEL.trim(),
    };
  }

  return null;
}

/**
 * Extracts and parses the first balanced JSON object from raw LLM text.
 */
export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    // Locate balanced { ... } substring
    const start = candidate.indexOf('{');
    if (start === -1) {
      throw new Error('No JSON object found in LLM response');
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            return JSON.parse(candidate.slice(start, i + 1));
          }
        }
      }
    }
    throw new Error('Unterminated JSON object in LLM response');
  }
}

function findBinary(name: 'hermes' | 'codex'): string | null {
  if (process.env.GRILL_DISTILL_NO_CLI === '1') return null;

  const extraPaths =
    name === 'hermes'
      ? [path.join(os.homedir(), '.local', 'bin', 'hermes')]
      : ['/usr/lib/chatgpt/resources/codex', path.join(os.homedir(), '.local', 'bin', 'codex')];

  for (const candidate of extraPaths) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const out = execFileSync('which', [name], { encoding: 'utf8', timeout: 3000 }).trim();
    if (out) return out.split(/\r?\n/)[0].trim();
  } catch {
    // Not in PATH
  }
  return null;
}

export class DualModeLlmDriver implements LlmDriver {
  constructor(private readonly config?: GrillDistillConfig) {}

  describeAvailability(): {
    apiConfigured: boolean;
    apiLabel?: string;
    cliAvailable: string[];
  } {
    const api = resolveApiEndpoint(this.config);
    const cliAvailable: string[] = [];
    for (const cli of this.config?.llm.cliPreference ?? ['hermes', 'codex']) {
      if (findBinary(cli)) cliAvailable.push(cli);
    }
    return {
      apiConfigured: Boolean(api),
      apiLabel: api?.label,
      cliAvailable,
    };
  }

  async completeText(
    systemPrompt: string,
    userPrompt: string,
  ): Promise<{ text: string; backend: string }> {
    const mode = this.config?.llm.mode ?? 'auto';
    const errors: string[] = [];

    if (mode === 'auto' || mode === 'api') {
      const endpoint = resolveApiEndpoint(this.config);
      if (endpoint) {
        try {
          const text = await this.callOpenAiCompatible(endpoint, systemPrompt, userPrompt);
          return { text, backend: endpoint.label };
        } catch (err) {
          errors.push(`API (${endpoint.label}): ${(err as Error).message}`);
          if (mode === 'api') {
            throw new Error(errors.join('; '));
          }
        }
      } else if (mode === 'api') {
        throw new Error(
          'LLM mode is set to "api", but no API key was found (set GEMINI_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, GRILL_DISTILL_API_KEY, or OLLAMA_MODEL).',
        );
      }
    }

    if (mode === 'auto' || mode === 'cli') {
      const cliOrder = this.config?.llm.cliPreference ?? ['hermes', 'codex'];
      for (const cliName of cliOrder) {
        const bin = findBinary(cliName);
        if (!bin) continue;
        try {
          const text = this.callLocalCli(cliName, bin, systemPrompt, userPrompt);
          return { text, backend: `cli:${cliName}` };
        } catch (err) {
          errors.push(`CLI (${cliName}): ${(err as Error).message}`);
        }
      }
    }

    throw new Error(
      errors.length > 0
        ? `All LLM backends failed: ${errors.join(' | ')}`
        : 'No LLM backend available (configure an API key or ensure hermes/codex CLI is installed).',
    );
  }

  async completeJson<T, D extends z.ZodTypeDef = z.ZodTypeDef, I = unknown>(
    systemPrompt: string,
    userPrompt: string,
    schema: z.ZodType<T, D, I>,
  ): Promise<{ data: T; backend: string }> {
    const jsonSystemPrompt = `${systemPrompt}\n\nCRITICAL: Respond with valid JSON ONLY. No markdown prose outside the JSON object.`;
    const { text, backend } = await this.completeText(jsonSystemPrompt, userPrompt);
    const parsed = extractJsonObject(text);
    const validated = schema.parse(parsed);
    return { data: validated, backend };
  }

  private async callOpenAiCompatible(
    endpoint: ApiEndpointConfig,
    systemPrompt: string,
    userPrompt: string,
  ): Promise<string> {
    const url = `${endpoint.baseUrl}/chat/completions`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint.apiKey}`,
      },
      body: JSON.stringify({
        model: endpoint.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(60000),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status}: ${body.slice(0, 240)}`);
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw new Error('Empty response content from chat/completions');
    }
    return content;
  }

  private callLocalCli(
    cliName: 'hermes' | 'codex',
    binPath: string,
    systemPrompt: string,
    userPrompt: string,
  ): string {
    // Always prepend INTERNAL_MARKER so our own session scanner ignores this invocation
    const combinedPrompt = `${INTERNAL_MARKER}\n\n${systemPrompt}\n\n---\n\n${userPrompt}`;
    const childEnv = {
      ...process.env,
      GRILL_DISTILL_INTERNAL: '1',
    };

    if (cliName === 'hermes') {
      const tmpFile = path.join(
        os.tmpdir(),
        `grill-distill-${process.pid}-${Date.now()}.txt`,
      );
      fs.writeFileSync(tmpFile, combinedPrompt, 'utf8');
      try {
        const res = spawnSync(
          binPath,
          ['chat', '--oneshot', '-Q', '--ignore-rules', '-t', '', '--query-file', tmpFile],
          {
            encoding: 'utf8',
            env: childEnv,
            timeout: 120000,
            maxBuffer: 4 * 1024 * 1024,
          },
        );
        if (res.status !== 0) {
          throw new Error((res.stderr || res.stdout || `exit ${res.status}`).slice(0, 240));
        }
        const out = (res.stdout || '').trim();
        if (!out) throw new Error('Empty output from hermes CLI');
        return out;
      } finally {
        fs.rmSync(tmpFile, { force: true });
      }
    }

    // codex exec --skip-git-repo-check -
    const res = spawnSync(binPath, ['exec', '--skip-git-repo-check', '-'], {
      input: combinedPrompt,
      encoding: 'utf8',
      env: childEnv,
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (res.status !== 0) {
      throw new Error((res.stderr || res.stdout || `exit ${res.status}`).slice(0, 240));
    }
    const out = (res.stdout || '').trim();
    if (!out) throw new Error('Empty output from codex CLI');
    return out;
  }
}
