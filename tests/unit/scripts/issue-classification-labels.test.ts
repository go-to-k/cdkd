import { describe, it, expect, vi } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each case spawns Node, which can exceed Vitest's 5 s default on CI; this bound only stops hangs.
vi.setConfig({ testTimeout: 60_000 });

import {
  FIELDS,
  TOKENS,
  classificationValue,
  conflicts,
  decide,
  formatConflictComment,
  labelFor,
  labelsToApply,
} from '../../../scripts/check-issue-classification-labels.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const SCRIPT = join(REPO_ROOT, 'scripts/check-issue-classification-labels.ts');

const BODY_BOTH = [
  'The provider drops the field.',
  '',
  'Session-fit: next (not this session) -- needs a new fixture',
  'Severity: high -- deploy silently ships a resource missing the property',
  'Effort: large (L) -- a new integ fixture has to be written',
  'Estimate: ~3 h+ -- the fixture deploys a NAT gateway',
].join('\n');

const BODY_PACKED = [
  'The old packed shape.',
  '',
  'Session-fit: next (not this session) -- Effort: ~1-3 h',
  'Severity: medium -- one provider is missing a property',
].join('\n');

function runCli(doc: unknown, ...flags: string[]): { status: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), 'issue-classification-'));
  const file = join(dir, 'subject.json');
  writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
  try {
    const stdout = execFileSync('node', [SCRIPT, file, ...flags], { encoding: 'utf8' });
    return { status: 0, stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    return { status: e.status ?? -1, stdout: e.stdout ?? '' };
  }
}

describe('the closed token sets', () => {
  it('mirrors ONLY severity and effort', () => {
    expect(FIELDS).toEqual(['severity', 'effort']);
    expect(Object.keys(TOKENS).sort()).toEqual(['effort', 'severity']);
  });

  it('carries exactly the documented tokens', () => {
    expect(TOKENS.severity).toEqual(['high', 'medium', 'low']);
    expect(TOKENS.effort).toEqual(['small', 'medium', 'large']);
  });

  it('spells labels with the prefixed full word, never an initial', () => {
    expect(labelFor('severity', 'low')).toBe('severity:low');
    expect(labelFor('effort', 'large')).toBe('effort:large');
  });

  it('does not confuse the shared `medium` token between the two fields', () => {
    const d = decide('Severity: medium -- x\nEffort: medium -- y', []);
    expect(d.map((x) => x.label)).toEqual(['severity:medium', 'effort:medium']);
  });
});

describe('classificationValue', () => {
  it('reads both fields out of the canonical body', () => {
    expect(classificationValue(BODY_BOTH, 'severity')).toBe('high');
    expect(classificationValue(BODY_BOTH, 'effort')).toBe('large');
  });

  it('is case-insensitive on the key and lower-cases the value', () => {
    expect(classificationValue('SEVERITY: HIGH -- x', 'severity')).toBe('high');
    expect(classificationValue('severity: High -- x', 'severity')).toBe('high');
  });

  it('accepts a tab after the colon', () => {
    expect(classificationValue('Severity:\thigh -- x', 'severity')).toBe('high');
  });

  it('requires AT LEAST ONE space after the colon', () => {
    expect(classificationValue('severity:high', 'severity')).toBeNull();
    expect(classificationValue('effort:large', 'effort')).toBeNull();
  });

  it('does not read a label SPELLING mentioned in the body as a classification', () => {
    expect(classificationValue('add a `severity:high` label to the tracker', 'severity')).toBeNull();
    expect(
      classificationValue('run `gh issue edit 4 --add-label effort:large`', 'effort'),
    ).toBeNull();
  });

  it('requires a non-alphanumeric after the token', () => {
    expect(classificationValue('Severity: highly unusual behaviour', 'severity')).toBeNull();
    expect(classificationValue('Effort: smallish', 'effort')).toBeNull();
    expect(classificationValue('Effort: largely done', 'effort')).toBeNull();
  });

  it('accepts a token at end of line and end of string', () => {
    expect(classificationValue('Severity: low', 'severity')).toBe('low');
    expect(classificationValue('Severity: low\nmore text', 'severity')).toBe('low');
  });

  it('accepts the parenthesised effort shorthand', () => {
    expect(classificationValue('Effort: small (S) -- unit tests only', 'effort')).toBe('small');
    expect(classificationValue('Effort: large (L) -- a new fixture', 'effort')).toBe('large');
  });

  it('requires the key and its value to share a LINE', () => {
    expect(classificationValue('Severity:\nhigh -- x', 'severity')).toBeNull();
  });

  it('takes the FIRST match, matching the hook\'s `head -1`', () => {
    expect(classificationValue('Severity: low -- x\nSeverity: high -- y', 'severity')).toBe('low');
  });

  it('reads no Effort from the old packed DURATION shape', () => {
    expect(classificationValue(BODY_PACKED, 'effort')).toBeNull();
    expect(classificationValue(BODY_PACKED, 'severity')).toBe('medium');
  });

  it('reads nothing from a body with no classification lines', () => {
    const body = 'Just a feature request, no classification lines.';
    expect(classificationValue(body, 'severity')).toBeNull();
    expect(classificationValue(body, 'effort')).toBeNull();
  });

  it('does not mirror Session-fit or Estimate', () => {
    const body = 'Session-fit: now -- do it\nEstimate: ~3 h -- the fixture deploys a NAT gateway';
    expect(decide(body, [])).toEqual([]);
  });
});

describe('decide', () => {
  it('is satisfied when both labels are already present', () => {
    const d = decide(BODY_BOTH, ['bug', 'severity:high', 'effort:large']);
    expect(d.map((x) => x.action)).toEqual(['satisfied', 'satisfied']);
    expect(labelsToApply(d)).toEqual([]);
    expect(conflicts(d)).toEqual([]);
  });

  it('applies both when the issue carries neither', () => {
    const d = decide(BODY_BOTH, ['bug']);
    expect(labelsToApply(d)).toEqual(['severity:high', 'effort:large']);
    expect(conflicts(d)).toEqual([]);
  });

  it('applies only the missing one', () => {
    const d = decide(BODY_BOTH, ['severity:high']);
    expect(labelsToApply(d)).toEqual(['effort:large']);
  });

  it('REPORTS rather than overwrites when a label contradicts the body', () => {
    const d = decide(BODY_BOTH, ['severity:low', 'effort:large']);
    const bad = conflicts(d);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.field).toBe('severity');
    expect(bad[0]!.stated).toBe('high');
    expect(bad[0]!.existing).toEqual(['severity:low']);
    expect(labelsToApply(d)).toEqual([]);
  });

  it('never removes a label, even a contradicting one', () => {
    const d = decide(BODY_BOTH, ['severity:low', 'effort:small']);
    expect(Object.keys(d[0]!)).not.toContain('remove');
    expect(d.every((x) => x.action !== 'apply')).toBe(true);
  });

  it('treats a case-variant family label as a conflict, not a second label', () => {
    const d = decide('Severity: high -- x', ['Severity:High']);
    expect(d[0]!.action).toBe('conflict');
    expect(labelsToApply(d)).toEqual([]);
  });

  it('decides nothing for a body that states nothing', () => {
    expect(decide('Just a feature request.', ['bug'])).toEqual([]);
    expect(decide('', [])).toEqual([]);
  });

  it('handles one field stated and the other not', () => {
    const d = decide('Severity: low -- tidiness only', []);
    expect(d).toHaveLength(1);
    expect(d[0]!.label).toBe('severity:low');
  });
});

describe('the conflict comment', () => {
  it('names both sides and states that nothing was changed', () => {
    const d = decide(BODY_BOTH, ['severity:low']);
    const comment = formatConflictComment(d);
    expect(comment).toContain('Severity: high');
    expect(comment).toContain('severity:low');
    expect(comment).toContain('was NOT changed');
    expect(comment).toContain('Session-fit');
    expect(comment).toContain('Estimate');
    expect(comment).toContain('AGENTS.md');
  });

  it('does not tell the author which side is right', () => {
    const comment = formatConflictComment(decide(BODY_BOTH, ['severity:low']));
    expect(comment).toContain('whichever is stale');
  });
});

describe('the CLI, as the workflow invokes it', () => {
  it('exits 1 on a real contradiction', () => {
    const { status, stdout } = runCli(
      { kind: 'issue', number: 4, title: 'x', body: BODY_BOTH, labels: ['severity:low'] },
      '--json',
    );
    expect(status).toBe(1);
    expect(JSON.parse(stdout).conflicts).toHaveLength(1);
  });

  it('exits 0 and lists the labels to apply', () => {
    const { status, stdout } = runCli(
      { kind: 'issue', number: 4, title: 'x', body: BODY_BOTH, labels: [] },
      '--json',
    );
    expect(status).toBe(0);
    expect(JSON.parse(stdout).apply).toEqual(['severity:high', 'effort:large']);
  });

  it('does not read the TITLE as a classification', () => {
    const { status, stdout } = runCli(
      {
        kind: 'issue',
        number: 4,
        title: 'Severity: high pages fail on retry',
        body: 'Severity: low -- tidiness only',
        labels: ['severity:low'],
      },
      '--json',
    );
    expect(status).toBe(0);
    expect(JSON.parse(stdout).apply).toEqual([]);
    expect(JSON.parse(stdout).conflicts).toEqual([]);
  });

  it('prints nothing in --comment mode when there is no conflict', () => {
    const { status, stdout } = runCli(
      { kind: 'issue', number: 4, title: 'x', body: BODY_BOTH, labels: [] },
      '--comment',
    );
    expect(status).toBe(0);
    expect(stdout.trim()).toBe('');
  });

  it('prints the conflict comment in --comment mode', () => {
    const { status, stdout } = runCli(
      { kind: 'issue', number: 4, title: 'x', body: BODY_BOTH, labels: ['effort:small'] },
      '--comment',
    );
    expect(status).toBe(1);
    expect(stdout).toContain('effort:small');
  });

  it('exits 2, never 0, when the subject cannot be read', () => {
    expect(runCli('{ not json').status).toBe(2);
  });
});
