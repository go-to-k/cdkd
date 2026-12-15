/**
 * Property twin of `specs/tla/secret-slot` (`SlotMatchesSurvivor`,
 * `FailedWritesNothing`, go-to-k/cdkd#8351): two records of
 * `AWS::SecretsManager::ResourcePolicy` or `AWS::SecretsManager::RotationSchedule`
 * on one secret (a construct renamed, so the new record's create runs first),
 * then the deploy's cleanup deletes the old record or its rollback deletes the
 * new one. Whatever the two values, the secret ends holding the surviving
 * record's policy or rotation; when the survivor's record is unusable, the
 * delete fails and writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import type { ResourceState } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8351);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 80);
const ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:s-AbCdEf';

/** The fake secret: its policy text and its rotation, as Secrets Manager holds them. */
const aws = vi.hoisted(() => ({
  policy: undefined as string | undefined,
  rotation: undefined as { lambda?: string; days?: number } | undefined,
}));
const send = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    switch (cmd.constructor.name) {
      case 'PutResourcePolicyCommand':
        aws.policy = String(cmd.input['ResourcePolicy']);
        break;
      case 'DeleteResourcePolicyCommand':
        aws.policy = undefined;
        break;
      case 'RotateSecretCommand': {
        const rules = cmd.input['RotationRules'] as { AutomaticallyAfterDays?: number } | undefined;
        aws.rotation = {
          lambda: (cmd.input['RotationLambdaARN'] as string | undefined) ?? aws.rotation?.lambda,
          days: rules?.AutomaticallyAfterDays ?? aws.rotation?.days,
        };
        break;
      }
      case 'CancelRotateSecretCommand':
        aws.rotation = undefined;
        break;
    }
    return { ARN };
  })
);
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-secrets-manager')>()),
  SecretsManagerClient: function SecretsManagerClient() {
    return { send, config: { region: async () => 'us-east-1' } };
  },
}));

const { EmulatorSecretResourcePolicyProvider } = await import(
  '../../../src/provisioning/providers/secretsmanager-resource-policy-provider.js'
);
const { EmulatorSecretRotationScheduleProvider } = await import(
  '../../../src/provisioning/providers/secretsmanager-rotation-schedule-provider.js'
);

beforeEach(() => {
  setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
  aws.policy = undefined;
  aws.rotation = undefined;
});
afterEach(() => setAwsEndpointOverrideSource(undefined));

/**
 * The stack's records as the delete sees them. On the forward rename (the
 * deploy's cleanup) the surviving New record was written by this deploy, as a
 * real deploy marks it (`writtenFreshThisRun`); on a rollback the surviving
 * Old record was not.
 */
const view = (
  logicalId: string,
  type: string,
  properties: Record<string, unknown>,
  fresh: boolean
): StackRecordsView => {
  const records: [string, ResourceState][] = [
    [logicalId, { resourceType: type, physicalId: ARN, properties, attributes: {}, dependencies: [] } as ResourceState],
  ];
  return {
    live: () => records,
    survivors: () => records,
    writtenFreshThisRun: (id: string) => fresh && id === logicalId,
  } as unknown as StackRecordsView;
};

const sid = fc.stringMatching(/^[A-Za-z0-9]{1,8}$/);
const scenario = fc.record({
  rollback: fc.boolean(),
  unusableSurvivor: fc.boolean(),
  old: sid,
  renamed: sid,
});

describe('secret-slot property twin (#8351)', () => {
  it('ResourcePolicy: the secret ends with the surviving record\'s policy, or the delete fails writing nothing', async () => {
    const provider = new EmulatorSecretResourcePolicyProvider();
    const type = 'AWS::SecretsManager::ResourcePolicy';
    await fc.assert(
      fc.asyncProperty(scenario, async ({ rollback, unusableSurvivor, old, renamed }) => {
        aws.policy = undefined;
        const bag = (s: string) => ({ SecretId: ARN, ResourcePolicy: { Version: '2012-10-17', Statement: [{ Sid: s }] } });
        const oldBag = bag(`Old${old}`);
        const newBag = bag(`New${renamed}`);
        await provider.create('Old', type, oldBag);
        await provider.create('New', type, newBag);
        const [deleted, deletedBag, survivorId, survivorBag] = rollback
          ? ['New', newBag, 'Old', oldBag]
          : ['Old', oldBag, 'New', newBag];
        const recorded = unusableSurvivor ? { SecretId: ARN } : survivorBag;
        const run = withStackRecords(view(survivorId, type, recorded, !rollback), () =>
          provider.delete(deleted, ARN, type, deletedBag)
        );
        // A survivor this deploy wrote (the forward rename) already holds the
        // slot and is left; only a restore reads its record.
        if (unusableSurvivor && rollback) {
          await expect(run).rejects.toThrow();
          expect(aws.policy).toBe(JSON.stringify(newBag.ResourcePolicy));
        } else {
          await run;
          expect(aws.policy).toBe(JSON.stringify(survivorBag.ResourcePolicy));
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it("RotationSchedule: the secret ends with the surviving record's rotation, or the delete fails writing nothing", async () => {
    const provider = new EmulatorSecretRotationScheduleProvider();
    const type = 'AWS::SecretsManager::RotationSchedule';
    await fc.assert(
      fc.asyncProperty(
        scenario,
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 1, max: 30 }),
        fc.constantFrom('function', 'hosted-only'),
        fc.constantFrom('function', 'hosted-only'),
        async (s, oldDays, newDays, oldKind, newKind) => {
          aws.rotation = undefined;
          const bag = (fn: string, days: number, kind: string): Record<string, unknown> =>
            kind === 'hosted-only'
              ? { SecretId: ARN, HostedRotationLambda: { RotationType: fn }, RotationRules: { AutomaticallyAfterDays: days } }
              : {
                  SecretId: ARN,
                  RotationLambdaARN: `arn:aws:lambda:us-east-1:000000000000:function:${fn}`,
                  RotationRules: { AutomaticallyAfterDays: days },
                };
          const oldBag = bag(`old${s.old}`, oldDays, oldKind);
          const newBag = bag(`new${s.renamed}`, newDays, newKind);
          // The secret's rotation as a record turns it on: none for a hosted-only one.
          const rotationOf = (b: Record<string, unknown>) =>
            b['RotationLambdaARN'] === undefined
              ? undefined
              : { lambda: b['RotationLambdaARN'], days: (b['RotationRules'] as { AutomaticallyAfterDays: number }).AutomaticallyAfterDays };
          await provider.create('Old', type, oldBag);
          // The rename: the new record's create; a hosted-only one turns nothing on.
          await provider.create('New', type, newBag);
          const afterCreate = aws.rotation;
          const [deleted, deletedBag, survivorId, survivorBag] = s.rollback
            ? ['New', newBag, 'Old', oldBag]
            : ['Old', oldBag, 'New', newBag];
          // Unusable: the record lacks its required SecretId.
          const { SecretId: _dropped, ...withoutSecretId } = survivorBag;
          const recorded = s.unusableSurvivor ? withoutSecretId : survivorBag;
          const run = withStackRecords(view(survivorId, type, recorded, !s.rollback), () =>
            provider.delete(deleted, ARN, type, deletedBag)
          );
          const deletedTurnedNothingOn = deletedBag['RotationLambdaARN'] === undefined;
          // A fresh survivor (the forward rename) whose create set the slot is
          // left as it is; a hosted-only one set nothing, so it is restored.
          const survivorHolds = !s.rollback && survivorBag['RotationLambdaARN'] !== undefined;
          if (s.unusableSurvivor && !deletedTurnedNothingOn && !survivorHolds) {
            await expect(run).rejects.toThrow();
            expect(aws.rotation).toEqual(afterCreate);
          } else {
            await run;
            // A hosted-only record's delete changes nothing; otherwise the
            // secret ends with the survivor's rotation (none for hosted-only).
            expect(aws.rotation).toEqual(deletedTurnedNothingOn ? afterCreate : rotationOf(survivorBag));
          }
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
