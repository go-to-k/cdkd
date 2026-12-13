/**
 * The CloudFormation verdict ledger's fences (go-to-k/cdkd#8006): every row is
 * dated and anchored by a `cfn-verdict:` marker in its file, every marker
 * names a row, and every comment in `src/` or `scripts/` stating that CloudFormation
 * refuses or fails the same input carries a marker or a recorded reason why
 * it is not a verdict.
 *
 * The staleness itself is NOT checked here: dates cluster per measurement
 * campaign, so a clock-based assertion would fail every unrelated pull
 * request on one day. `.github/workflows/cfn-verdict-staleness.yml` lists
 * stale rows in an issue instead.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CFN_VERDICTS, VERDICT_MARKER, ageInDays, staleVerdicts, type CfnVerdict } from '../../../scripts/cfn-verdicts.ts';
import { renderStaleVerdictIssue } from '../../../scripts/cfn-verdict-staleness.ts';
import { MARKER_REACH, ROOT, verdictScanFiles } from './_cfn-verdict-scan.ts';

/**
 * Every source file a verdict can sit in: `src/`, and `scripts/` for the
 * generators' measured tables (#8241).
 */
const SCANNED = verdictScanFiles();

/** Every `cfn-verdict:` marker in `src/` and `scripts/`, as `file -> ids`. */
function markersByFile(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of SCANNED) {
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
    String.raw`\b(?:which|that|as) (?:CloudFormation|CFn)(?:'s \w+(?: \w+)?)? (?:also |itself )?(?:refuses|rejects)\b`,
    String.raw`\b(?:CloudFormation|CFn)(?:'s)?(?: own)?(?: \w+)? itself (?:refuses|rejects)\b`,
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
 * The 0-based lines where a verdict phrase starts: line i matches on its
 * own, or joined with line i+1 when line i+1 does not match on its own (it
 * is then reported itself).
 */
function phraseLines(text: string): number[] {
  const lines = strippedLines(text);
  return lines.flatMap((line, i) => {
    const next = lines[i + 1] ?? '';
    return VERDICT_PHRASE.test(line) || (VERDICT_PHRASE.test(`${line} ${next}`) && !VERDICT_PHRASE.test(next)) ? [i] : [];
  });
}

/**
 * Files whose phrase hits are not a CloudFormation verdict cdkd could go
 * stale on, with the exact number of hits each holds: a new hit in a listed
 * file fails until it is marked or the count is raised on purpose.
 */
const NOT_A_VERDICT: Readonly<Record<string, { readonly hits: number; readonly reason: string }>> = {
  'src/cli/commands/diff-recursive/refusals.ts': {
    hits: 1,
    reason:
      "`cdkd diff`'s preview of the deploy's top-level required refusal, dated at its verdict (validate-required-top-level).",
  },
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
  'src/deployment/export-change-guard.ts': {
    hits: 1,
    reason: 'An export still imported by another stack is template semantics.',
  },
  'src/deployment/output-value-preflight.ts': {
    hits: 1,
    reason: 'An Output evaluating to AWS::NoValue is Outputs template semantics.',
  },
  'src/deployment/parameter-constraints.ts': {
    hits: 1,
    reason: 'Parameter constraints are template-language semantics.',
  },
  'src/deployment/template-rules.ts': {
    hits: 2,
    reason: 'The template Rules section is template-language semantics.',
  },
  'src/provisioning/data-delete-intent.ts': {
    hits: 1,
    reason: 'Safety guard: the delete of a non-empty bucket or repository would destroy data.',
  },
  'src/provisioning/final-snapshot.ts': {
    hits: 1,
    reason: 'DeletionPolicy Snapshot support is template semantics, and its refusal is a data-loss guard.',
  },
  'src/provisioning/foreign-create-holder.ts': {
    hits: 1,
    reason: 'Safety guard: a create must not take over an object another owner holds.',
  },
  'src/synthesis/macro-expander.ts': {
    hits: 2,
    reason: 'The CreateChangeSet capability requirement and a placeholder warning are API requirements, not a refusal of a measured input.',
  },
  'src/analyzer/replacement-rules/evidence.ts': {
    hits: 1,
    reason: 'A measured replacement-rule evidence note applied to a diff; cdkd neither refuses nor fails on it.',
  },
  'src/deployment/intrinsic-resolver/cfn-fallback.ts': {
    hits: 1,
    reason: 'Names the CloudFormation DescribeStacks call that failed; not a verdict.',
  },
  'src/deployment/intrinsic-resolver/getatt-construct-core.ts': {
    hits: 1,
    reason: 'An Fn::GetAtt of an attribute the schema does not define is template-language semantics.',
  },
  'src/deployment/intrinsic-resolver/getatt-refusals.ts': {
    hits: 4,
    reason:
      'An Fn::GetAtt of an attribute the schema does not define is template-language semantics; the other hits describe the getatt-cfn-rejected-attributes set, marked at its declaration and its check.',
  },
  'src/deployment/intrinsic-resolver/params-conditions.ts': {
    hits: 1,
    reason: 'Fn::Select out of bounds is template-language semantics.',
  },
  'src/deployment/rollback-executor/replay-retry.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation rollback does, not a refusal.',
  },
  'src/deployment/secret-redaction/cross-stack.ts': {
    hits: 1,
    reason: 'A malformed Fn::Sub shape is template-language semantics.',
  },
  'src/deployment/secret-redaction/off-template-echo.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation refuses; cdkd resolves the shape, so it refuses nothing.',
  },
  'src/local/ecs-task-resolver/container.ts': {
    hits: 2,
    reason: 'A cross-stack Fn::GetAtt / Fn::Sub is template-language semantics.',
  },
  'src/provisioning/cloud-control/update.ts': {
    hits: 1,
    reason: 'RDS refuses a non-modifiable option setting itself; a service limit.',
  },
  'src/provisioning/providers/gamelift-game-server-group-provider.ts': {
    hits: 1,
    reason: 'The GameLift API requires LaunchTemplate; no default exists.',
  },
  'src/provisioning/providers/logs-delivery-destination-provider.ts': {
    hits: 1,
    reason: 'Schema typing of a policy value (an object only); cdkd treats a string as unusable.',
  },
  'src/types/resource/contexts.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation does with an empty rule list; cdkd skips it and succeeds.',
  },
  'src/utils/error-handler/refusal-errors.ts': {
    hits: 1,
    reason: 'Fn::Select out of bounds is template-language semantics.',
  },
  'src/cli/commands/destroy-runner/types.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation DELETE_FAILED keeps, not a refusal.',
  },
  'src/cli/commands/drift/baseline-keys.ts': {
    hits: 1,
    reason: 'A drift baseline note on a value shape; cdkd refuses nothing here.',
  },
  'src/cli/commands/export/changeset.ts': {
    hits: 1,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/composite-id-shapes.ts': {
    hits: 2,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/composite-id-splitters.ts': {
    hits: 1,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/composite-physical-id.ts': {
    hits: 2,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/import-plan.ts': {
    hits: 1,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/parameters.ts': {
    hits: 4,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/per-stack-phases.ts': {
    hits: 1,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/sg-ingress-rule-id.ts': {
    hits: 1,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/template-overlay.ts': {
    hits: 2,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/export/type-schema.ts': {
    hits: 2,
    reason: 'retire-cfn-stack / import / export text describing what CloudFormation does with a changeset, not a cdkd refusal.',
  },
  'src/cli/commands/scrub/producer-expression.ts': {
    hits: 1,
    reason: 'A malformed Fn::If is template-language semantics.',
  },
  'src/deployment/deploy-engine/deploy-flow/conditions.ts': {
    hits: 1,
    reason: 'An Output evaluating to AWS::NoValue is Outputs template semantics.',
  },
  'src/deployment/deploy-engine/outputs/resolve.ts': {
    hits: 1,
    reason: 'Two outputs declaring one Export.Name is template-language semantics.',
  },
  'src/deployment/deploy-engine/update-in-place/update-failure-remedy.ts': {
    hits: 1,
    reason: 'UpdatePolicy UseOnlineResharding is template semantics; the text describes CloudFormation.',
  },
  'src/deployment/deploy-engine/update-replace/create-first.ts': {
    hits: 2,
    reason: 'Custom-named replacement is template semantics.',
  },
  'src/deployment/rollback-executor/plan/failed-ops.ts': {
    hits: 2,
    reason: 'Describes what CloudFormation does with DeletionPolicy on a failed create, not a refusal.',
  },
  'src/provisioning/cloud-control/write-only-delete-parameters/final-snapshot-deletes.ts': {
    hits: 1,
    reason: 'DeletionPolicy Snapshot support is template semantics.',
  },
  'src/provisioning/providers/apigateway/stage-referent-detach.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation cleanup does; cdkd succeeds by detaching.',
  },
  'src/provisioning/providers/apigatewayv2/integration.ts': {
    hits: 1,
    reason: 'The API refuses a service integration without its subtype; a service requirement.',
  },
  'src/provisioning/providers/asg/update.ts': {
    hits: 2,
    reason: 'UpdatePolicy semantics (two instance-refresh policies declared together).',
  },
  'src/provisioning/providers/dynamodb-globaltable/drift.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation refuses; cdkd refuses nothing here.',
  },
  'src/provisioning/providers/dynamodb-globaltable/gsi-diff.ts': {
    hits: 1,
    reason: 'DynamoDB cannot modify an existing index KeySchema or Projection; a service limit.',
  },
  'src/provisioning/providers/dynamodb-globaltable/stream-removal.ts': {
    hits: 1,
    reason: 'DynamoDB itself refuses disabling the stream of a global table replica; a service limit.',
  },
  'src/provisioning/providers/dynamodb-globaltable/update-indexes.ts': {
    hits: 1,
    reason: 'DynamoDB cannot modify an existing index KeySchema or Projection; a service limit.',
  },
  'src/provisioning/providers/dynamodb-globaltable/update-plan.ts': {
    hits: 2,
    reason: 'DynamoDB itself refuses replica updates without an auto-scaled write side; a service limit.',
  },
  'src/provisioning/providers/dynamodb-globaltable/update-replicas.ts': {
    hits: 2,
    reason: 'Points at the refusal in update-plan.ts and warns on a replay; no refusal here.',
  },
  'src/provisioning/providers/dynamodb-table/read-current-state.ts': {
    hits: 1,
    reason: 'Explains why a disabled TTL read is omitted; no refusal.',
  },
  'src/provisioning/providers/dynamodb-table/update-billing.ts': {
    hits: 1,
    reason: 'DynamoDB itself requires ProvisionedThroughput on a flip to PROVISIONED; cdkd refuses nothing.',
  },
  'src/provisioning/providers/ec2/instance-build.ts': {
    hits: 1,
    reason: 'Points at refusals of shapes AWS itself refuses every time; the verdict rows are at their own sites.',
  },
  'src/provisioning/providers/ec2/security-group.ts': {
    hits: 1,
    reason: 'Explains which rule shape sends SourceSecurityGroupName; cdkd refuses nothing here.',
  },
  'src/provisioning/providers/ec2/subnet.ts': {
    hits: 1,
    reason: 'Describes what CloudFormation does; cdkd gave way and converges.',
  },
  'src/provisioning/providers/kinesis/shared.ts': {
    hits: 1,
    reason: 'The text constant of a refusal whose verdicts are the kinesis create / update rows.',
  },
  'src/provisioning/providers/logs-loggroup/create.ts': {
    hits: 1,
    reason: 'Safety guard: a log group already holding the name is not taken over.',
  },
  'src/provisioning/providers/route53/record-set-group.ts': {
    hits: 1,
    reason: 'Zone-name ambiguity: cdkd cannot choose between two hosted zones; no default exists.',
  },
  'src/provisioning/providers/s3-directory-bucket/delete.ts': {
    hits: 1,
    reason: 'Safety guard: the delete of a non-empty bucket would destroy data.',
  },
  'src/provisioning/providers/secretsmanager-secret/secret-value.ts': {
    hits: 1,
    reason: 'A template declaring both secret members is template semantics.',
  },
  'scripts/gen-sdk-create-defaults.ts': {
    hits: 16,
    reason: 'The `cfn-refuses` site table, dated as one campaign at its sdk-create-defaults-cfn-refuses marker.',
  },
  'scripts/cc-update-measurements.ts': {
    hits: 1,
    reason: 'A Cloud Control update measurement note: AWS fails the update for cdkd and CloudFormation alike; cdkd refuses nothing.',
  },
  'scripts/gen-held-key-creates.ts': {
    hits: 1,
    reason: 'Safety guard: a create must not take over a holder outside the stack.',
  },
  'scripts/gen-sdk-attr-coverage.ts': {
    hits: 1,
    reason: 'Reads the getatt-cfn-rejected-attributes set to leave it out of a coverage report.',
  },
  'scripts/refresh-cfn-schemas.mjs': {
    hits: 1,
    reason: 'Refresh guidance naming a measured set; the verdict is dated at its consumer.',
  },
  'src/deployment/intrinsic-resolver/ref-values.ts': {
    hits: 1,
    reason: 'Describes CloudFormation rejecting a masked parameter value; cdkd refuses nothing here.',
  },
  'src/cli/commands/export/stack-tree.ts': {
    hits: 1,
    reason: 'Stack-name syntax is CloudFormation API semantics, not a handler verdict.',
  },
  'src/provisioning/providers/s3-bucket/logging-destination.ts': {
    hits: 1,
    reason: 'S3 itself refuses a blank bucket name (CloudFormation forwards it); a service limit.',
  },
  'src/provisioning/providers/s3-bucket/sub-config.ts': {
    hits: 2,
    reason: 'cdkd warns and skips an empty rules collection; it refuses and fails nothing.',
  },
  'scripts/measure-property-shape.ts': {
    hits: 1,
    reason: 'The measurement script behind the property-shape row.',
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

  it('finds a marker near every "CloudFormation fails the same" comment in src and scripts', () => {
    const unmarked: string[] = [];
    expect(SCANNED.filter((file) => file.startsWith('scripts/')).length).toBeGreaterThan(50);
    for (const file of SCANNED) {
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
        SCANNED.includes(file) ? phraseLines(readFileSync(join(ROOT, file), 'utf8')).length : -1,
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
    expect(phraseLines('// CloudFormation refuses the same template.\n// CloudFormation fails that update too.')).toEqual([0, 1]);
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
