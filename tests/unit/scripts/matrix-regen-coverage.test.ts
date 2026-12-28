import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const CI_YML = join(REPO_ROOT, '.github/workflows/ci.yml');
const VITE_CONFIG = join(REPO_ROOT, 'vite.config.ts');

function ciStalenessGuardTasks(): Set<string> {
  const yml = readFileSync(CI_YML, 'utf8');
  const tasks = new Set<string>();

  for (const block of yml.split(/^ {6}- /m)) {
    if (!/git diff --quiet/.test(block)) continue;
    for (const rawLine of block.split('\n')) {
      const line = rawLine.trim();
      // Count only real `vp run` lines: comments and `::error::` echoes name tasks the step does
      // not run.
      if (!line.startsWith('vp run ')) continue;
      const task = line.slice('vp run '.length).trim();
      if (task.endsWith(':check')) continue;
      tasks.add(task);
    }
  }
  return tasks;
}

function aggregateTasks(): Set<string> {
  const config = readFileSync(VITE_CONFIG, 'utf8');
  const block = /'gen:all-matrices':\s*\{[\s\S]*?\n {6}\},/.exec(config);
  expect(block, 'gen:all-matrices task not found in vite.config.ts').not.toBeNull();
  return new Set([...block![0].matchAll(/'vp run ([a-z][a-z0-9:-]*)'/g)].map((m) => m[1]!));
}

describe('CI regenerates through gen:all-matrices (#1417)', () => {
  it('parses a staleness guard out of ci.yml', () => {
    expect(ciStalenessGuardTasks().size).toBeGreaterThanOrEqual(1);
  });

  // Pinned, not floored: CI has no other list, so a generator dropped from the aggregate silently
  // goes unchecked.
  it('chains exactly the generators CI regenerates through it', () => {
    expect([...aggregateTasks()].sort()).toEqual(
      [
        'cli-flag-coverage',
        'gen:async-operation-waits',
        'gen:closed-object-members',
        'format',
        'gen:drift-readback-coverage',
        'gen:enrichment-coverage',
        'gen:cc-update-measurements',
        'gen:getatt-attributes',
        'gen:credential-attributes',
        'gen:handler-timeouts',
        'gen:stack-tag-targets',
        'gen:held-key-creates',
        'gen:unreviewed-safety',
        'gen:in-place-attr-coverage',
        'gen:nested-key-coverage',
        'gen:nested-required',
        'gen:property-shape',
        'gen:property-scalar-types',
        'gen:property-coverage',
        'gen:property-removals',
        'gen:provider-replace-branches',
        'gen:ref-segment-coverage',
        'gen:rollback-outcomes',
        'gen:sdk-attr-coverage',
        'gen:sdk-create-defaults',
        'gen:top-level-required',
        'gen:spec-replacement-properties',
        'gen:unsupported-types',
        'gen:unordered-paths',
        'gen:update-path-coverage',
        'gen:update-wrap-coverage',
        'integ-coverage',
        'integ-ledger-normalize',
        'scenario-coverage',
      ].sort(),
    );
  });

  it('every task CI regenerates is the aggregate itself', () => {
    const direct = [...ciStalenessGuardTasks()].filter((t) => t !== 'gen:all-matrices').sort();
    expect(
      direct,
      `CI runs these generators in a staleness guard of their own. Regenerate ` +
        `through \`vp run gen:all-matrices\` instead, and register the generator ` +
        `in that task in vite.config.ts, so the contributor's step and CI's ` +
        `cannot drift:\n  ${direct.join('\n  ')}`
    ).toEqual([]);
  });

  it('the verify-pr skill regenerates via the aggregate task', () => {
    const skill = readFileSync(join(REPO_ROOT, '.claude/skills/verify-pr/SKILL.md'), 'utf8');
    expect(skill).toContain('vp run gen:all-matrices');
  });
});
