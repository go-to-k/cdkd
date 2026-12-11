/**
 * The CloudFormation verdict ledger's fences (go-to-k/cdkd#8006): every row is
 * dated and anchored by a `cfn-verdict:` marker in its file, every marker
 * names a row, and every comment in `src/` stating that CloudFormation
 * refuses or fails the same input carries a marker or a recorded reason why
 * it is not a verdict.
 *
 * The staleness itself is NOT checked here: dates cluster per measurement
 * campaign, so a clock-based assertion would fail every unrelated pull
 * request on one day. `.github/workflows/cfn-verdict-staleness.yml` lists
 * stale rows in an issue instead.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { CFN_VERDICTS, VERDICT_MARKER, ageInDays, staleVerdicts, type CfnVerdict } from '../../../scripts/cfn-verdicts.ts';
import { renderStaleVerdictIssue } from '../../../scripts/cfn-verdict-staleness.ts';

const ROOT = join(import.meta.dirname, '../../..');

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.generated.ts'))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
}

const SRC = sourceFiles('src');

/** Every `cfn-verdict:` marker in `src/` and `scripts/`, as `file -> ids`. */
function markersByFile(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of [...SRC, ...sourceFiles('scripts').filter((f) => f !== 'scripts/cfn-verdicts.ts')]) {
    const ids = [...readFileSync(join(ROOT, file), 'utf8').matchAll(VERDICT_MARKER)].map((m) => m[1]!);
    if (ids.length > 0) out.set(file, ids);
  }
  return out;
}

/**
 * The spellings of "CloudFormation refuses / fails the same input" in a
 * comment or message. Calibrated on the tree when the ledger was introduced
 * (#8006): every hit was read, and each is a marked verdict or listed in
 * {@link NOT_A_VERDICT}. A phrase is matched over each line joined with the
 * next (comment markers and string quotes stripped), so a sentence wrapped
 * once is seen; one wrapped further, or spelled otherwise, escapes it, and
 * the marker fences above hold either way.
 */
const VERDICT_PHRASE = new RegExp(
  [
    String.raw`(?:CloudFormation|CFn)(?:'s)?(?: own)?[^.;]{0,80}\b(?:refuses|rejects|fails|refused|rejected|failed)\b[^.;]{0,40}\b(?:too|the same|likewise|as well|either)\b`,
    String.raw`\b(?:fails|refused|rejected|failed) (?:under|in) (?:CloudFormation|CFn) too\b`,
    String.raw`\b(?:CloudFormation|CFn)(?:'s)?(?: own)?(?: \w+)? (?:also )?(?:fails|refuses|rejects) (?:that|this|it|such|the|a|an|these|those|them|any)\b`,
    String.raw`\b(?:CloudFormation|CFn) (?:also )?(?:does not|doesn't) accept\b`,
    String.raw`\bas CloudFormation (?:also )?(?:refuses|rejects|fails)\b`,
  ].join('|'),
  'i'
);

/** Each line of `text` with its comment markers and string quotes stripped. */
function strippedLines(text: string): string[] {
  return text.split('\n').map((line) =>
    line
      .replace(/^\s*(?:\/\/|\/?\*+\/?)\s?/, '')
      .replace(/^\s*[`'"]/, '')
      .replace(/[`'"]\s*\+?,?\s*$/, '')
      .trim()
  );
}

/**
 * The 0-based lines where a verdict phrase starts: line i joined with line
 * i+1 matches, and line i+1 does not match on its own (it is then reported
 * itself).
 */
function phraseLines(text: string): number[] {
  const lines = strippedLines(text);
  return lines.flatMap((line, i) => {
    const next = lines[i + 1] ?? '';
    return VERDICT_PHRASE.test(`${line} ${next}`) && !VERDICT_PHRASE.test(next) ? [i] : [];
  });
}

/** How far (lines) a phrase may sit from its verdict's marker. */
const MARKER_REACH = 20;

/**
 * Files whose phrase hits are not a CloudFormation verdict cdkd could go
 * stale on, with the exact number of hits each holds: a new hit in a listed
 * file fails until it is marked or the count is raised on purpose.
 */
const NOT_A_VERDICT: Readonly<Record<string, { readonly hits: number; readonly reason: string }>> = {
  'src/provisioning/async-operation-waits.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation also does (it does not wait either), not a refusal.',
  },
  'src/state/export-index-store.ts': {
    hits: 2,
    reason: 'A second producer of one export is CloudFormation template-language semantics.',
  },
  'src/analyzer/replacement-rules/rules.ts': {
    hits: 2,
    reason: 'A custom-named replacement collision is template semantics, not a handler verdict.',
  },
  'src/deployment/deploy-engine/create.ts': {
    hits: 6,
    reason: 'A taken log group name is a safety check against taking over a resource cdkd does not own.',
  },
  'src/deployment/deploy-engine/update-policy.ts': {
    hits: 4,
    reason: 'UpdatePolicy and custom-named replacement semantics, not a handler verdict.',
  },
  'src/deployment/intrinsic-resolver/string-functions.ts': {
    hits: 4,
    reason: 'Fn::Select and Fn::Split are template-language semantics.',
  },
  'src/deployment/intrinsic-resolver/sub.ts': {
    hits: 3,
    reason: 'Fn::Sub variable typing is template-language semantics.',
  },
  'src/provisioning/providers/lambda-event-invoke-config-provider.ts': {
    hits: 2,
    reason: 'The Lambda API itself needs at least one setting; no default exists.',
  },
  'src/provisioning/providers/logs-delivery-source-provider.ts': {
    hits: 1,
    reason: 'Safety guard: the only success is taking over a source another stack owns.',
  },
  'src/provisioning/providers/s3-bucket-policy-provider.ts': {
    hits: 2,
    reason: 'Safety guard: creating over an existing policy would overwrite statements cdkd does not own.',
  },
  'src/utils/error-handler/deploy-errors.ts': {
    hits: 1,
    reason: 'An export still imported by another stack is template semantics.',
  },
  'src/cli/commands/retire-cfn-stack/failure-text.ts': {
    hits: 1,
    reason: 'Describes retire-cfn-stack failures, not a cdkd refusal.',
  },
  'src/deployment/deploy-engine/rollback/perform.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation rollback does, not a refusal.',
  },
  'src/provisioning/providers/appsync/api-config.ts': {
    hits: 1,
    reason: 'AppSync itself refuses UpdateGraphqlApi without the config block.',
  },
  'src/provisioning/providers/appsync/update-children.ts': {
    hits: 2,
    reason: 'AppSync cannot move a schema to another API; a service limit.',
  },
  'src/provisioning/providers/cognito/update.ts': {
    hits: 2,
    reason: 'UpdateUserPool has no member for a create-only property; a service limit.',
  },
  'src/provisioning/providers/dynamodb-globaltable/update.ts': {
    hits: 2,
    reason: 'DynamoDB cannot modify an existing index KeySchema or Projection; a service limit.',
  },
  'src/provisioning/providers/dynamodb-table/update.ts': {
    hits: 1,
    reason: 'DynamoDB cannot change a local secondary index on an existing table; a service limit.',
  },
  'src/provisioning/providers/ec2/instance-create.ts': {
    hits: 1,
    reason: 'A volume held by another instance fails the attach in EC2 itself.',
  },
  'src/provisioning/providers/ec2/nat-gateway.ts': {
    hits: 2,
    reason: 'EC2 refuses to release the last address of a regional NAT gateway; a service limit.',
  },
  'src/provisioning/providers/kms/key-update.ts': {
    hits: 4,
    reason: 'KMS fixes these properties at creation and refuses a rotation change on a disabled key; service limits.',
  },
  'src/provisioning/providers/rds-dbproxy/update.ts': {
    hits: 1,
    reason: 'RDS requires Auth while DefaultAuthScheme is NONE or unset; a service requirement with no default.',
  },
  'src/provisioning/providers/s3-bucket/adopt.ts': {
    hits: 2,
    reason: 'Safety guard: an explicit bucket name already taken must not be adopted.',
  },
  'src/provisioning/providers/s3-bucket/apply-core.ts': {
    hits: 1,
    reason: 'S3 Tables cannot change the encryption of an existing table; a service limit.',
  },
  'src/analyzer/replacement-rules/evidence-baseline.ts': {
    hits: 1,
    reason: 'A measured replacement rule cdkd applies to a diff; cdkd neither refuses nor fails on it.',
  },
};

describe('cfn-verdicts ledger (#8006)', () => {
  it('has unique ids, valid dates no later than today, and an evidence link', () => {
    const today = new Date().toISOString().slice(0, 10);
    const ids = CFN_VERDICTS.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of CFN_VERDICTS) {
      expect(row.evidence, row.id).toMatch(/#\d+/);
      if (row.measuredOn === null) continue;
      expect(row.measuredOn, row.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(`${row.measuredOn}T00:00:00Z`)), row.id).toBe(false);
      expect(row.measuredOn <= today, `${row.id} is dated in the future`).toBe(true);
    }
  });

  it('anchors every row by a marker in its own file', () => {
    const markers = markersByFile();
    const missing = CFN_VERDICTS.filter((row) => !(markers.get(row.file) ?? []).includes(row.id)).map(
      (row) => `${row.id}: no "cfn-verdict: ${row.id}" in ${row.file}`
    );
    expect(missing).toEqual([]);
  });

  it('resolves every marker to a row naming that file', () => {
    const rows = new Map(CFN_VERDICTS.map((row) => [row.id, row]));
    const orphans: string[] = [];
    for (const [file, ids] of markersByFile()) {
      for (const id of ids) {
        if (rows.get(id)?.file !== file) orphans.push(`${file}: "cfn-verdict: ${id}" has no row in scripts/cfn-verdicts.ts for this file`);
      }
    }
    expect(orphans).toEqual([]);
  });

  it('finds a marker near every "CloudFormation fails the same" comment in src', () => {
    const unmarked: string[] = [];
    for (const file of SRC) {
      if (file in NOT_A_VERDICT) continue;
      const text = readFileSync(join(ROOT, file), 'utf8');
      const lines = text.split('\n');
      const markerLines = lines.flatMap((line, i) => (line.match(VERDICT_MARKER) ? [i] : []));
      for (const i of phraseLines(text)) {
        if (markerLines.some((m) => Math.abs(m - i) <= MARKER_REACH)) continue;
        unmarked.push(`${file}:${i + 1}: ${lines[i]!.trim()}`);
      }
    }
    expect(
      unmarked,
      'Each line states a CloudFormation verdict cdkd refuses or fails on. Date it: add a row to scripts/cfn-verdicts.ts and a "cfn-verdict: <id>" comment beside it. If it is not such a verdict, list the file in NOT_A_VERDICT with the reason and its hit count.'
    ).toEqual([]);
  });

  it('pins each NOT_A_VERDICT file to its exact hit count', () => {
    const counts = Object.fromEntries(
      Object.keys(NOT_A_VERDICT).map((file) => [
        file,
        SRC.includes(file) ? phraseLines(readFileSync(join(ROOT, file), 'utf8')).length : -1,
      ])
    );
    const pinned = Object.fromEntries(Object.entries(NOT_A_VERDICT).map(([file, entry]) => [file, entry.hits]));
    expect(counts).toEqual(pinned);
    expect(Object.values(NOT_A_VERDICT).every((entry) => entry.hits > 0)).toBe(true);
  });

  it('matches a verdict phrase wrapped onto the next line, once', () => {
    expect(phraseLines('// cdkd refuses it, as\n// CloudFormation refuses the same template.')).toEqual([1]);
    expect(phraseLines('// removing it fails under\n// CloudFormation too.')).toEqual([0]);
    expect(phraseLines('// CloudFormation fails that update for an existing instance.')).toEqual([0]);
    expect(phraseLines('// CloudFormation accepts it.')).toEqual([]);
  });
});

describe('staleVerdicts / renderStaleVerdictIssue', () => {
  const row = (over: Partial<CfnVerdict>): CfnVerdict => ({
    id: 'x',
    file: 'src/x.ts',
    subject: 's',
    kind: 'runtime',
    measuredOn: '2026-12-01',
    evidence: '#1',
    remeasure: 'r',
    ...over,
  });

  it('counts whole days', () => {
    expect(ageInDays('2026-12-01', '2026-12-31')).toBe(30);
    expect(ageInDays('2026-12-31', '2027-01-01')).toBe(1);
  });

  it('lists a runtime row after 30 days, a plan-time row after 90, and an undated row always', () => {
    const runtime = row({ id: 'r', kind: 'runtime' });
    const planTime = row({ id: 'p', kind: 'plan-time' });
    const undated = row({ id: 'u', kind: 'plan-time', measuredOn: null });
    const ids = (today: string) => staleVerdicts([runtime, planTime, undated], today).map((r) => r.id);
    expect(ids('2026-12-31')).toEqual(['u']);
    expect(ids('2027-01-01')).toEqual(['r', 'u']);
    expect(ids('2027-03-01')).toEqual(['r', 'u']);
    expect(ids('2027-03-02')).toEqual(['r', 'p', 'u']);
  });

  it('renders nothing when no row is due, and one table row per stale row otherwise', () => {
    expect(renderStaleVerdictIssue([row({})], '2026-12-02')).toBe('');
    const body = renderStaleVerdictIssue([row({ id: 'due', subject: 'a|b' }), row({ id: 'fresh', measuredOn: '2026-12-30' })], '2027-01-05');
    expect(body).toContain('1 of the 2 CloudFormation verdicts');
    expect(body).toContain('a\\|b');
    expect(body).not.toContain('fresh');
  });
});
