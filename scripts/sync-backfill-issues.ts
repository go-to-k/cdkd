/**
 * Do not import npm packages, directly or transitively: the workflow runs this with `run-install:
 * false`, so only `node:` builtins resolve.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUBISSUE_TYPE_MARKER_PREFIX,
  SUBISSUE_TYPE_MARKER_SUFFIX,
} from './diagnose-schema-refresh.mjs';

export const FETCH_LIMIT = 1000;

export const SUBISSUE_LABEL = 'backfill-type';

export const MARKER_PREFIX = SUBISSUE_TYPE_MARKER_PREFIX;

export const MARKER_SUFFIX = SUBISSUE_TYPE_MARKER_SUFFIX;

export interface PlannedType {
  type: string;
  count: number;
  title: string;
  body: string;
}

export interface Plan {
  types: PlannedType[];
}

export interface ExistingIssue {
  number: number;
  state: 'OPEN' | 'CLOSED';
  title: string;
  body: string;
}

export type Action =
  | { kind: 'create'; type: string; title: string; body: string }
  | { kind: 'update'; number: number; type: string; title: string; body: string }
  | { kind: 'close'; number: number; type: string };

/**
 * Keep all three checks (startsWith, endsWith, type class), or text binds to the wrong type. Strip
 * `\r`: web-UI edits store CRLF.
 */
export function readMarkerType(body: string): string | undefined {
  for (const line of body.replace(/\r/g, '').split('\n')) {
    if (!line.startsWith(MARKER_PREFIX) || !line.endsWith(MARKER_SUFFIX)) continue;
    const type = line.slice(MARKER_PREFIX.length, line.length - MARKER_SUFFIX.length);
    if (!/^[A-Z][\w:]+$/.test(type)) continue;
    return type;
  }
  return undefined;
}

export class ReconcileRefusal extends Error {}

const PREVIOUS_ISSUE_LINE = /\n\nPrevious issue: #(\d+)\s*$/;

export function withPreviousIssue(body: string, previous: number): string {
  return `${body.replace(/\n+$/, '')}\n\nPrevious issue: #${previous}\n`;
}

export function readPreviousIssue(body: string): number | undefined {
  const match = PREVIOUS_ISSUE_LINE.exec(body.replace(/\r/g, ''));
  return match ? Number(match[1]) : undefined;
}

/**
 * Closes come LAST, so a partial failure never closes an issue before the creates and updates have
 * happened.
 */
export function planReconciliation(
  plan: Plan,
  existing: ExistingIssue[],
  allowEmptyPlan = false
): Action[] {
  const byType = new Map<string, ExistingIssue>();
  const lastClosed = new Map<string, number>();
  const unmarked: number[] = [];
  for (const issue of existing) {
    const type = readMarkerType(issue.body);
    if (type === undefined) {
      if (issue.state === 'OPEN') unmarked.push(issue.number);
      continue;
    }
    if (issue.state === 'CLOSED') {
      lastClosed.set(type, Math.max(lastClosed.get(type) ?? 0, issue.number));
      continue;
    }
    const seen = byType.get(type);
    if (seen !== undefined) {
      throw new ReconcileRefusal(
        `issues #${seen.number} and #${issue.number} both carry the marker for ${type}. ` +
          'Refusing to guess which one is the live sub-issue — close or unlabel one and re-run.'
      );
    }
    byType.set(type, issue);
  }

  if (unmarked.length > 0) {
    throw new ReconcileRefusal(
      `open issue(s) #${unmarked.join(', #')} carry the '${SUBISSUE_LABEL}' label with no ` +
        `readable '${MARKER_PREFIX.trim()}' marker. Each is a live sub-issue this run cannot ` +
        'match to a resource type, so the type would look new and get a DUPLICATE while the ' +
        'original stayed open forever. Restore the marker, or remove the label from an issue ' +
        'that is not a generated sub-issue, then re-run.'
    );
  }

  const openCount = existing.filter((i) => i.state === 'OPEN').length;
  if (plan.types.length === 0 && openCount > 0 && !allowEmptyPlan) {
    throw new ReconcileRefusal(
      `the plan carries no resource types while ${openCount} sub-issue(s) are open. That is ` +
        'either a finished campaign or a coverage-map parse that stopped recognising ' +
        'sdkUnwired, and the two are indistinguishable from here. Re-run with ' +
        '--allow-empty-plan to confirm the campaign is genuinely complete.'
    );
  }

  const actions: Action[] = [];
  const planned = new Set<string>();
  for (const entry of plan.types) {
    planned.add(entry.type);
    const issue = byType.get(entry.type);
    if (issue === undefined) {
      const previous = lastClosed.get(entry.type);
      const body = previous === undefined ? entry.body : withPreviousIssue(entry.body, previous);
      actions.push({ kind: 'create', type: entry.type, title: entry.title, body });
      continue;
    }
    const previous = readPreviousIssue(issue.body) ?? lastClosed.get(entry.type);
    const body = previous === undefined ? entry.body : withPreviousIssue(entry.body, previous);
    if (issue.body.replace(/\r/g, '') !== body || issue.title !== entry.title) {
      actions.push({
        kind: 'update',
        number: issue.number,
        type: entry.type,
        title: entry.title,
        body,
      });
    }
  }

  for (const [type, issue] of byType) {
    if (planned.has(type)) continue;
    actions.push({ kind: 'close', number: issue.number, type });
  }

  return actions;
}

export type Runner = (args: string[]) => string;

const ghRunner: Runner = (args) =>
  execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/** `--state all`: closed issues of finished types must still be found. */
export function fetchExisting(run: Runner, repo: string): ExistingIssue[] {
  const raw = run([
    'issue',
    'list',
    '--repo',
    repo,
    '--state',
    'all',
    '--label',
    SUBISSUE_LABEL,
    '--limit',
    String(FETCH_LIMIT),
    '--json',
    'number,state,title,body',
  ]);
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new ReconcileRefusal(`gh issue list returned ${typeof parsed}, not an array.`);
  }
  if (parsed.length === FETCH_LIMIT) {
    throw new ReconcileRefusal(
      `gh issue list returned exactly ${FETCH_LIMIT} issues, the requested limit — the result may be ` +
        'truncated, and a dropped issue looks new and gets duplicated. Refusing to reconcile ' +
        'against a listing that may be partial.'
    );
  }
  return parsed as ExistingIssue[];
}

/** Every `gh` call passes `--repo`, so reads and writes cannot target different repositories. */
export function applyAction(run: Runner, repo: string, action: Action, scratch: string): number {
  switch (action.kind) {
    case 'create': {
      const file = join(scratch, 'body.md');
      writeFileSync(file, action.body);
      const url = run([
        'issue',
        'create',
        '--repo',
        repo,
        '--title',
        action.title,
        '--body-file',
        file,
        '--label',
        SUBISSUE_LABEL,
      ]).trim();
      const number = Number(url.split('/').pop());
      if (!Number.isInteger(number) || number <= 0) {
        throw new ReconcileRefusal(
          `gh issue create returned ${JSON.stringify(url)}, which carries no issue number. ` +
            'Refusing to continue without knowing what was just created.'
        );
      }
      return number;
    }
    case 'update': {
      const file = join(scratch, 'body.md');
      writeFileSync(file, action.body);
      run([
        'issue',
        'edit',
        String(action.number),
        '--repo',
        repo,
        '--title',
        action.title,
        '--body-file',
        file,
      ]);
      return action.number;
    }
    case 'close':
      run([
        'issue',
        'close',
        String(action.number),
        '--repo',
        repo,
        '--reason',
        'completed',
        '--comment',
        'Every property of this type is now wired into its provider — the coverage map reports ' +
          'no remaining SDK-unwired properties. A new issue linking back here is filed if the type regains one.',
      ]);
      return action.number;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

/**
 * Never call process.exit(): piped stderr is async, so the refusal message could be lost. Set
 * exitCode instead.
 */
function main(): void {
  const args = process.argv.slice(2);
  const planPath = args.find((a) => !a.startsWith('-'));
  const allowEmptyPlan = args.includes('--allow-empty-plan');
  const dryRun = args.includes('--dry-run');
  const repo = process.env['REPO'];
  const unknown = args.filter(
    (a) => a.startsWith('-') && a !== '--dry-run' && a !== '--allow-empty-plan'
  );

  if (!planPath || !repo || unknown.length > 0) {
    console.error(
      'usage: REPO=<owner/repo> sync-backfill-issues.ts <plan.json> [--dry-run] [--allow-empty-plan]'
    );
    process.exitCode = 2;
    return;
  }

  try {
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as Plan;
    if (!Array.isArray(plan.types)) {
      throw new ReconcileRefusal(`${planPath} has no 'types' array; this is not a rendered plan.`);
    }
    const existing = fetchExisting(ghRunner, repo);
    const actions = planReconciliation(plan, existing, allowEmptyPlan);

    for (const action of actions) {
      console.log(`${dryRun ? '[dry-run] ' : ''}${action.kind} ${action.type}`);
    }
    if (dryRun) {
      console.log(`${actions.length} action(s) planned; nothing written.`);
      return;
    }

    const scratch = mkdtempSync(join(tmpdir(), 'backfill-subissues-'));
    for (const action of actions) applyAction(ghRunner, repo, action, scratch);

    console.log(`sync-backfill-issues: ${actions.length} action(s) applied.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`sync-backfill-issues: ${message}`);
    process.exitCode = err instanceof ReconcileRefusal ? 1 : 2;
  }
}

if (isMain()) main();
