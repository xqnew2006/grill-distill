import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MEMORY_MD, DEFAULT_USER_MD, ensureHomeLayout } from './home.js';

export type MemoryTarget = 'USER.md' | 'MEMORY.md';

export interface MemoryFiles {
  userMd: string;
  memoryMd: string;
}

export interface MemoryUpdateInput {
  addOrUpdate: string[];
  removeOutdated?: string[];
}

export interface MemoryUpdateResult {
  target: MemoryTarget;
  added: string[];
  removed: string[];
  prunedForBudget: number;
  finalChars: number;
  backupPath?: string;
}

/**
 * Reads USER.md and MEMORY.md from homeDir.
 */
export function readMemoryFiles(homeDir: string): MemoryFiles {
  ensureHomeLayout(homeDir);
  const userMd = fs.readFileSync(path.join(homeDir, 'USER.md'), 'utf8');
  const memoryMd = fs.readFileSync(path.join(homeDir, 'MEMORY.md'), 'utf8');
  return { userMd, memoryMd };
}

function normalizeBulletText(text: string): string {
  return text
    .replace(/^[-*]\s+/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function formatBullet(text: string): string {
  const cleaned = text.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim();
  return `- ${cleaned}`;
}

function splitHeaderAndBullets(content: string, fallbackHeader: string): {
  header: string;
  bullets: string[];
} {
  const lines = content.split(/\r?\n/);
  const headerLines: string[] = [];
  const bullets: string[] = [];
  let seenBullet = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!seenBullet && !trimmed.startsWith('- ') && !trimmed.startsWith('* ')) {
      headerLines.push(line);
      continue;
    }
    if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
      seenBullet = true;
      bullets.push(formatBullet(trimmed));
    } else if (seenBullet && trimmed.length > 0 && bullets.length > 0) {
      // Preserve single-line continuation by collapsing into previous bullet
      bullets[bullets.length - 1] = `${bullets[bullets.length - 1]} ${trimmed}`;
    }
  }

  let header = headerLines.join('\n').trimEnd();
  if (!header) {
    header = fallbackHeader.trimEnd();
  }
  return { header, bullets };
}

/**
 * Extracts normalized bullet lines from a markdown memory file.
 */
export function extractMemoryBullets(markdown: string): string[] {
  return splitHeaderAndBullets(markdown, '').bullets.map((b) => b.replace(/^-\s+/, ''));
}

/**
 * Applies incremental add/remove updates to USER.md or MEMORY.md with backup and char budget pruning.
 */
export function applyMemoryUpdates(
  homeDir: string,
  target: MemoryTarget,
  updates: MemoryUpdateInput,
  maxChars: number,
): MemoryUpdateResult {
  ensureHomeLayout(homeDir);
  const targetPath = path.join(homeDir, target);
  const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : '';

  let backupPath: string | undefined;
  if (existing.trim().length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(homeDir, 'backups', `${stamp}-${target}`);
    fs.writeFileSync(backupPath, existing, 'utf8');
  }

  const fallbackHeader = target === 'USER.md' ? DEFAULT_USER_MD : DEFAULT_MEMORY_MD;
  const { header, bullets } = splitHeaderAndBullets(existing, fallbackHeader);

  const removeSet = new Set(
    (updates.removeOutdated ?? []).map((item) => normalizeBulletText(item)).filter(Boolean),
  );

  const removed: string[] = [];
  const kept: string[] = [];
  const seenNormalized = new Set<string>();

  for (const bullet of bullets) {
    const norm = normalizeBulletText(bullet);
    if (!norm) continue;
    // Match exact or substring match for outdated entries so LLM paraphrases still prune cleanly
    const shouldRemove = Array.from(removeSet).some(
      (rem) => norm === rem || (rem.length >= 12 && norm.includes(rem)),
    );
    if (shouldRemove) {
      removed.push(bullet);
      continue;
    }
    if (!seenNormalized.has(norm)) {
      seenNormalized.add(norm);
      kept.push(bullet);
    }
  }

  const added: string[] = [];
  for (const rawItem of updates.addOrUpdate) {
    const clean = rawItem.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const norm = normalizeBulletText(clean);
    if (!seenNormalized.has(norm)) {
      seenNormalized.add(norm);
      const formatted = formatBullet(clean);
      kept.push(formatted);
      added.push(formatted);
    }
  }

  // Enforce maxChars budget by pruning oldest bullets from the top while keeping header intact
  const render = (items: string[]) =>
    items.length > 0 ? `${header}\n\n${items.join('\n')}\n` : `${header}\n`;

  let prunedForBudget = 0;
  let rendered = render(kept);
  while (rendered.length > maxChars && kept.length > 0) {
    kept.shift();
    prunedForBudget += 1;
    rendered = render(kept);
  }

  // If even header alone exceeds budget (unlikely), ensure we still return valid string
  if (rendered.length > maxChars && kept.length === 0) {
    rendered = rendered.slice(0, maxChars);
  }

  fs.writeFileSync(targetPath, rendered, 'utf8');

  return {
    target,
    added,
    removed,
    prunedForBudget,
    finalChars: rendered.length,
    backupPath,
  };
}
