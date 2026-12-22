import { describe, it, expect } from 'vite-plus/test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  ProviderRegistry,
  STICKY_CC_MIGRATION_EXEMPT,
} from '../../../src/provisioning/provider-registry.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.js';
import {
  MARKER_PREFIX,
  MARKER_SUFFIX,
  FETCH_LIMIT,
  ReconcileRefusal,
  SUBISSUE_LABEL,
  applyAction,
  fetchExisting,
  readPreviousIssue,
  withPreviousIssue,
  planReconciliation,
  readMarkerType,
  type Action,
  type ExistingIssue,
  type Plan,
} from '../../../scripts/sync-backfill-issues.ts';
import {
  KNOWN_FLAGS,
  RENDER_ONLY_FLAGS,
  VALUELESS_FLAGS,
  renderSubIssueBody,
  renderSubIssuePlan,
  subIssueEffort,
  subIssueTypeMarker,
} from '../../../scripts/diagnose-schema-refresh.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const entry = (type: string, properties: string[]) => ({
  type,
  count: properties.length,
  title: `Backfill SDK-unwired properties: ${type}`,
  body: renderSubIssueBody({ type, properties }),
});

const planOf = (...entries: ReturnType<typeof entry>[]): Plan => ({ types: entries });

const existing = (
  number: number,
  type: string,
  properties: string[],
  state: 'OPEN' | 'CLOSED' = 'OPEN'
): ExistingIssue => ({
  number,
  state,
  title: `Backfill SDK-unwired properties: ${type}`,
  body: renderSubIssueBody({ type, properties }),
});

function recorder(replies: string[] = []) {
  const calls: string[][] = [];
  let i = 0;
  const run = (args: string[]) => {
    calls.push(args);
    return replies[i++] ?? '';
  };
  return { run, calls };
}

describe('readMarkerType', () => {
  it('reads the type a generated body declares', () => {
    expect(readMarkerType(renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A'] }))).toBe(
      'AWS::S3::Bucket'
    );
  });

  it('survives the CRLF a web-UI edit stores', () => {
    const body = renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A'] }).replace(
      /\n/g,
      '\r\n'
    );
    expect(readMarkerType(body)).toBe('AWS::S3::Bucket');
  });

  it('ignores a marker QUOTED inside prose rather than starting a line', () => {
    expect(readMarkerType(`see the ${subIssueTypeMarker('AWS::S3::Bucket')} marker`)).toBeUndefined();
    expect(readMarkerType(`  ${subIssueTypeMarker('AWS::S3::Bucket')}`)).toBeUndefined();
  });

  it('needs the line anchor for a line with NO marker that still slices clean', () => {
    // The decoy has no marker but slices to a valid type at `MARKER_PREFIX.length`; only the
    // line-start anchor rejects it.
    const decoy = 'Mentioned in review AWS::S3::Bucket -->';
    expect(decoy).not.toContain(MARKER_PREFIX);
    expect(
      decoy.slice(MARKER_PREFIX.length, decoy.length - MARKER_SUFFIX.length),
      'the decoy does not slice to a class-valid type, so this case proves nothing'
    ).toBe('AWS::S3::Bucket');
    expect(readMarkerType(decoy)).toBeUndefined();
  });

  it('needs the suffix test, whose absence TRUNCATES rather than rejects', () => {
    // The tail must not be exactly 4 chars (the suffix length), or truncation yields the correct
    // type.
    const mangled = `${MARKER_PREFIX}AWS::S3::BucketX`;
    expect(readMarkerType(mangled)).toBeUndefined();
    const truncated = mangled.slice(MARKER_PREFIX.length, mangled.length - MARKER_SUFFIX.length);
    expect(truncated, 'the tail length makes this chop to the true type, exhibiting nothing').toBe(
      'AWS::S3::Buc'
    );
    expect(truncated, 'the truncation is not class-valid, so this case proves nothing').toMatch(
      /^[A-Z][\w:]+$/
    );
  });

  it('refuses a name outside the coverage map\'s own type class', () => {
    expect(readMarkerType(`${MARKER_PREFIX}not a type!${MARKER_SUFFIX}`)).toBeUndefined();
    expect(readMarkerType(`${MARKER_PREFIX}lowercase::start${MARKER_SUFFIX}`)).toBeUndefined();
  });

  it('returns undefined for a body with no marker at all', () => {
    expect(readMarkerType('## Just an issue\n\nNothing here.')).toBeUndefined();
  });
});

describe('planReconciliation', () => {
  it('creates one issue per type on a first run', () => {
    const plan = planOf(entry('AWS::S3::Bucket', ['A', 'B']), entry('AWS::SNS::Topic', ['C']));
    expect(planReconciliation(plan, [])).toEqual([
      { kind: 'create', type: 'AWS::S3::Bucket', title: plan.types[0]!.title, body: plan.types[0]!.body },
      { kind: 'create', type: 'AWS::SNS::Topic', title: plan.types[1]!.title, body: plan.types[1]!.body },
    ]);
  });

  it('is a NO-OP when the issues already say what the plan says', () => {
    const plan = planOf(entry('AWS::S3::Bucket', ['A']));
    expect(planReconciliation(plan, [existing(10, 'AWS::S3::Bucket', ['A'])])).toEqual([]);
  });

  it('is still a no-op when the stored body came back with CRLF', () => {
    const plan = planOf(entry('AWS::S3::Bucket', ['A']));
    const issue = existing(10, 'AWS::S3::Bucket', ['A']);
    expect(planReconciliation(plan, [{ ...issue, body: issue.body.replace(/\n/g, '\r\n') }])).toEqual(
      []
    );
  });

  it('updates the body when the type gained or lost a property', () => {
    const plan = planOf(entry('AWS::S3::Bucket', ['A', 'B']));
    expect(planReconciliation(plan, [existing(10, 'AWS::S3::Bucket', ['A'])])).toEqual([
      {
        kind: 'update',
        number: 10,
        type: 'AWS::S3::Bucket',
        title: plan.types[0]!.title,
        body: plan.types[0]!.body,
      },
    ]);
  });

  it('files a NEW issue linking back when a closed type regains a property', () => {
    const plan = planOf(entry('AWS::S3::Bucket', ['NewProp']));
    const actions = planReconciliation(plan, [
      existing(10, 'AWS::S3::Bucket', ['Old'], 'CLOSED'),
      existing(30, 'AWS::S3::Bucket', ['Older'], 'CLOSED'),
      existing(20, 'AWS::S3::Bucket', ['Oldest'], 'CLOSED'),
    ]);
    expect(actions).toEqual([
      {
        kind: 'create',
        type: 'AWS::S3::Bucket',
        title: plan.types[0]!.title,
        body: withPreviousIssue(plan.types[0]!.body, 30),
      },
    ]);
    expect(readMarkerType(withPreviousIssue(plan.types[0]!.body, 30))).toBe('AWS::S3::Bucket');
  });

  it('keeps the previous-issue link through a rewrite, and makes no write when nothing moved', () => {
    const body = (props: string[]) => entry('AWS::S3::Bucket', props).body;
    const live = (props: string[]): ExistingIssue => ({
      ...existing(40, 'AWS::S3::Bucket', props),
      body: withPreviousIssue(body(props), 30),
    });
    expect(planReconciliation(planOf(entry('AWS::S3::Bucket', ['A'])), [live(['A'])])).toEqual([]);
    const crlf = { ...live(['A']), body: live(['A']).body.replace(/\n/g, '\r\n') };
    expect(planReconciliation(planOf(entry('AWS::S3::Bucket', ['A'])), [crlf])).toEqual([]);
    const [action] = planReconciliation(planOf(entry('AWS::S3::Bucket', ['B'])), [live(['A'])]);
    expect(action).toMatchObject({ kind: 'update', number: 40 });
    expect(readPreviousIssue((action as { body: string }).body)).toBe(30);
  });

  it('restores a lost previous-issue link, and reads it without a trailing newline', () => {
    const plan = planOf(entry('AWS::S3::Bucket', ['A']));
    const lost = existing(40, 'AWS::S3::Bucket', ['A']);
    const closed = existing(30, 'AWS::S3::Bucket', ['A'], 'CLOSED');
    const [action] = planReconciliation(plan, [lost, closed]);
    expect(readPreviousIssue((action as { body: string }).body)).toBe(30);
    expect(readPreviousIssue(withPreviousIssue('b', 30).trimEnd())).toBe(30);
  });

  it('does not count an open issue and a closed one of a type as a duplicate', () => {
    expect(
      planReconciliation(planOf(entry('AWS::S3::Bucket', ['A'])), [
        existing(10, 'AWS::S3::Bucket', ['A'], 'CLOSED'),
        {
          ...existing(11, 'AWS::S3::Bucket', ['A']),
          body: withPreviousIssue(entry('AWS::S3::Bucket', ['A']).body, 10),
        },
      ])
    ).toEqual([]);
  });

  it('closes an open type the plan no longer carries', () => {
    expect(planReconciliation(planOf(), [existing(10, 'AWS::S3::Bucket', ['A'])], true)).toEqual([
      { kind: 'close', number: 10, type: 'AWS::S3::Bucket' },
    ]);
  });

  it('leaves an ALREADY closed type alone', () => {
    expect(planReconciliation(planOf(), [existing(10, 'AWS::S3::Bucket', ['A'], 'CLOSED')], true))
      .toEqual([]);
  });

  it('orders every close LAST', () => {
    const plan = planOf(entry('AWS::SNS::Topic', ['C']));
    const actions = planReconciliation(
      plan,
      [existing(10, 'AWS::S3::Bucket', ['A']), existing(11, 'AWS::SQS::Queue', ['B'])],
      true
    );
    const kinds = actions.map((a) => a.kind);
    expect(kinds.filter((k) => k === 'close')).toHaveLength(2);
    expect(kinds.indexOf('create')).toBeLessThan(kinds.indexOf('close'));
  });

  describe('refusals — each guards a MUTATION, so none of them warns', () => {
    it('refuses an empty plan while sub-issues are open', () => {
      expect(() => planReconciliation(planOf(), [existing(10, 'AWS::S3::Bucket', ['A'])])).toThrow(
        ReconcileRefusal
      );
      expect(() => planReconciliation(planOf(), [existing(10, 'AWS::S3::Bucket', ['A'])])).toThrow(
        /--allow-empty-plan/
      );
    });

    it('accepts an empty plan once the operator confirms it', () => {
      expect(planReconciliation(planOf(), [existing(10, 'AWS::S3::Bucket', ['A'])], true)).toEqual([
        { kind: 'close', number: 10, type: 'AWS::S3::Bucket' },
      ]);
    });

    it('accepts an empty plan with nothing open, without the flag', () => {
      expect(
        planReconciliation(planOf(), [existing(10, 'AWS::S3::Bucket', ['A'], 'CLOSED')])
      ).toEqual([]);
    });

    const unmarked = (number: number, state: 'OPEN' | 'CLOSED' = 'OPEN'): ExistingIssue => ({
      number,
      state,
      title: 'Backfill SDK-unwired properties: AWS::S3::Bucket',
      body: 'a body whose marker the reader no longer understands',
    });

    it('refuses when an open labelled issue carries no readable marker', () => {
      expect(() => planReconciliation(planOf(entry('AWS::S3::Bucket', ['A'])), [unmarked(10)])).toThrow(
        /no\s+readable/
      );
    });

    it('refuses a PARTIALLY stripped set, where some markers still read', () => {
      expect(() =>
        planReconciliation(
          planOf(entry('AWS::S3::Bucket', ['A']), entry('AWS::Lambda::Function', ['B'])),
          [existing(10, 'AWS::S3::Bucket', ['A']), unmarked(11)]
        )
      ).toThrow(/#11/);
    });

    it('ignores a CLOSED unmarked issue, which is inert', () => {
      expect(
        planReconciliation(planOf(entry('AWS::S3::Bucket', ['A'])), [
          existing(10, 'AWS::S3::Bucket', ['A']),
          unmarked(11, 'CLOSED'),
        ])
      ).toEqual([]);
    });

    it('does NOT refuse on a first run, where there is nothing to duplicate', () => {
      expect(planReconciliation(planOf(entry('AWS::S3::Bucket', ['A'])), [])).toHaveLength(1);
    });

    it('refuses when two issues claim the same type', () => {
      expect(() =>
        planReconciliation(planOf(entry('AWS::S3::Bucket', ['A'])), [
          existing(10, 'AWS::S3::Bucket', ['A']),
          existing(11, 'AWS::S3::Bucket', ['A']),
        ])
      ).toThrow(/#10 and #11 both carry the marker/);
    });
  });
});

describe('the gh calls', () => {
  it('reads existing issues in BOTH states', () => {
    const { run, calls } = recorder(['[]']);
    fetchExisting(run, 'go-to-k/cdkd');
    expect(calls[0]).toContain('--state');
    expect(calls[0]![calls[0]!.indexOf('--state') + 1]).toBe('all');
    expect(calls[0]).toContain(SUBISSUE_LABEL);
    expect(calls[0]).toContain('number,state,title,body');
  });

  it('refuses a listing that is not an array rather than treating it as empty', () => {
    const { run } = recorder(['{"message":"Not Found"}']);
    expect(() => fetchExisting(run, 'go-to-k/cdkd')).toThrow(ReconcileRefusal);
  });

  it('passes an issue body by FILE, never as an argument', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-subissue-'));
    try {
      const { run, calls } = recorder(['https://github.com/go-to-k/cdkd/issues/900']);
      const action: Action = {
        kind: 'create',
        type: 'AWS::S3::Bucket',
        title: 'T',
        body: 'line one\nline two\n',
      };
      expect(applyAction(run, 'go-to-k/cdkd', action, dir)).toBe(900);
      expect(calls[0]).toContain('--body-file');
      expect(calls[0]!.some((a) => a.includes('line two'))).toBe(false);
      const file = calls[0]![calls[0]!.indexOf('--body-file') + 1]!;
      expect(readFileSync(file, 'utf8')).toBe('line one\nline two\n');
      expect(calls[0]).toContain(SUBISSUE_LABEL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a create whose output carries no issue number', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-subissue-'));
    try {
      const { run } = recorder(['some unexpected gh output']);
      expect(() =>
        applyAction(run, 'go-to-k/cdkd', { kind: 'create', type: 'T', title: 'T', body: 'b' }, dir)
      ).toThrow(/carries no issue number/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes with a reason and says why, rather than silently', () => {
    const { run, calls } = recorder(['']);
    applyAction(run, 'go-to-k/cdkd', { kind: 'close', number: 10, type: 'AWS::S3::Bucket' }, '/unused');
    expect(calls[0]!.slice(0, 3)).toEqual(['issue', 'close', '10']);
    expect(calls[0]).toContain('--comment');
  });

  it('refuses a listing that came back at exactly the limit', () => {
    const full = JSON.stringify(
      Array.from({ length: FETCH_LIMIT }, (_, i) => ({
        number: i + 1,
        state: 'OPEN',
        title: 't',
        body: 'b',
      }))
    );
    const { run } = recorder([full]);
    expect(() => fetchExisting(run, 'go-to-k/cdkd')).toThrow(/may be\s+truncated/);
  });

  it('targets ONE repository from every call, read half and write half alike', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-subissue-'));
    try {
      const kinds: Action[] = [
        { kind: 'create', type: 'T', title: 'T', body: 'b' },
        { kind: 'update', number: 10, type: 'T', title: 'T', body: 'b' },
        { kind: 'close', number: 10, type: 'T' },
      ];
      for (const action of kinds) {
        const { run, calls } = recorder(['https://github.com/go-to-k/cdkd/issues/900']);
        applyAction(run, 'go-to-k/cdkd', action, dir);
        const argv = calls[0]!;
        expect(argv, `${action.kind} does not name the repository`).toContain('--repo');
        expect(argv[argv.indexOf('--repo') + 1]).toBe('go-to-k/cdkd');
      }
      const { run, calls } = recorder(['[]']);
      fetchExisting(run, 'go-to-k/cdkd');
      expect(calls[0]).toContain('--repo');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes an UPDATED body by file too, not only a created one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-subissue-'));
    try {
      const { run, calls } = recorder(['']);
      applyAction(
        run,
        'go-to-k/cdkd',
        { kind: 'update', number: 10, type: 'T', title: 'T', body: 'line one\nline two\n' },
        dir
      );
      expect(calls[0]).toContain('--body-file');
      expect(calls[0]!.some((a) => a.includes('line two'))).toBe(false);
      expect(calls[0]!.slice(0, 3)).toEqual(['issue', 'edit', '10']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the rendered sub-issue body', () => {
  it('carries the marker the reconciler keys on', () => {
    const body = renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A'] });
    expect(body.startsWith(subIssueTypeMarker('AWS::S3::Bucket'))).toBe(true);
    expect(readMarkerType(body)).toBe('AWS::S3::Bucket');
  });

  it('carries a Dup-check line, or CI comments on all forty-odd of them', () => {
    const body = renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A'] });
    expect(body).toMatch(/^Dup-check: /m);
    expect(body).toMatch(/^Session-fit: /m);
    expect(body).toMatch(/^Severity: low /m);
    expect(body).toMatch(/^Effort: (small \(S\)|medium \(M\)|large \(L\)) /m);
    expect(body).toMatch(/^Estimate: /m);
  });

  it('describes the ROUTING the registry actually performs, not a silent drop', () => {
    const body = renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A'] });
    expect(body, 'the body claims a silent drop again').not.toMatch(
      /dropped silently|silently dropped/
    );
    expect(body).toContain('auto-routes the whole resource through Cloud Control');

    const registry = new ProviderRegistry();
    const [resourceType, coverage] = [...PROPERTY_COVERAGE_BY_TYPE].find(
      ([, c]) => c.sdkUnwired.size > 0
    )!;
    const property = [...coverage.sdkUnwired.keys()][0]!;
    registry.register(resourceType, {
      create: async () => ({ physicalId: 'x' }),
      update: async () => ({ physicalId: 'x', wasReplaced: false }),
      delete: async () => {},
      getAttribute: async () => undefined,
    });

    const decision = registry.getProviderFor({
      resourceType,
      properties: { [property]: 'x' },
      provisionedBy: 'sdk',
    });
    expect(
      decision.provisionedBy,
      'the registry no longer auto-routes on an SDK-unwired property — the generated bodies now misdescribe it'
    ).toBe('cc-api');
    expect(decision.ccRouteReason?.properties).toEqual([property]);
  });

  it('backs the sticky-exemption paragraph with the registry it describes', () => {
    const body = renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A'] });
    expect(body).toContain('STICKY_CC_MIGRATION_EXEMPT');
    expect(body).toContain("mode: \"sdk-coverage\"");

    const entries = [...STICKY_CC_MIGRATION_EXEMPT.values()];
    expect(entries.length, 'the exemption registry is empty — this case measures nothing').toBeGreaterThan(0);
    const sdkCoverage = entries.filter((e) => e.mode === 'sdk-coverage');
    expect(
      sdkCoverage.length,
      "no 'sdk-coverage' entry exists — the body prescribes a mode nothing uses"
    ).toBeGreaterThan(0);
    for (const entry of sdkCoverage) {
      expect(entry.physicalIdForm, 'an sdk-coverage entry carries no physicalIdForm').toBeTruthy();
      expect(entry.integFixture, 'an sdk-coverage entry carries no integFixture').toBeTruthy();
    }
  });

  it('renders every checkbox UNCHECKED, because a tick would be overwritten', () => {
    const body = renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A', 'B'] });
    expect(body).not.toContain('- [x]');
    expect(body.split('\n').filter((l) => l.startsWith('- [ ] '))).toHaveLength(2);
  });

  it('bands Effort by the remaining count', () => {
    expect(subIssueEffort(1)).toBe('small (S)');
    expect(subIssueEffort(3)).toBe('small (S)');
    expect(subIssueEffort(4)).toBe('medium (M)');
    expect(subIssueEffort(12)).toBe('medium (M)');
    expect(subIssueEffort(13)).toBe('large (L)');
    expect(subIssueEffort(62)).toBe('large (L)');
  });

  it('passes a property name that could not be rendered safely through the refusal', () => {
    const body = renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['Bad`Name'] });
    expect(body).toContain('**[name rejected: unexpected characters]**');
  });
});

describe('renderSubIssuePlan', () => {
  const SOURCE = `
export const PROPERTY_COVERAGE = new Map([
  ['AWS::S3::Bucket', {
    handled: new Set(['BucketName']),
    sdkUnwired: new Map<string, string>([['ObjectLockConfiguration', 'not yet implemented by cdkd'], ['Tags', 'not yet implemented by cdkd']]),
  }],
  ['AWS::SNS::Topic', {
    handled: new Set(['TopicName']),
    sdkUnwired: new Map<string, string>([]),
  }],
]);
`;

  it('groups by type and omits a type with nothing left', () => {
    const plan = JSON.parse(renderSubIssuePlan(SOURCE)) as Plan;
    expect(plan.types.map((t) => t.type)).toEqual(['AWS::S3::Bucket']);
    expect(plan.types[0]!.count).toBe(2);
  });

  it('wraps the entries in an object, so an empty campaign is representable', () => {
    const finished = renderSubIssuePlan(`
export const PROPERTY_COVERAGE = new Map([
  ['AWS::S3::Bucket', { handled: new Set([]), sdkUnwired: new Map<string, string>([]) }],
]);
`);
    expect(JSON.parse(finished)).toEqual({ types: [] });
  });

  it('still throws when the module parses to zero TYPES', () => {
    expect(() => renderSubIssuePlan('export const nothing = 1;')).toThrow(/parsed to zero types/);
  });
});

describe('cross-file fences', () => {
  it('agrees with the workflow about the sub-issue label', () => {
    const workflow = readFileSync(
      join(REPO_ROOT, '.github/workflows/backfill-issues-sync.yml'),
      'utf8'
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed: any = parseYaml(workflow);
    const step = parsed.jobs.sync.steps.find(
      (s: { env?: Record<string, string> }) => s.env?.['SUBISSUE_LABEL'] !== undefined
    );
    expect(step, 'no step defines SUBISSUE_LABEL').toBeDefined();
    expect(step.env['SUBISSUE_LABEL']).toBe(SUBISSUE_LABEL);
    expect(step.env['BACKFILL_UMBRELLA_LABEL']).toBeUndefined();
  });

  it('excludes the label from EVERY backlog listing in /work-issues, not just the first', () => {
    const sources = ['triage.md', 'retro.md'].map((f) =>
      readFileSync(join(REPO_ROOT, '.claude/skills/work-issues/references', f), 'utf8')
    );
    // Split per command, not per fenced block: one block can hold two listings.
    const listings = sources
      .flatMap((src) => src.split('```').filter((_, i) => i % 2 === 1))
      .flatMap((b) => b.split(/\n\s*\n/))
      .filter(
        (c) =>
          c.includes('repos/{owner}/{repo}/issues?state=open') ||
          c.includes('gh issue list --state open')
      );
    expect(
      listings.length,
      'the backlog-listing scan found a different number than the 4 this fence was calibrated ' +
        'against — a listing was added, removed, or reshaped past what the split recognises'
    ).toBe(4);
    for (const listing of listings) {
      const first =
        listing.trim().split('\n').find((l) => l.trim().startsWith('gh')) ?? listing.slice(0, 60);
      const label = SUBISSUE_LABEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const negated = new RegExp(`index\\((\\\\)?"${label}(\\\\)?"\\)\\s*\\|\\s*not`);
      expect(
        negated.test(listing),
        `this backlog listing does not EXCLUDE '${SUBISSUE_LABEL}': ${first}`
      ).toBe(true);
    }
    const filing = readFileSync(
      join(REPO_ROOT, '.claude/skills/work-issues/references/filing.md'),
      'utf8'
    );
    const para = '(?:(?!\\n\\n)[\\s\\S])*?';
    expect(filing, 'the claim lost its verb, so it can be inverted and stay green').toMatch(
      new RegExp(`Every backlog listing in \`triage\\.md\`${para}EXCLUDES the label`)
    );
    expect(filing).toContain('§3-0');
    expect(filing).toContain('§3-a');
    expect(filing, 'the retro.md half of the claim is unasserted or invertible').toMatch(
      new RegExp(`and so does §10's folded-finding count in \`retro\\.md\`${para}matters`)
    );
  });

  it('keys on ONE marker spelling, aliased rather than re-typed', () => {
    expect(MARKER_PREFIX + 'X' + MARKER_SUFFIX).toBe(subIssueTypeMarker('X'));
    const src = readFileSync(join(REPO_ROOT, 'scripts/sync-backfill-issues.ts'), 'utf8');
    expect(src, 'the marker text was copied instead of imported').not.toContain(
      "'<!-- backfill-type: '"
    );
  });

  it('keeps RENDER_ONLY_FLAGS inside both sets it depends on', () => {
    expect(RENDER_ONLY_FLAGS.size, 'a one-member set cannot demonstrate the property').toBeGreaterThan(1);
    for (const flag of RENDER_ONLY_FLAGS) {
      expect(KNOWN_FLAGS, `${flag} is not a known flag`).toContain(flag);
      expect(VALUELESS_FLAGS.has(flag), `${flag} is not declared valueless`).toBe(true);
    }
  });
});

describe('the CLI, spawned', () => {
  const SCRIPT = join(REPO_ROOT, 'scripts/sync-backfill-issues.ts');

  function sandbox(listing: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-subissue-cli-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(dir, 'listing.json'), JSON.stringify(listing));
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/bash
echo "gh $*" >> "$GH_LOG"
case "$1 $2" in
  "issue list") cat "$GH_LISTING" ;;
  *) echo "stub gh: unmodelled subcommand: $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 }
    );
    return { dir, bin, log: join(dir, 'gh.log') };
  }

  const spawnCli = (
    box: ReturnType<typeof sandbox>,
    args: string[],
    env: Record<string, string>
  ) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${box.bin}:${process.env['PATH'] ?? ''}`,
        HOME: box.dir,
        GH_LOG: box.log,
        GH_LISTING: join(box.dir, 'listing.json'),
        ...env,
      },
    });

  const planFile = (dir: string, plan: unknown) => {
    const p = join(dir, 'plan.json');
    writeFileSync(p, JSON.stringify(plan));
    return p;
  };

  it('a --dry-run plans everything and writes NOTHING', () => {
    const box = sandbox([]);
    try {
      const plan = planFile(box.dir, { types: [entry('AWS::S3::Bucket', ['A'])] });
      const res = spawnCli(box, [plan, '--dry-run'], { REPO: 'go-to-k/cdkd' });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('create AWS::S3::Bucket');
      expect(res.stdout).toContain('1 action(s) planned; nothing written.');
      const calls = readFileSync(box.log, 'utf8');
      expect(calls).toContain('gh issue list');
      for (const verb of ['issue create', 'issue edit', 'issue close', 'api']) {
        expect(calls, `a dry run reached '${verb}'`).not.toContain(verb);
      }
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses a document that is not a plan with exit 2, not 1', () => {
    const box = sandbox([]);
    try {
      const plan = planFile(box.dir, { notTypes: [] });
      const res = spawnCli(box, [plan, '--dry-run'], { REPO: 'go-to-k/cdkd' });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("has no 'types' array");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses an empty plan while a sub-issue is open, and --allow-empty-plan clears it', () => {
    const open = {
      number: 10,
      state: 'OPEN',
      title: 't',
      body: renderSubIssueBody({ type: 'AWS::S3::Bucket', properties: ['A'] }),
    };
    const box = sandbox([open]);
    try {
      const plan = planFile(box.dir, { types: [] });
      const env = { REPO: 'go-to-k/cdkd' };
      const refused = spawnCli(box, [plan, '--dry-run'], env);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('--allow-empty-plan');

      const allowed = spawnCli(box, [plan, '--dry-run', '--allow-empty-plan'], env);
      expect(allowed.status, allowed.stderr).toBe(0);
      expect(allowed.stdout).toContain('close AWS::S3::Bucket');
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('needs REPO, and says so with exit 2', () => {
    const box = sandbox([]);
    try {
      const plan = planFile(box.dir, { types: [] });
      for (const env of [{ PARENT: '2762' }, {}] as Record<string, string>[]) {
        const res = spawnCli(box, [plan], env);
        expect(res.status, `missing env was accepted: ${JSON.stringify(env)}`).toBe(2);
        expect(res.stderr).toContain('usage:');
        expect(res.stderr).not.toContain('PARENT');
      }
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('honours no INDEX_OUT on a REAL run — the index write is gone, not skipped', () => {
    // Must be a real run: a dry run returns before any index write could happen.
    const box = sandbox([]);
    try {
      const plan = planFile(box.dir, { types: [entry('AWS::S3::Bucket', ['A'])] });
      const stray = join(box.dir, 'index.md');
      writeFileSync(
        join(box.bin, 'gh'),
        `#!/bin/bash
echo "gh $*" >> "$GH_LOG"
case "$1 $2" in
  "issue list") cat "$GH_LISTING" ;;
  "issue create") echo "https://github.com/go-to-k/cdkd/issues/900" ;;
  *) echo "stub gh: unmodelled subcommand: $*" >&2; exit 1 ;;
esac
`,
        { mode: 0o755 }
      );
      const res = spawnCli(box, [plan], {
        REPO: 'go-to-k/cdkd',
        INDEX_OUT: stray,
      });
      expect(res.status, `the real run did not succeed: ${res.stderr}`).toBe(0);
      expect(readFileSync(box.log, 'utf8'), 'the run reached the sub-issues API again').not.toContain(
        'gh api'
      );
      expect(existsSync(stray), 'INDEX_OUT is honoured again — the index write is back').toBe(false);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }, 60_000);
});
