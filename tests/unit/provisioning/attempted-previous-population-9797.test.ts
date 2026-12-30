/**
 * go-to-k/cdkd#9797, #9804, #9806: on the revert of a failed update the previous side is what that
 * update ATTEMPTED (`UpdateContext.previousIsAttempted`), so a provider that records or acts on a
 * previous value as if AWS held it is wrong.
 *
 * Every provider file that can record something other than the desired properties beside a previous
 * side states here how it avoids that. A new file fails until it does.
 */
import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';

/**
 * attempted: asks `previousIsAttempted` itself.
 * live: the kept value comes from, or is checked against, a read of the resource.
 * desired: what it records comes from the desired side.
 * malformed: keeps a previous value only where the desired one is unusable.
 * planRefused: the plan refuses the change that would keep a previous value.
 * caller: its caller hands it a previous side already checked, or it only delegates (what
 * `s3-bucket/apply-diffs.ts` retains by itself is `malformed`).
 * emulator: registered only for the emulator.
 */
type Verdict = 'attempted' | 'live' | 'desired' | 'malformed' | 'planRefused' | 'caller' | 'emulator';

const VERDICTS: Record<string, Verdict> = {
  'apigatewayv2/integration.ts': 'live',
  'appsync/create-update.ts': 'malformed',
  'appsync/env-resolver-config.ts': 'malformed',
  'cloudtrail/shared.ts': 'malformed',
  'cloudtrail/update.ts': 'malformed',
  'cognito/shared.ts': 'planRefused',
  'cognito/update.ts': 'attempted',
  'docdb-provider.ts': 'desired',
  'docdb/cluster-update.ts': 'attempted',
  'dynamodb-globaltable/update-indexes.ts': 'live',
  'dynamodb-globaltable/update-plan.ts': 'malformed',
  'dynamodb-globaltable/update-table.ts': 'malformed',
  'dynamodb-globaltable/update.ts': 'malformed',
  'dynamodb-table/update-billing.ts': 'desired',
  'dynamodb-table/update.ts': 'malformed',
  'ec2-transit-gateway-metering-policy-provider.ts': 'desired',
  'ec2-vpc-endpoint-provider.ts': 'malformed',
  'ec2/route.ts': 'desired',
  'ec2/sg-ingress-update.ts': 'desired',
  'ec2/subnet.ts': 'planRefused',
  'firehose/update.ts': 'live',
  'kinesis-provider.ts': 'desired',
  'kinesis/update.ts': 'desired',
  'lambda-alias-provider.ts': 'emulator',
  'lambda-eventsource/update.ts': 'attempted',
  'lambda-url-provider.ts': 'malformed',
  'nested-stack/create-update.ts': 'desired',
  'rds/cluster-update.ts': 'attempted',
  'rds/instance-update.ts': 'live',
  's3-bucket-provider.ts': 'caller',
  's3-bucket/apply-diffs.ts': 'caller',
  's3-bucket/sub-config.ts': 'malformed',
  's3-bucket/update-delete.ts': 'attempted',
  's3-vectors-provider.ts': 'malformed',
  'secretsmanager-secret-provider.ts': 'caller',
  'secretsmanager-secret/secret-value.ts': 'malformed',
  'secretsmanager-secret/update.ts': 'malformed',
  'servicediscovery/service.ts': 'live',
};

const RECORDS = /\b(?:effectiveProperties|effectiveOverrides|retainPrevious\w*)\b/;
const ROOT = 'src/provisioning/providers/';
const population = globSync(`${ROOT}**/*.ts`)
  .map((path) => ({ path: path.slice(ROOT.length), text: readFileSync(path, 'utf8') }))
  .filter(({ text }) => RECORDS.test(text) && /\b_?previousProperties\b/.test(text));

describe('a previous side a failed update only attempted', () => {
  it('has a verdict in every provider file that can record a previous value', () => {
    expect(population.map(({ path }) => path).sort()).toEqual(Object.keys(VERDICTS).sort());
  });

  it('is asked about where the verdict says so', () => {
    const reaches = (path: string, text: string): boolean =>
      /\bpreviousIsAttempted\b/.test(text) ||
      (path === 'rds/cluster-update.ts' &&
        /\bwithHeldStorage\(/.test(text) &&
        /\bpreviousIsAttempted\b/.test(readFileSync(`${ROOT}rds/cluster-members.ts`, 'utf8')));
    const missing = population.filter(
      ({ path, text }) => VERDICTS[path] === 'attempted' && !reaches(path, text)
    );
    expect(missing.map(({ path }) => path)).toEqual([]);
  });
});
