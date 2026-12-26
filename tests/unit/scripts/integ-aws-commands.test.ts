import { describe, it, expect } from 'vite-plus/test';
import {
  blankQuotedSpans,
  extractAwsInvocations,
  formatAwsCommandViolation,
  lintFixtureTreeAwsCommands,
  lintScriptAwsCommands,
  loadRemovedCommands,
  readFixtureScripts,
  parseRemovedCommandsContent,
  ALLOW_MARKER,
} from '../../../scripts/check-integ-aws-commands.js';
import { parseRemovalsSource } from '../../../scripts/refresh-aws-cli-removals.js';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const INTEG_ROOT = join(import.meta.dirname, '../../../tests/integration');
const TABLE = loadRemovedCommands();

describe('parseRemovalsSource', () => {
  it('parses a removals.py command-table block', () => {
    const src = `
      cmd_remover.remove(
          on_event='building-command-table.emr',
          remove_commands=[
              'run-job-flow',
              'list-instance-groups',
          ],
      )
    `;
    expect([...parseRemovalsSource(src).get('emr')!].sort()).toEqual([
      'list-instance-groups',
      'run-job-flow',
    ]);
  });

  it('merges several blocks for the same service', () => {
    const src = `
      cmd_remover.remove(on_event='building-command-table.ec2', remove_commands=['import-instance'])
      cmd_remover.remove(on_event='building-command-table.ec2', remove_commands=['import-volume'])
    `;
    expect([...parseRemovalsSource(src).get('ec2')!].sort()).toEqual([
      'import-instance',
      'import-volume',
    ]);
  });

  it('ignores a non-command-table event', () => {
    const src = `
      cmd_remover.remove(
          on_event='building-argument-table.emr.add-tags',
          remove_commands=['not-a-command-removal'],
      )
    `;
    expect(parseRemovalsSource(src).size).toBe(0);
  });
});

describe('the captured AWS CLI removal table', () => {
  it('carries the originating case', () => {
    expect(TABLE.removed.get('emr')?.has('list-instance-groups')).toBe(true);
  });

  it('does NOT contain the working sibling verb', () => {
    expect(TABLE.removed.get('emr')?.has('list-instance-fleets') ?? false).toBe(false);
    expect(TABLE.removed.get('emr')?.has('list-instances') ?? false).toBe(false);
  });

  it('covers a substantial number of services and verbs', () => {
    const verbs = [...TABLE.removed.values()].reduce((n, s) => n + s.size, 0);
    expect(TABLE.removed.size).toBeGreaterThan(10);
    expect(verbs).toBeGreaterThan(25);
    for (const svc of ['emr', 'ec2', 'lambda', 'logs', 'kinesis', 'ses']) {
      expect(TABLE.removed.has(svc), `no removals captured for ${svc}`).toBe(true);
    }
  });
});

describe('parseRemovedCommandsContent', () => {
  it('reads the fixture shape', () => {
    const t = parseRemovedCommandsContent(
      JSON.stringify({ $awsCliVersion: 'aws-cli/9.9.9', removed: { emr: ['list-instance-groups'] } })
    );
    expect(t.awsCliVersion).toBe('aws-cli/9.9.9');
    expect(t.removed.get('emr')?.has('list-instance-groups')).toBe(true);
  });

  it('degrades to an empty table on malformed input rather than throwing', () => {
    expect(parseRemovedCommandsContent('not json').removed.size).toBe(0);
    expect(parseRemovedCommandsContent('[]').removed.size).toBe(0);
  });
});

describe('extractAwsInvocations', () => {
  it('finds a plain invocation', () => {
    const inv = extractAwsInvocations('aws emr list-clusters --active\n');
    expect(inv).toHaveLength(1);
    expect([inv[0]!.service, inv[0]!.verb]).toEqual(['emr', 'list-clusters']);
  });

  it.each([
    ['command substitution', 'IDS="$(aws emr list-clusters --active)"'],
    ['if condition', 'if aws s3api head-object --bucket b --key k; then :; fi'],
    ['negated condition', 'if ! aws lambda get-function --function-name f; then :; fi'],
    ['pipeline', 'aws ec2 describe-vpcs --region us-east-1 | jq .'],
    ['chained', 'echo hi && aws sqs get-queue-url --queue-name q'],
    ['env prefix', 'AWS_PAGER="" aws logs describe-log-groups'],
    ['inside a for loop', 'for id in x; do aws ec2 delete-subnet --subnet-id "$id"; done'],
  ])('finds an invocation in the %s shape', (_label, body) => {
    expect(extractAwsInvocations(`${body}\n`)).toHaveLength(1);
  });

  it('finds the helper-argument probe form', () => {
    const inv = extractAwsInvocations(
      'assert_gone "state file still exists" aws s3api head-object --bucket b --key k\n'
    );
    expect(inv).toHaveLength(1);
    expect([inv[0]!.service, inv[0]!.verb]).toEqual(['s3api', 'head-object']);
  });

  it('finds a call through a function that forwards aws "$@"', () => {
    const inv = extractAwsInvocations(
      [
        '_probe_aws() {',
        '  AWS_CLI_AUTO_PROMPT=off AWS_PAGER= aws "$@" --output text',
        '}',
        'v="$(_probe_aws emr list-instance-groups --cluster-id j-1)"',
        'other_aws emr list-clusters',
      ].join('\n')
    );
    expect(inv.map((i) => `${i.service} ${i.verb}`)).toEqual(['emr list-instance-groups']);
    expect(lintScriptAwsCommands('x', 'f() { aws "$@"; }\nf emr list-instance-groups\n', TABLE)).toHaveLength(1);
  });

  it('joins a backslash continuation and reports the first line', () => {
    const inv = extractAwsInvocations('x=1\naws emr \\\n  list-clusters --active\n');
    expect(inv).toHaveLength(1);
    expect(inv[0]!.line).toBe(2);
    expect(inv[0]!.verb).toBe('list-clusters');
  });

  it('ignores an invocation inside a comment', () => {
    expect(extractAwsInvocations('# aws emr list-instance-groups is removed\n')).toEqual([]);
    expect(extractAwsInvocations('aws emr list-clusters # aws emr list-instance-groups\n')).toHaveLength(
      1
    );
  });

  it('skips a shape it cannot classify statically', () => {
    expect(extractAwsInvocations('aws "${SERVICE}" list-clusters\n')).toEqual([]);
    expect(extractAwsInvocations('aws --version\n')).toEqual([]);
  });

  it.each([
    ['prose in a double-quoted echo', 'echo "==> Verifying deploy via aws cli (sanity)"'],
    ['an ARN literal', 'ARN="arn:aws:s3:::my-bucket"'],
    ['an unquoted ARN literal', 'aws s3 rm arn:aws:s3:::my-bucket'],
    ['a JMESPath backtick literal', "QUERY=\"Tags[?Key==\\`aws:cdk:path\\`]\""],
    ['a single-quoted explanation', "echo 'do not call aws emr list-instance-groups'"],
  ])('does not parse %s as an invocation', (_label, body) => {
    const found = extractAwsInvocations(`${body}\n`).map((i) => `${i.service} ${i.verb}`);
    expect(found.filter((f) => f !== 's3 rm')).toEqual([]);
  });

  it('still sees an invocation inside a double-quoted command substitution', () => {
    const inv = extractAwsInvocations('IDS="$(aws emr list-clusters --active)"\n');
    expect(inv.map((i) => `${i.service} ${i.verb}`)).toEqual(['emr list-clusters']);
  });

  it.each([
    ['--region', 'aws --region us-east-1 emr list-instance-groups --cluster-id j-A'],
    ['--region=value', 'aws --region=us-east-1 emr list-instance-groups --cluster-id j-A'],
    ['a boolean global', 'aws --no-cli-pager emr list-instance-groups --cluster-id j-A'],
    ['two globals', 'aws --profile p --debug emr list-instance-groups --cluster-id j-A'],
    ['a global after the service', 'aws emr --region us-east-1 list-instance-groups --cluster-id j-A'],
    ['globals on both sides', 'aws --debug emr --region us-east-1 list-instance-groups'],
  ])('sees the invocation behind a leading global option: %s', (_label, body) => {
    const inv = extractAwsInvocations(`${body}\n`);
    expect(inv.map((i) => `${i.service} ${i.verb}`)).toEqual(['emr list-instance-groups']);
  });

  it.each([
    ['a quoted global value', 'aws --region "${REGION}" emr list-instance-groups --cluster-id j-A'],
    ['a single-quoted global value', "aws --region 'us-east-1' emr list-instance-groups"],
    ['a quoted value after the service', 'aws emr --region "${REGION}" list-instance-groups'],
  ])('sees the invocation when the global option value is quoted: %s', (_label, body) => {
    const inv = extractAwsInvocations(`${body}\n`);
    expect(inv.map((i) => `${i.service} ${i.verb}`)).toEqual(['emr list-instance-groups']);
  });

  it('does not parse the body of a multi-line quoted string as commands', () => {
    const script = [
      'run_it() {',
      '  node --input-type=module -e "',
      "import { EMRClient } from '@aws-sdk/client-emr';",
      '// do not use aws emr list-instance-groups here',
      'process.stdout.write(JSON.stringify(x));',
      '" "$1"',
      '}',
      'aws emr list-clusters --active',
    ].join('\n');
    const inv = extractAwsInvocations(`${script}\n`);
    expect(inv.map((i) => `${i.service} ${i.verb}`)).toEqual(['emr list-clusters']);
  });

  it('does not parse a heredoc body as commands', () => {
    const script = [
      'cat <<EOF',
      'never call aws emr list-instance-groups from a fixture',
      'EOF',
      'aws emr list-clusters --active',
    ].join('\n');
    const inv = extractAwsInvocations(`${script}\n`);
    expect(inv.map((i) => `${i.service} ${i.verb}`)).toEqual(['emr list-clusters']);
  });

  it('resumes scanning after a quoted heredoc delimiter', () => {
    const script = ["cat <<'EOF'", 'aws emr list-instance-groups', 'EOF', 'aws emr list-clusters'].join(
      '\n'
    );
    const inv = extractAwsInvocations(`${script}\n`);
    expect(inv.map((i) => `${i.service} ${i.verb}`)).toEqual(['emr list-clusters']);
  });

  it('marks the escape hatch on the same line and the line above', () => {
    const same = extractAwsInvocations(
      `aws emr list-instance-groups --cluster-id x # ${ALLOW_MARKER} proven to work here\n`
    );
    expect(same[0]!.allowed).toBe(true);

    const above = extractAwsInvocations(
      `# ${ALLOW_MARKER} proven to work here\naws emr list-instance-groups --cluster-id x\n`
    );
    expect(above[0]!.allowed).toBe(true);

    const inString = extractAwsInvocations(
      `echo "${ALLOW_MARKER} nope"; aws emr list-instance-groups --cluster-id x\n`
    );
    expect(inString.some((i) => i.allowed)).toBe(false);

    const trailingAbove = extractAwsInvocations(
      `aws emr list-clusters # ${ALLOW_MARKER} about this line only\naws emr list-instance-groups --cluster-id x\n`
    );
    const leaked = trailingAbove.find((i) => i.verb === 'list-instance-groups');
    expect(leaked?.allowed).toBe(false);
  });
});

describe('blankQuotedSpans', () => {
  it('blanks a double-quoted span but keeps a $( ) substitution inside it', () => {
    const out = blankQuotedSpans('IDS="prose $(aws emr list-clusters) more"');
    expect(out).toContain('$(aws emr list-clusters)');
    expect(out).not.toContain('prose');
    expect(out).toHaveLength('IDS="prose $(aws emr list-clusters) more"'.length);
  });

  it('blanks a single-quoted span entirely (no expansion happens there)', () => {
    const out = blankQuotedSpans("echo 'aws emr list-instance-groups'");
    expect(out).not.toContain('list-instance-groups');
    expect(out).toHaveLength("echo 'aws emr list-instance-groups'".length);
  });

  it('handles a nested quote inside a preserved substitution', () => {
    const out = blankQuotedSpans('X="$(aws emr describe-cluster --query "Cluster.Id")"');
    expect(out).toContain('aws emr describe-cluster');
  });

  it('does not treat an escaped quote as the closer', () => {
    const out = blankQuotedSpans('echo "a \\"b" ; aws emr list-clusters');
    expect(out).toContain('aws emr list-clusters');
  });

  it('pins the known limitations: unterminated quote, backticks, heredocs', () => {
    expect(blankQuotedSpans('echo "unterminated aws emr list-instance-groups')).not.toContain(
      'list-instance-groups'
    );
    expect(blankQuotedSpans('X="`aws emr list-clusters`"')).not.toContain('list-clusters');
    expect(blankQuotedSpans('aws emr list-clusters')).toContain('aws emr list-clusters');
  });
});

describe('lintScriptAwsCommands', () => {
  it('flags a removed command', () => {
    const v = lintScriptAwsCommands(
      'sample',
      'aws emr list-instance-groups --cluster-id j-ABC\n',
      TABLE
    );
    expect(v).toHaveLength(1);
    expect(v[0]!.verb).toBe('list-instance-groups');
    const report = formatAwsCommandViolation(v[0]!);
    expect(report).toContain('removal list');
    expect(report).toContain('@aws-sdk/client-*');
  });

  it('accepts the working sibling verb', () => {
    expect(
      lintScriptAwsCommands('sample', 'aws emr list-instance-fleets --cluster-id j-ABC\n', TABLE)
    ).toEqual([]);
  });

  it('accepts a same-named verb on a different service', () => {
    expect(lintScriptAwsCommands('sample', 'aws lexv2-runtime chat\n', TABLE)).toEqual([]);
    expect(lintScriptAwsCommands('sample', 'aws qbusiness chat\n', TABLE)).toHaveLength(1);
  });

  it('honors the escape hatch', () => {
    expect(
      lintScriptAwsCommands(
        'sample',
        `aws emr list-instance-groups --cluster-id j-ABC # ${ALLOW_MARKER} verified on CLI 1.x\n`,
        TABLE
      )
    ).toEqual([]);
  });
});

describe('integ fixture aws invocations (#1402)', () => {
  it('the violation path is right for BOTH shapes the walk now returns', () => {
    const at = (fixture: string): string =>
      formatAwsCommandViolation({
        fixture,
        line: 42,
        service: 'emr',
        verb: 'list-instance-groups',
        raw: 'aws emr list-instance-groups --cluster-id j-X',
      });
    expect(at('lambda')).toContain('tests/integration/lambda/verify.sh:42');
    expect(at('s3-versions.sh')).toContain('tests/integration/s3-versions.sh:42');
    expect(at('s3-versions.sh')).not.toContain('s3-versions.sh/verify.sh');
  });

  it('no fixture calls a command the AWS CLI removed', () => {
    const violations = lintFixtureTreeAwsCommands(INTEG_ROOT, TABLE);
    expect(violations.map(formatAwsCommandViolation).join('\n\n')).toBe('');
  });

  it('parses a substantial share of the fixture tree', () => {
    const stats = collectStats();
    expect(stats.fixtures).toBeGreaterThan(150);
    const scanned = readFixtureScripts(INTEG_ROOT);
    const helper = scanned.find((f) => f.fixture === 's3-versions.sh');
    expect(helper, 'tests/integration/s3-versions.sh is not being scanned').toBeDefined();
    const forwarder = scanned.find((f) => f.fixture === 'revert-identity.sh');
    expect(extractAwsInvocations(forwarder?.content ?? '').length).toBeGreaterThan(40);
    expect(helper?.content).toContain('aws s3api list-object-versions');
    expect(helper?.content).toContain('aws s3api delete-objects');
    // Keep floors ~0.93x and ceiling ~1.135x of the total measured by collectStats; move them
    // together.
    expect(stats.total).toBeGreaterThan(17350);
    expect(stats.services.size).toBeGreaterThan(136);
    expect(stats.verbs.size).toBeGreaterThan(1250);
    // The ceiling catches an extractor that counts non-invocations, which no floor can.
    expect(stats.total).toBeLessThan(21180);
    for (const svc of ['s3api', 'lambda', 'ec2', 'iam', 'logs']) {
      expect(stats.services.has(svc), `no aws ${svc} invocation parsed`).toBe(true);
    }
  });

  it('parses every invocation shape it claims to support', () => {
    const stats = collectStats();
    const floors: Omit<
      Record<keyof ReturnType<typeof collectStats>['shapes'], number>,
      'globalOption'
    > = {
      plain: 800,
      substitution: 800,
      helperArgument: 320,
      condition: 160,
    };
    // Exactly 0 on purpose: once a fixture uses a global option, give this shape a real floor.
    expect(stats.shapes.globalOption).toBe(0);
    for (const [name, floor] of Object.entries(floors)) {
      expect(
        stats.shapes[name as keyof typeof stats.shapes],
        `too few invocations parsed for shape: ${name}`
      ).toBeGreaterThan(floor);
    }
  });

  it('does not flag the fixtures that DISCUSS the removed command in comments', () => {
    const discussing = readdirSync(INTEG_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(INTEG_ROOT, e.name, 'verify.sh')))
      // Match the full invocation: a bare verb mention gives the positive control below nothing to
      // flag.
      .filter((e) =>
        readFileSync(join(INTEG_ROOT, e.name, 'verify.sh'), 'utf8').includes(
          'aws emr list-instance-groups'
        )
      )
      .map((e) => e.name);
    expect(discussing.length).toBeGreaterThan(0);
    for (const fixture of discussing) {
      const content = readFileSync(join(INTEG_ROOT, fixture, 'verify.sh'), 'utf8');
      expect(lintScriptAwsCommands(fixture, content, TABLE), `${fixture} falsely flagged`).toEqual(
        []
      );

      const uncommented = content
        .split('\n')
        .map((l) =>
          l.trimStart().startsWith('#') && l.includes('aws emr list-instance-groups')
            ? l.replace(/^(\s*)#\s?/, '$1')
            : l
        )
        .join('\n');
      expect(
        lintScriptAwsCommands(fixture, uncommented, TABLE).length,
        `${fixture}: fence is vacuous — uncommenting the mention did not flag`
      ).toBeGreaterThan(0);
    }
  });

  it('flags a removed verb spliced into a real fixture, reporting its line', () => {
    const real = readFileSync(join(INTEG_ROOT, 'emr-cluster', 'verify.sh'), 'utf8');
    expect(lintScriptAwsCommands('emr-cluster', real, TABLE)).toEqual([]);

    const lines = real.split('\n');
    lines.splice(10, 0, 'PROBE="$(aws emr list-instance-groups --cluster-id "${CID}")"');
    const violations = lintScriptAwsCommands('emr-cluster', lines.join('\n'), TABLE);

    expect(violations).toHaveLength(1);
    expect(violations[0]!.verb).toBe('list-instance-groups');
    expect(violations[0]!.line).toBe(11);
    expect(formatAwsCommandViolation(violations[0]!)).toContain(
      'tests/integration/emr-cluster/verify.sh:11'
    );
  });
});

function collectStats() {
  const services = new Set<string>();
  const verbs = new Set<string>();
  const shapes = {
    plain: 0,
    substitution: 0,
    helperArgument: 0,
    condition: 0,
    globalOption: 0,
  };
  let total = 0;

  // Use the lint's own enumeration, so a broken filter there trips the floors.
  const scripts = readFixtureScripts(INTEG_ROOT);

  for (const { content } of scripts) {
    for (const inv of extractAwsInvocations(content)) {
      total++;
      services.add(inv.service);
      verbs.add(inv.verb);
      if (/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*aws\s/.test(inv.raw)) shapes.plain++;
      if (inv.raw.includes('$(')) shapes.substitution++;
      if (/^(?:assert_gone|gone_probe)\b/.test(inv.raw)) shapes.helperArgument++;
      if (/^(?:if|while|until)\b|^!\s/.test(inv.raw)) shapes.condition++;
      if (/\baws\s+-/.test(inv.raw)) shapes.globalOption++;
    }
  }

  return { fixtures: scripts.length, total, services, verbs, shapes };
}
