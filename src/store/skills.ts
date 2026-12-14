import fs from 'node:fs';
import path from 'node:path';
import { ensureHomeLayout } from './home.js';

export interface SkillProvenance {
  agent: string;
  sessionId: string;
  summary: string;
}

export interface PendingSkillInput {
  slug: string;
  name: string;
  description: string;
  whenToUse: string[];
  steps: string[];
  pitfalls: string[];
  provenance: SkillProvenance;
}

export interface SkillMeta {
  slug: string;
  name: string;
  description: string;
  status: 'pending' | 'approved';
  createdAt: string;
  approvedAt?: string;
  provenance: SkillProvenance;
}

export interface ListedSkill {
  slug: string;
  status: 'pending' | 'approved';
  dir: string;
  skillMdPath: string;
  meta: SkillMeta | null;
}

export interface SkillSyncTarget {
  agentId: string;
  skillDir: string | null;
  secondarySymlinkDir?: string | null;
  categoryDescription?: string;
}

export interface SyncSkillsResult {
  synced: Array<{ agentId: string; slug: string; destPath: string }>;
  skipped: Array<{ agentId: string; reason: string }>;
}

/**
 * Sanitizes an arbitrary slug into lowercase kebab-case safe for directory names.
 */
export function sanitizeSlug(rawSlug: string): string {
  const cleaned = rawSlug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || `distilled-skill-${Date.now()}`;
}

/**
 * Renders an agentskills.io-compatible SKILL.md document.
 */
export function renderSkillMarkdown(input: PendingSkillInput): string {
  const slug = sanitizeSlug(input.slug || input.name);
  const safeDesc = input.description.replace(/\r?\n+/g, ' ').trim();
  const whenLines =
    input.whenToUse.length > 0
      ? input.whenToUse.map((item) => `- ${item.trim()}`).join('\n')
      : '- When encountering the workflow described above.';
  const stepLines =
    input.steps.length > 0
      ? input.steps.map((step, idx) => `${idx + 1}. ${step.trim()}`).join('\n')
      : '1. Follow the distilled workflow carefully and verify outputs.';
  const pitfallLines =
    input.pitfalls.length > 0
      ? input.pitfalls.map((pit) => `- ${pit.trim()}`).join('\n')
      : '- Verify preconditions before mutating files or external state.';

  return `---
name: ${slug}
description: ${safeDesc}
---

# ${input.name}

> Distilled by grill-distill from ${input.provenance.agent} session \`${input.provenance.sessionId}\`.

## When to Use

${whenLines}

## Workflow

${stepLines}

## Guardrails & Pitfalls

${pitfallLines}
`;
}

/**
 * Stages a candidate skill inside <homeDir>/pending-skills/<slug>/ for user review.
 */
export function stagePendingSkill(
  homeDir: string,
  input: PendingSkillInput,
): { slug: string; dir: string; skillMdPath: string } {
  ensureHomeLayout(homeDir);
  const slug = sanitizeSlug(input.slug || input.name);
  const dir = path.join(homeDir, 'pending-skills', slug);
  fs.mkdirSync(dir, { recursive: true });

  const skillMdPath = path.join(dir, 'SKILL.md');
  fs.writeFileSync(skillMdPath, renderSkillMarkdown({ ...input, slug }), 'utf8');

  const meta: SkillMeta = {
    slug,
    name: input.name,
    description: input.description,
    status: 'pending',
    createdAt: new Date().toISOString(),
    provenance: input.provenance,
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');

  return { slug, dir, skillMdPath };
}

function readSkillsFromFolder(folder: string, status: 'pending' | 'approved'): ListedSkill[] {
  if (!fs.existsSync(folder)) return [];
  const entries = fs.readdirSync(folder, { withFileTypes: true });
  const results: ListedSkill[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(folder, entry.name);
    const skillMdPath = path.join(dir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) continue;

    let meta: SkillMeta | null = null;
    const metaPath = path.join(dir, 'meta.json');
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as SkillMeta;
      } catch {
        meta = null;
      }
    }

    results.push({
      slug: entry.name,
      status,
      dir,
      skillMdPath,
      meta,
    });
  }

  return results.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Lists both pending and approved skills stored under homeDir.
 */
export function listSkills(homeDir: string): {
  pending: ListedSkill[];
  approved: ListedSkill[];
} {
  ensureHomeLayout(homeDir);
  return {
    pending: readSkillsFromFolder(path.join(homeDir, 'pending-skills'), 'pending'),
    approved: readSkillsFromFolder(path.join(homeDir, 'skills'), 'approved'),
  };
}

/**
 * Approves a pending skill, promoting it to <homeDir>/skills/<slug>/ and syncing to target directories.
 */
export function approveSkill(
  homeDir: string,
  rawSlug: string,
  targets: SkillSyncTarget[] = [],
): { slug: string; approvedDir: string; syncResult: SyncSkillsResult } {
  ensureHomeLayout(homeDir);
  const slug = sanitizeSlug(rawSlug);
  const pendingDir = path.join(homeDir, 'pending-skills', slug);
  if (!fs.existsSync(path.join(pendingDir, 'SKILL.md'))) {
    throw new Error(`Pending skill "${slug}" not found in ${path.join(homeDir, 'pending-skills')}`);
  }

  const approvedDir = path.join(homeDir, 'skills', slug);
  fs.mkdirSync(approvedDir, { recursive: true });
  fs.copyFileSync(path.join(pendingDir, 'SKILL.md'), path.join(approvedDir, 'SKILL.md'));

  const pendingMetaPath = path.join(pendingDir, 'meta.json');
  if (fs.existsSync(pendingMetaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(pendingMetaPath, 'utf8')) as SkillMeta;
      meta.status = 'approved';
      meta.approvedAt = new Date().toISOString();
      fs.writeFileSync(
        path.join(approvedDir, 'meta.json'),
        JSON.stringify(meta, null, 2) + '\n',
        'utf8',
      );
    } catch {
      // Ignore corrupt optional metadata
    }
  }

  fs.rmSync(pendingDir, { recursive: true, force: true });

  const syncResult = syncApprovedSkills(homeDir, targets, { dryRun: false });
  return { slug, approvedDir, syncResult };
}

/**
 * Rejects and removes a pending skill from <homeDir>/pending-skills/<slug>.
 */
export function rejectSkill(homeDir: string, rawSlug: string): { slug: string; removed: boolean } {
  ensureHomeLayout(homeDir);
  const slug = sanitizeSlug(rawSlug);
  const pendingDir = path.join(homeDir, 'pending-skills', slug);
  if (!fs.existsSync(pendingDir)) {
    return { slug, removed: false };
  }
  fs.rmSync(pendingDir, { recursive: true, force: true });
  return { slug, removed: true };
}

/**
 * Syncs approved skills (plus optional extra skill folders such as the bundled grill-distill skill)
 * into all target agent skill directories.
 */
export function syncApprovedSkills(
  homeDir: string,
  targets: SkillSyncTarget[],
  options: { dryRun?: boolean; extraSkillDirs?: Array<{ slug: string; sourceDir: string }> } = {},
): SyncSkillsResult {
  ensureHomeLayout(homeDir);
  const { approved } = listSkills(homeDir);
  const allSkills: Array<{ slug: string; sourceDir: string }> = approved.map((s) => ({
    slug: s.slug,
    sourceDir: s.dir,
  }));

  for (const extra of options.extraSkillDirs ?? []) {
    if (fs.existsSync(path.join(extra.sourceDir, 'SKILL.md'))) {
      allSkills.push(extra);
    }
  }

  const synced: SyncSkillsResult['synced'] = [];
  const skipped: SyncSkillsResult['skipped'] = [];

  for (const target of targets) {
    if (!target.skillDir) {
      skipped.push({ agentId: target.agentId, reason: 'No skill directory configured' });
      continue;
    }

    if (!options.dryRun) {
      fs.mkdirSync(target.skillDir, { recursive: true });
      if (target.categoryDescription) {
        const descPath = path.join(target.skillDir, 'DESCRIPTION.md');
        if (!fs.existsSync(descPath)) {
          fs.writeFileSync(descPath, target.categoryDescription, 'utf8');
        }
      }
    }

    for (const skill of allSkills) {
      const destSkillDir = path.join(target.skillDir, skill.slug);
      const destSkillMd = path.join(destSkillDir, 'SKILL.md');

      if (!options.dryRun) {
        fs.mkdirSync(destSkillDir, { recursive: true });
        fs.copyFileSync(path.join(skill.sourceDir, 'SKILL.md'), destSkillMd);

        if (target.secondarySymlinkDir && fs.existsSync(target.secondarySymlinkDir)) {
          const linkPath = path.join(target.secondarySymlinkDir, skill.slug);
          try {
            if (!fs.existsSync(linkPath)) {
              const relTarget = path.relative(target.secondarySymlinkDir, destSkillDir);
              fs.symlinkSync(relTarget, linkPath, 'dir');
            }
          } catch {
            // Fall back to copy if symlink creation fails
            fs.mkdirSync(linkPath, { recursive: true });
            fs.copyFileSync(
              path.join(skill.sourceDir, 'SKILL.md'),
              path.join(linkPath, 'SKILL.md'),
            );
          }
        }
      }

      synced.push({
        agentId: target.agentId,
        slug: skill.slug,
        destPath: destSkillMd,
      });
    }
  }

  return { synced, skipped };
}
