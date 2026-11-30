import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Executable checks for `tests/integration/revert-identity.sh`, the helper
 * every `drift --revert` fixture uses to prove the revert kept the identity of
 * each resource it touched (go-to-k/cdkd#6639).
 *
 * The helper is sourced under the system bash (3.2 on macOS) with a fake
 * `cdkd` (`$CLI`, printing a `state show --json` document from a file) and a
 * fake `aws` on PATH (printing a value from a file and recording its argv), so
 * a case can change the state record or the AWS-side identity between the
 * two snapshots the way a replacement would.
 */

const HELPER = join(import.meta.dirname, '../../../tests/integration/revert-identity.sh');
const BASH = '/bin/bash';
const SPAWN_TIMEOUT_MS = 60_000;

let sandbox: string;
let statePath: string;
let awsValuePath: string;
let awsLog: string;
let cdkdLog: string;

function writeState(resources: Record<string, { resourceType: string; physicalId: string }>): void {
  writeFileSync(statePath, JSON.stringify({ state: { resources } }));
}

function setAwsByMatch(rows: ReadonlyArray<readonly [string, string]>): void {
  writeFileSync(`${awsValuePath}.by-match`, rows.map(([n, v]) => `${n}\t${v}`).join('\n') + '\n');
}

function setAwsValue(value: string): void {
  writeFileSync(awsValuePath, value);
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'cdkd-revert-identity-'));
  const bin = join(sandbox, 'bin');
  mkdirSync(bin);
  statePath = join(sandbox, 'state.json');
  awsValuePath = join(sandbox, 'aws-value');
  awsLog = join(sandbox, 'aws.log');
  cdkdLog = join(sandbox, 'cdkd.log');
  writeFileSync(
    join(bin, 'aws'),
    [
      '#!/bin/sh',
      `echo "$@" >> "${awsLog}"`,
      `if [ -f "${awsValuePath}.rc" ]; then cat "${awsValuePath}.rc" >&2; exit 254; fi`,
      // A read whose argv contains the text in `.fail-match` fails, as AWS
      // answers NoSuchEntity for one principal and not another.
      `if [ -f "${awsValuePath}.fail-match" ]; then case "$*" in *"$(cat "${awsValuePath}.fail-match")"*) echo NoSuchEntity >&2; exit 254 ;; esac; fi`,
      // A read whose argv contains a `<needle>\t<value>` line's needle of `.by-match`
      // prints that value (`\n` escapes expanded), first line first.
      `if [ -f "${awsValuePath}.by-match" ]; then while IFS="$(printf '\\t')" read -r n v; do case "$*" in *"$n"*) printf '%b\\n' "$v"; exit 0 ;; esac; done < "${awsValuePath}.by-match"; fi`,
      `cat "${awsValuePath}"`,
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'aws'), 0o755);
  writeFileSync(
    join(bin, 'fake-cdkd'),
    [
      '#!/bin/sh',
      `echo "$@" >> "${cdkdLog}"`,
      `if [ ! -f "${statePath}" ]; then echo "no state" >&2; exit 1; fi`,
      `cat "${statePath}"`,
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'fake-cdkd'), 0o755);
  writeState({
    Role1: { resourceType: 'AWS::IAM::Role', physicalId: 'Stack-Role1' },
    Sub1: {
      resourceType: 'AWS::SNS::Subscription',
      physicalId: 'arn:aws:sns:us-east-1:111111111111:t:0f0e-uuid',
    },
  });
  setAwsValue('AROAEXAMPLEUNIQUE1\n');
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

interface Run {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(snippet: string, extraEnv: Record<string, string> = {}): Run {
  const script = ['set -euo pipefail', `. "${HELPER}"`, snippet, ''].join('\n');
  const r = spawnSync(BASH, ['-c', script], {
    cwd: sandbox,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      PATH: `${join(sandbox, 'bin')}:/usr/bin:/bin:${process.env.PATH ?? ''}`,
      HOME: sandbox,
      TMPDIR: sandbox,
      LC_ALL: 'C',
      BASH_ENV: '',
      ENV: '',
      CLI: join(sandbox, 'bin', 'fake-cdkd'),
      STATE_BUCKET: 'state-bucket',
      REGION: 'us-east-1',
      ...extraEnv,
    },
  });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

const before = (): string => join(sandbox, 'before');
const after = (): string => join(sandbox, 'after');

describe('revert_identity_snapshot + revert_identity_assert_unchanged', () => {
  it('passes when nothing changed, and records one row per logical id', () => {
    const r = run(
      [
        `revert_identity_snapshot "${before()}" Stack Role1 Sub1`,
        `revert_identity_snapshot "${after()}" Stack Role1 Sub1`,
        `revert_identity_assert_unchanged "${before()}" "${after()}" 2`,
      ].join('\n'),
      {}
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('kept the identity of all 2 resource(s)');
    // `--output text` on every read: without it the CLI prints JSON `null`,
    // which no None guard catches and two snapshots would agree on.
    const calls = readFileSync(awsLog, 'utf8').trimEnd().split('\n');
    expect(calls.length).toBe(4);
    for (const call of calls) expect(call.endsWith('--output text')).toBe(true);
    const rows = readFileSync(before(), 'utf8').trimEnd().split('\n');
    expect(rows.shift()).toBe('#revert-identity\tStack\tus-east-1');
    expect(rows).toEqual([
      'Role1\tAWS::IAM::Role\tStack-Role1\tunique:AROAEXAMPLEUNIQUE1',
      'Sub1\tAWS::SNS::Subscription\tarn:aws:sns:us-east-1:111111111111:t:0f0e-uuid\tgen-id:AROAEXAMPLEUNIQUE1',
    ]);
  });

  it('passes the region to state show (--stack-region) and to the AWS probe', () => {
    const r = run(`revert_identity_snapshot "${before()}" Stack Sub1`, {
      REVERT_IDENTITY_REGION: 'us-west-2',
    });
    expect(r.status).toBe(0);
    expect(readFileSync(cdkdLog, 'utf8')).toContain(
      'state show Stack --state-bucket state-bucket --stack-region us-west-2 --json'
    );
    expect(readFileSync(awsLog, 'utf8')).toContain('--region us-west-2');
  });

  it('FAILS when the AWS-side identity changed under the same physical id (a name-keyed replacement)', () => {
    const r = run(
      [
        `revert_identity_snapshot "${before()}" Stack Role1`,
        `printf 'AROANEWROLEAFTERREPLACE\\n' > "${awsValuePath}"`,
        `revert_identity_snapshot "${after()}" Stack Role1`,
        `revert_identity_assert_unchanged "${before()}" "${after()}" 1`,
      ].join('\n')
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('REPLACED or re-created a resource');
    expect(r.stderr).toContain('AROANEWROLEAFTERREPLACE');
  });

  it('FAILS when the state physical id changed', () => {
    const r = run(
      [
        `revert_identity_snapshot "${before()}" Stack Role1`,
        `printf '%s' '{"state":{"resources":{"Role1":{"resourceType":"AWS::IAM::Role","physicalId":"Stack-Role1-new"}}}}' > "${statePath}"`,
        `revert_identity_snapshot "${after()}" Stack Role1`,
        `revert_identity_assert_unchanged "${before()}" "${after()}" 1`,
      ].join('\n')
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('REPLACED or re-created a resource');
  });

  it.each([
    ['empty', ''],
    ['None', 'None\n'],
  ])('FAILS when the AWS probe reads %s', (_label, value) => {
    setAwsValue(value);
    const r = run(`revert_identity_snapshot "${before()}" Stack Role1 || exit 1; echo unreachable`);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('unreachable');
    expect(r.stderr).toContain('probe of');
  });

  it('FAILS when the AWS probe itself fails', () => {
    writeFileSync(`${awsValuePath}.rc`, 'An error occurred (NoSuchEntity)');
    const r = run(`revert_identity_snapshot "${before()}" Stack Role1 || exit 1; echo unreachable`);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('unreachable');
  });

  it('FAILS when state show fails, even called from an `||` context (errexit off)', () => {
    rmSync(statePath);
    const r = run(`revert_identity_snapshot "${before()}" Stack Role1 || exit 7; echo unreachable`);
    expect(r.status).toBe(7);
    expect(r.stderr).toContain("'state show Stack' failed");
  });

  it('FAILS when a logical id is missing from state', () => {
    const r = run(`revert_identity_snapshot "${before()}" Stack Role1 Missing1 || exit 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Missing1 has no state record');
  });

  it('FAILS for a type with no probe, at the snapshot AND at the assert', () => {
    writeState({ Thing: { resourceType: 'AWS::Fake::Thing', physicalId: 'thing-1' } });
    const snap = run(`revert_identity_snapshot "${before()}" Stack Thing || exit 1`);
    expect(snap.status).toBe(1);
    expect(snap.stderr).toContain('no AWS identity probe for AWS::Fake::Thing');
    // The row it leaves behind must not pass the comparison either, even
    // against an identical copy.
    const cmp = run(
      [
        `cp "${before()}" "${after()}"`,
        `revert_identity_assert_unchanged "${before()}" "${after()}" 1`,
      ].join('\n')
    );
    expect(existsSync(before())).toBe(true);
    expect(cmp.status).toBe(1);
    expect(cmp.stderr).toContain('empty or unprobed row');
  });

  it('FAILS on an empty field in a snapshot row', () => {
    const row = 'Role1\tAWS::IAM::Role\t\tunique:x\n';
    writeFileSync(before(), row);
    writeFileSync(after(), row);
    const r = run(`revert_identity_assert_unchanged "${before()}" "${after()}" 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('empty or unprobed row');
  });

  it('FAILS on a row-count mismatch, either side', () => {
    const r = run(
      [
        `revert_identity_snapshot "${before()}" Stack Role1 Sub1`,
        `revert_identity_snapshot "${after()}" Stack Role1 Sub1`,
        `revert_identity_assert_unchanged "${before()}" "${after()}" 3`,
      ].join('\n')
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('holds 2 row(s), want 3');
    const r2 = run(
      [
        `revert_identity_snapshot "${before()}" Stack Role1 Sub1`,
        `revert_identity_snapshot "${after()}" Stack Role1`,
        `revert_identity_assert_unchanged "${before()}" "${after()}" 2`,
      ].join('\n')
    );
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain('holds 1 row(s), want 2');
  });

  it.each(['0', '', 'two'])('FAILS on an expected count of %j (vacuity guard)', (want) => {
    writeFileSync(before(), '');
    writeFileSync(after(), '');
    const r = run(`revert_identity_assert_unchanged "${before()}" "${after()}" "${want}"`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('must be a positive integer');
  });

  it('FAILS when a snapshot file is missing', () => {
    const r = run(`revert_identity_assert_unchanged "${before()}" "${after()}" 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is missing');
  });

  it("passes a type's extra read value (the owning API id) from the state record to its probe", () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        state: {
          resources: {
            Stage1: {
              resourceType: 'AWS::ApiGatewayV2::Stage',
              physicalId: '$default',
              properties: { ApiId: 'abc123' },
            },
            Rule1: {
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              physicalId: 'sg-1|tcp|443|443',
              attributes: { Id: 'sgr-0123' },
            },
            Res1: {
              resourceType: 'AWS::ApiGateway::Resource',
              physicalId: 'res9',
              properties: { RestApiId: 'rest42' },
            },
          },
        },
      })
    );
    setAwsValue('2026-11-20T00:00:00Z\n');
    const r = run(`revert_identity_snapshot "${before()}" Stack Stage1 Rule1 Res1`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const calls = readFileSync(awsLog, 'utf8');
    expect(calls).toContain('apigatewayv2 get-stage --region us-east-1 --api-id abc123 --stage-name $default');
    expect(calls).toContain('--security-group-rule-ids sgr-0123');
    expect(calls).toContain('apigateway get-resource --region us-east-1 --rest-api-id rest42 --resource-id res9');
  });

  it('reads the service-policy, alias, inline-policy and membership types from the record', () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        state: {
          resources: {
            Q: { resourceType: 'AWS::SQS::Queue', physicalId: 'https://sqs.us-east-1.amazonaws.com/1/q' },
            QP: {
              resourceType: 'AWS::SQS::QueuePolicy',
              physicalId: 'https://sqs.us-east-1.amazonaws.com/1/q,https://sqs.us-east-1.amazonaws.com/1/q2',
              properties: { Queues: ['https://sqs.us-east-1.amazonaws.com/1/q'] },
            },
            TP: {
              resourceType: 'AWS::SNS::TopicPolicy',
              physicalId: 'arn:aws:sns:us-east-1:1:t,arn:aws:sns:us-east-1:1:t2',
              properties: { Topics: ['arn:aws:sns:us-east-1:1:t'] },
            },
            AL: {
              resourceType: 'AWS::KMS::Alias',
              physicalId: 'key-id-1',
              properties: { AliasName: 'alias/x' },
            },
            SP: {
              resourceType: 'AWS::SecretsManager::ResourcePolicy',
              physicalId: 'some-other-id',
              properties: { SecretId: 'arn:aws:secretsmanager:us-east-1:1:secret:s-AbCdEf' },
            },
            RP: {
              resourceType: 'AWS::IAM::RolePolicy',
              physicalId: 'x|y',
              properties: { PolicyName: 'pol', RoleName: 'rol' },
            },
            UP: {
              resourceType: 'AWS::IAM::UserPolicy',
              physicalId: 'x|y',
              properties: { PolicyName: 'pol', UserName: 'usr' },
            },
            GP: {
              resourceType: 'AWS::IAM::GroupPolicy',
              physicalId: 'x|y',
              properties: { PolicyName: 'pol', GroupName: 'grp' },
            },
            UG: {
              resourceType: 'AWS::IAM::UserToGroupAddition',
              physicalId: 'UG',
              properties: { GroupName: 'grp', Users: ['usr'] },
            },
          },
        },
      })
    );
    setAwsValue('usr\tother\n');
    setAwsByMatch([
      ['--attribute-names CreatedTimestamp', '1700000000'],
      ['kms describe-key', 'key-123'],
      ['kms list-aliases', '2026-01-01T00:00:00Z'],
    ]);
    const r = run(`revert_identity_snapshot "${before()}" Stack Q QP TP AL SP RP UP GP UG`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const calls = readFileSync(awsLog, 'utf8');
    expect(calls).toContain('sqs get-queue-attributes --region us-east-1 --queue-url https://sqs.us-east-1.amazonaws.com/1/q --attribute-names CreatedTimestamp');
    expect(calls).toContain('--attribute-names Policy');
    expect(calls).toContain('sns get-topic-attributes --region us-east-1 --topic-arn arn:aws:sns:us-east-1:1:t --query Attributes.Policy');
    expect(calls).toContain('kms describe-key --region us-east-1 --key-id alias/x');
    expect(calls).toContain('kms list-aliases --region us-east-1 --key-id');
    expect(calls).toContain("Aliases[?AliasName=='alias/x'].CreationDate | [0]");
    expect(calls).toContain('secretsmanager get-resource-policy --region us-east-1 --secret-id arn:aws:secretsmanager:us-east-1:1:secret:s-AbCdEf');
    expect(calls).toContain('iam get-role-policy --role-name rol --policy-name pol');
    expect(calls).toContain('iam get-user-policy --user-name usr --policy-name pol');
    expect(calls).toContain('iam get-group-policy --group-name grp --policy-name pol');
    expect(calls).toContain('iam get-group --group-name grp --query Users[].UserName');
    const rows = readFileSync(before(), 'utf8');
    expect(rows).toContain('Q\tAWS::SQS::Queue\thttps://sqs.us-east-1.amazonaws.com/1/q\tunique:1700000000\n');
    expect(rows).toContain('\tunique:2026-01-01T00:00:00Z\n');
    // describe-key's KeyId reaches list-aliases.
    expect(calls).toContain('kms list-aliases --region us-east-1 --key-id key-123 --query');
    expect(rows).toContain('\tno-id:policy-on-queue\n');
    expect(rows).toContain('\tno-id:policy-on-topic\n');
    expect(rows).toContain('\tno-id:policy-on-secret\n');
    expect(rows).toContain('\tno-id:inline-policy:pol|rol\n');
    expect(rows).toContain('\tno-id:members-of:grp|usr\n');
    // A membership whose user left the group, and a policy AWS reads as None, FAIL.
    setAwsValue('other\n');
    const gone = run(`revert_identity_snapshot "${after()}" Stack UG || exit 1`);
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain('AWS::IAM::UserToGroupAddition probe');
    setAwsValue('None\n');
    const none = run(`revert_identity_snapshot "${after()}" Stack TP || exit 1`);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain('AWS::SNS::TopicPolicy probe');
  });

  it.each([
    ['AWS::IAM::RolePolicy', { PolicyName: 'pol' }],
    ['AWS::IAM::UserPolicy', { PolicyName: 'pol' }],
    ['AWS::IAM::GroupPolicy', { PolicyName: 'pol' }],
  ])('FAILS for %s when the record names no principal', (type, properties) => {
    writeFileSync(
      statePath,
      JSON.stringify({ state: { resources: { P: { resourceType: type, physicalId: 'pol|x', properties } } } })
    );
    const r = run(`revert_identity_snapshot "${before()}" Stack P || exit 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${type} probe`);
  });

  it.each([
    ['AWS::SQS::QueuePolicy', { Queues: ['https://sqs.us-east-1.amazonaws.com/1/q'] }],
    ['AWS::SecretsManager::ResourcePolicy', { SecretId: 'arn:aws:secretsmanager:us-east-1:1:secret:s-AbCdEf' }],
  ])('FAILS for %s when AWS reads no policy (None)', (type, properties) => {
    writeFileSync(
      statePath,
      JSON.stringify({ state: { resources: { P: { resourceType: type, physicalId: 'p', properties } } } })
    );
    setAwsValue('None\n');
    const r = run(`revert_identity_snapshot "${before()}" Stack P || exit 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${type} probe`);
  });

  it.each([
    ['AWS::Logs::LogGroup', '/lg', {}, 'creationTime'],
    ['AWS::KMS::Alias', 'alias/x', { AliasName: 'alias/x' }, 'kms list-aliases'],
  ])('%s: a None page line and a date line read as the date, all-None FAILS', (type, pid, properties, needle) => {
    writeFileSync(
      statePath,
      JSON.stringify({ state: { resources: { P: { resourceType: type, physicalId: pid, properties } } } })
    );
    setAwsValue('x\n');
    setAwsByMatch([
      ['kms describe-key', 'key-1'],
      [needle, 'None\\n2026-02-02T00:00:00Z'],
    ]);
    const ok = run(`revert_identity_snapshot "${before()}" Stack P`);
    expect(ok.stderr).toBe('');
    expect(ok.status).toBe(0);
    expect(readFileSync(before(), 'utf8')).toContain('\tunique:2026-02-02T00:00:00Z\n');
    setAwsByMatch([
      ['kms describe-key', 'key-1'],
      [needle, 'None\\nNone'],
    ]);
    const none = run(`revert_identity_snapshot "${after()}" Stack P || exit 1`);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain(`${type} probe`);
  });

  it.each([
    ['AWS::KMS::Alias', {}],
    ['AWS::SQS::QueuePolicy', {}],
    ['AWS::SNS::TopicPolicy', {}],
    ['AWS::SecretsManager::ResourcePolicy', {}],
    ['AWS::IAM::UserToGroupAddition', { GroupName: 'grp', Users: [] }],
    ['AWS::IAM::UserToGroupAddition', { Users: ['usr'] }],
  ])('FAILS for %s when the record lacks what its probe reads (%j)', (type, properties) => {
    writeFileSync(
      statePath,
      JSON.stringify({ state: { resources: { P: { resourceType: type, physicalId: 'p', properties } } } })
    );
    const r = run(`revert_identity_snapshot "${before()}" Stack P || exit 1`);
    expect(r.status).toBe(1);
  });

  it.each(['a,b', 'a b', 'a|b'])('FAILS naming a UserToGroupAddition user %j the probe cannot carry', (user) => {
    writeFileSync(
      statePath,
      JSON.stringify({
        state: {
          resources: {
            UG: {
              resourceType: 'AWS::IAM::UserToGroupAddition',
              physicalId: 'UG',
              properties: { GroupName: 'grp', Users: ['ok', user] },
            },
          },
        },
      })
    );
    const r = run(`revert_identity_snapshot "${before()}" Stack UG || exit 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('lists a user the probe cannot carry');
    expect(r.stderr).toContain(JSON.stringify(user));
  });

  it('FAILS when a type needing an extra read value has none recorded', () => {
    writeState({ Stage1: { resourceType: 'AWS::ApiGatewayV2::Stage', physicalId: 'prod' } });
    const r = run(`revert_identity_snapshot "${before()}" Stack Stage1 || exit 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no ApiId');
  });

  it('reads a Lambda permission by its Sid, and FAILS once the statement is gone', () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        state: {
          resources: {
            Perm1: {
              resourceType: 'AWS::Lambda::Permission',
              physicalId: 'arn:aws:lambda:us-east-1:1:function:fn|sid-1',
              properties: { FunctionName: 'fn' },
            },
          },
        },
      })
    );
    setAwsValue(JSON.stringify({ Statement: [{ Sid: 'other' }, { Sid: 'sid-1' }] }));
    const ok = run(`revert_identity_snapshot "${before()}" Stack Perm1`);
    expect(ok.status).toBe(0);
    expect(readFileSync(before(), 'utf8')).toContain('\tno-id:sid-1\n');
    expect(readFileSync(awsLog, 'utf8')).toContain('lambda get-policy --region us-east-1 --function-name fn ');
    setAwsValue(JSON.stringify({ Statement: [{ Sid: 'other' }] }));
    const gone = run(`revert_identity_snapshot "${after()}" Stack Perm1 || exit 1`);
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain('probe of');
  });

  it('reads a global table in every replica region the record lists', () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        state: {
          resources: {
            Gt1: {
              resourceType: 'AWS::DynamoDB::GlobalTable',
              physicalId: 'tbl',
              properties: { Replicas: [{ Region: 'us-west-2' }, { Region: 'us-east-1' }] },
            },
          },
        },
      })
    );
    setAwsValue('tid-1\n');
    const r = run(`revert_identity_snapshot "${before()}" Stack Gt1`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(before(), 'utf8')).toContain('\tunique:us-east-1=tid-1,us-west-2=tid-1,\n');
    const calls = readFileSync(awsLog, 'utf8');
    expect(calls).toContain('describe-table --region us-east-1 --table-name tbl');
    expect(calls).toContain('describe-table --region us-west-2 --table-name tbl');
    setAwsValue('None\n');
    const gone = run(`revert_identity_snapshot "${after()}" Stack Gt1 || exit 1`);
    expect(gone.status).toBe(1);
  });

  it('reads a secret by its CreatedDate, and FAILS once the secret is re-created', () => {
    const arn = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:s-AbCdEf';
    writeState({ S1: { resourceType: 'AWS::SecretsManager::Secret', physicalId: arn } });
    setAwsValue('2026-11-20T23:08:33.772000+09:00\n');
    const r = run(`revert_identity_snapshot "${before()}" Stack S1`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(before(), 'utf8')).toContain('\tunique:2026-11-20T23:08:33.772000+09:00\n');
    const calls = readFileSync(awsLog, 'utf8');
    expect(calls).toContain(`secretsmanager describe-secret --region us-east-1 --secret-id ${arn}`);
    expect(calls).toContain('--query CreatedDate');
    expect(calls).not.toContain('get-secret-value');
    setAwsValue('2026-11-20T23:09:08.449000+09:00\n');
    const after2 = run(
      `revert_identity_snapshot "${after()}" Stack S1 && revert_identity_assert_unchanged "${before()}" "${after()}" 1 || exit 1`
    );
    expect(after2.status).toBe(1);
  });

  it('classes an S3 bucket no-id (its CreationDate moves on a policy edit)', () => {
    writeState({ B1: { resourceType: 'AWS::S3::Bucket', physicalId: 'bkt' } });
    setAwsValue('bkt\n');
    const r = run(`revert_identity_snapshot "${before()}" Stack B1`);
    expect(r.status).toBe(0);
    expect(readFileSync(before(), 'utf8')).toContain('\tno-id:bkt\n');
    expect(readFileSync(awsLog, 'utf8')).not.toContain('CreationDate');
  });

  it('prefers ${CDKD} over ${CLI}', () => {
    const r = run(`revert_identity_snapshot "${before()}" Stack Role1 || exit 1`, {
      CDKD: join(sandbox, 'bin', 'nope-cdkd'),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("'state show Stack' failed");
  });

  it.each([
    ['no region', { REGION: '' }, 'needs a region'],
    ['no state bucket', { STATE_BUCKET: '' }, 'needs a region'],
    ['no cdkd invocation', { CLI: '' }, 'no ${CDKD} / ${CLI} / ${LOCAL_DIST}'],
  ])('FAILS with %s', (_label, env, needle) => {
    const r = run(`revert_identity_snapshot "${before()}" Stack Role1 || exit 1`, env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(needle);
  });

  it('FAILS when state show prints something other than JSON', () => {
    writeFileSync(statePath, 'not json');
    const r = run(`revert_identity_snapshot "${before()}" Stack Role1 || exit 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not JSON');
  });

  it("FAILS by name, before any read, when the snapshot's directory is gone", () => {
    const out = join(sandbox, 'removed-dir', 'ids-before');
    const r = run(`revert_identity_snapshot "${out}" Stack Role1 || exit 1; echo unreachable`);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('unreachable');
    expect(r.stderr).toContain('FAIL: revert_identity_snapshot: the directory of');
    expect(r.stderr).not.toContain('No such file or directory');
    expect(existsSync(cdkdLog)).toBe(false);
    expect(existsSync(awsLog)).toBe(false);
  });

  it('reads an inline IAM policy on its first principal, and a Route 53 record by zone, name and type', () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        state: {
          resources: {
            Pol1: {
              resourceType: 'AWS::IAM::Policy',
              physicalId: 'SharedPolicy',
              properties: { Roles: ['RoleA', 'RoleB'] },
            },
            Rec1: { resourceType: 'AWS::Route53::RecordSet', physicalId: 'Z1|*.example.com.|A' },
          },
        },
      })
    );
    // Route 53 answers `<name>\t<type>`, spelling the wildcard `\052`.
    setAwsValue('\\052.example.com.\tA\n');
    const r = run(`revert_identity_snapshot "${before()}" Stack Rec1`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(before(), 'utf8')).toContain('\tno-id:record:Z1|*.example.com.|A\n');
    setAwsValue('\\052.example.com.\tTXT\n');
    expect(run(`revert_identity_snapshot "${after()}" Stack Rec1 || exit 1`).status).toBe(1);
    setAwsValue('SharedPolicy\n');
    const p = run(`revert_identity_snapshot "${before()}" Stack Pol1`);
    expect(p.status).toBe(0);
    expect(readFileSync(awsLog, 'utf8')).toContain(
      'iam get-role-policy --role-name RoleA --policy-name SharedPolicy'
    );
  });

  it('keeps an inline IAM policy row stable while ONE principal lost its copy, and FAILS once every principal did', () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        state: {
          resources: {
            Pol1: {
              resourceType: 'AWS::IAM::Policy',
              physicalId: 'SharedPolicy',
              properties: { Roles: ['RoleA', 'RoleB'], Users: ['UserC'] },
            },
          },
        },
      })
    );
    setAwsValue('SharedPolicy\n');
    // Before the revert: the copy on RoleA was removed out of band.
    writeFileSync(`${awsValuePath}.fail-match`, '--role-name RoleA ');
    const b = run(`revert_identity_snapshot "${before()}" Stack Pol1`);
    expect(b.stderr).toBe('');
    expect(b.status).toBe(0);
    const calls = readFileSync(awsLog, 'utf8');
    expect(calls).toContain('iam get-role-policy --role-name RoleB --policy-name SharedPolicy');
    expect(calls).toContain('iam get-user-policy --user-name UserC --policy-name SharedPolicy');
    // After it: restored on RoleA. The row must be unchanged.
    rmSync(`${awsValuePath}.fail-match`);
    const a = run(
      [
        `revert_identity_snapshot "${after()}" Stack Pol1`,
        `revert_identity_assert_unchanged "${before()}" "${after()}" 1`,
      ].join('\n')
    );
    expect(a.stderr).toBe('');
    expect(a.status).toBe(0);
    // Gone from every principal: the probe fails.
    writeFileSync(`${awsValuePath}.fail-match`, '--policy-name SharedPolicy');
    const gone = run(`revert_identity_snapshot "${after()}" Stack Pol1 || exit 1`);
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain('AWS::IAM::Policy probe');
  });

  it('FAILS a snapshot with no logical ids', () => {
    const r = run(`revert_identity_snapshot "${before()}" Stack || exit 1`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('needs <out-file> <stack> <logicalId>');
  });
});

describe('revert_identity_verify', () => {
  const log = (): string => join(sandbox, 'revert.log');

  it('takes the AFTER snapshot of the recorded stack, region and ids, then passes', () => {
    writeFileSync(log(), '  ✓ reverted\n');
    const r = run(
      [
        `REVERT_IDENTITY_REGION=us-west-2 revert_identity_snapshot "${before()}" Stack Role1 Sub1`,
        `: > "${cdkdLog}"`,
        `revert_identity_verify "${before()}" "${after()}" 2 "${log()}"`,
      ].join('\n')
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(cdkdLog, 'utf8')).toContain('state show Stack --state-bucket state-bucket --stack-region us-west-2 --json');
    expect(readFileSync(after(), 'utf8')).toBe(readFileSync(before(), 'utf8'));
  });

  it('judges identity FIRST: a replaced resource whose output lacks the refusal wording FAILs on identity', () => {
    writeFileSync(log(), '  recorded the identity the revert returned on 1 resource(s)\n');
    const r = run(
      [
        `revert_identity_snapshot "${before()}" Stack Sub1`,
        `printf '%s' '{"state":{"resources":{"Sub1":{"resourceType":"AWS::SNS::Subscription","physicalId":"arn:aws:sns:us-east-1:111111111111:t:new-uuid"}}}}' > "${statePath}"`,
        `revert_identity_verify "${before()}" "${after()}" 1 "${log()}" expect-refusal`,
      ].join('\n')
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('REPLACED or re-created a resource');
    expect(r.stderr).not.toContain('expected to be refused');
  });

  it('then runs the output check with its options', () => {
    writeFileSync(log(), 'Replacing Stack/Role1\n');
    const r = run(
      [
        `revert_identity_snapshot "${before()}" Stack Role1`,
        `revert_identity_verify "${before()}" "${after()}" 1 "${log()}"`,
      ].join('\n')
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('reports a replacement or re-create');
  });

  it('FAILS a count that differs from the BEFORE rows', () => {
    writeFileSync(log(), 'ok\n');
    const r = run(
      [
        `revert_identity_snapshot "${before()}" Stack Role1 Sub1`,
        `revert_identity_verify "${before()}" "${after()}" 3 "${log()}"`,
      ].join('\n')
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('want 3');
  });

  it('FAILS without a BEFORE snapshot', () => {
    writeFileSync(log(), 'ok\n');
    const r = run(`revert_identity_verify "${before()}" "${after()}" 1 "${log()}"`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no BEFORE snapshot');
  });
});

describe('revert_output_assert_no_replacement', () => {
  const log = (): string => join(sandbox, 'revert.log');
  const check = (body: string, opt = ''): Run => {
    writeFileSync(log(), body);
    return run(`revert_output_assert_no_replacement "${log()}" ${opt}`);
  };

  it('passes an ordinary revert output', () => {
    const r = check('  ✓ Stack/Queue1 (AWS::SQS::Queue): reverted\n\nRevert summary: 1 reverted.\n');
    expect(r.status).toBe(0);
  });

  it.each([
    'Replacing Stack/Topic1 (AWS::SNS::Subscription)',
    '\u001b[33m  Re-creating the subscription\u001b[0m',
    'recreated Stack/Role1',
    'the subscription was replaced',
  ])('FAILS on replacement wording: %j', (line) => {
    const r = check(`ok\n${line}\n`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('reports a replacement or re-create');
  });

  it("ignores aws-cdk-lib's own synth WARNING lines", () => {
    const r = check(
      '[WARNING] aws-cdk-lib.aws_x.Foo#bar is deprecated. replaced by baz\n  ✓ reverted\n'
    );
    expect(r.status).toBe(0);
  });

  it("allows the IAM providers' keeps-its-name line in the default mode", () => {
    const r = check(
      "IAM role Role1: RoleName is not reverted — the role legacy-Role1 keeps its name (the reverted properties derive Stack-Role1), since a drift revert never replaces a role. 'cdkd drift' keeps reporting the name\n"
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it("FAILS cdkd's refusal wording when no refusal is expected", () => {
    const r = check(
      '  ✗ Stack/Sub1 (AWS::SNS::Subscription): Endpoint changed, so reverting it would replace it, and a drift revert never replaces a resource. Nothing was changed; re-create it by deploying the stack without it and then with it again (anything that references it has to come out with it), or by destroying and re-deploying the stack (which deletes every resource in the stack, with its data)\n'
    );
    expect(r.status).toBe(1);
  });

  it.each([
    'a drift revert never replaces a resource. Nothing was changed; re-create it by deploying the stack without it and then with it again (anything that references it has to come out with it), or by destroying and re-deploying the stack (which deletes every resource in the stack, with its data)',
    '1 resource(s) cannot be reverted in place, and a deploy does not re-create them: after a drift the template still matches cdkd state, so a deploy (with or without --replace) leaves them unchanged. To put the cdkd-state values back into AWS, for each of them, re-create it by deploying the stack without it and then with it again (anything that references it has to come out with it), or by destroying and re-deploying the stack (which deletes every resource in the stack, with its data).',
    'AWS::Lambda::Permission (Perm1) cannot be updated in place: use cdkd deploy with --replace, or change the resource definition',
    // go-to-k/cdkd#6734: the IAM policy attach refusal's remedy.
    '  ✗ Stack/SharedPolicy (AWS::IAM::Policy): AWS update failed — Cannot attach IAM policy SharedPolicy to IAM role MixedRole1 (its RoleId differs): the principal holding the name cdkd recorded is not the one cdkd created, so cdkd sent the policy to no principal (granting nothing) and kept the principals\' records. For MixedRole1: if you replaced it yourself, adopt the new one with cdkd import --force and re-run',
  ])('expect-refusal allows refusal wording: %j', (line) => {
    const r = check(`${line}\n`, 'expect-refusal');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('expect-refusal still FAILS a replacement line beside the refusal', () => {
    const r = check(
      'a drift revert never replaces a resource\nReplacing Stack/Other1\n',
      'expect-refusal'
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Replacing Stack/Other1');
  });

  it('expect-refusal FAILS when the refusal wording is absent (drifted wording)', () => {
    const r = check('  ✗ Stack/Sub1: refused\n', 'expect-refusal');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('carries none of cdkd');
  });

  it.each(['', 'expect-refusal'])(
    'FAILS the provider-REPLACED backstop line in mode %j',
    (opt) => {
      const r = check(
        '  ✗ Stack/Sub1 (AWS::SNS::Subscription): the provider REPLACED the resource or changed its identity instead of reverting it in place (x)\na drift revert never replaces a resource\n',
        opt
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('backstop');
    }
  );

  it('FAILS on a missing or empty log', () => {
    expect(run(`revert_output_assert_no_replacement "${join(sandbox, 'nope')}"`).status).toBe(1);
    expect(check('').status).toBe(1);
  });

  describe('ignore=<literal>: a fixture name carrying the needle', () => {
    const out = [
      'CdkdRecreateParentChildPermissionExample (us-east-1)',
      '  ✗ CdkdRecreateParentChildPermissionExample/ChildPermission (AWS::Lambda::Permission): could not revert: a drift revert never replaces a resource',
      '  ✓ CdkdRecreateParentChildPermissionExample/Asg (AWS::AutoScaling::AutoScalingGroup): SuspendedProcesses [ReplaceUnhealthy]',
      '',
    ].join('\n');

    it('FAILS a correct refused revert whose stack name carries the needle when nothing is ignored', () => {
      const r = check(out, 'expect-refusal');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('CdkdRecreateParentChildPermissionExample (us-east-1)');
    });

    it('passes it once the stack name and the property name are ignored', () => {
      const r = check(
        out,
        'expect-refusal ignore=CdkdRecreateParentChildPermissionExample ignore=ReplaceUnhealthy'
      );
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    });

    it('still FAILS a replacement line beside an ignored name', () => {
      const r = check(
        `${out}Replacing CdkdRecreateParentChildPermissionExample/Other1\n`,
        'expect-refusal ignore=CdkdRecreateParentChildPermissionExample ignore=ReplaceUnhealthy'
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('Replacing <ignored>/Other1');
    });

    it('ignores the literal only, never as a pattern', () => {
      // As a regex `Re.reate` would also match `Recreate` and hide it.
      const r = check('Recreate\n', 'ignore=Re.reate');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('Recreate');
    });

    it('always ignores the state bucket name (a run-chosen name cdkd echoes)', () => {
      const body = 'Revert completed with 1 resource error(s) ... state bucket cdkd-state-6652a-recreate\n';
      writeFileSync(log(), body);
      const ok = run(`revert_output_assert_no_replacement "${log()}"`, {
        STATE_BUCKET: 'cdkd-state-6652a-recreate',
      });
      expect(ok.stderr).toBe('');
      expect(ok.status).toBe(0);
      const other = run(`revert_output_assert_no_replacement "${log()}"`, {
        STATE_BUCKET: 'another-bucket',
      });
      expect(other.status).toBe(1);
    });

    it('FAILS an empty ignore=', () => {
      const r = check('ok\n', 'ignore=');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('unknown option');
    });
  });

  it('FAILS on an unknown option', () => {
    const r = check('ok\n', 'expect-refusals');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown option');
  });
});
