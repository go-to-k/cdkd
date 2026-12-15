import { describe, expect, it } from 'vite-plus/test';
import { convertDeleteBag } from '../../../src/deployment/scalar-coerce.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { UNMEASURED_PROTECTION_PATHS } from '../../../src/provisioning/unreviewed-safety.generated.js';
import {
  assertNoUnmeasuredProtection,
  unmeasuredProtectionPath,
} from '../../../src/provisioning/unmeasured-protection.js';

const cases = [...UNMEASURED_PROTECTION_PATHS].flatMap(([type, paths]) =>
  paths.map((path) => ({ type, path }))
);

function nested(path: string, value: unknown): Record<string, unknown> {
  const [head, ...tail] = path.split('.');
  const child = tail.length ? nested(tail.join('.'), value) : value;
  return { [head!]: child };
}

describe('unmeasured delete protections (#8310)', () => {
  it.each(cases)('$type.$path blocks from either stored bag', async ({ type, path }) => {
    const active = nested(path, true);
    await expect(convertDeleteBag(type, active, [])).rejects.toMatchObject({
      code: 'UNMEASURED_PROTECTION',
    });
    await expect(convertDeleteBag(type, {}, [], { observedProperties: active })).rejects.toMatchObject({
      code: 'UNMEASURED_PROTECTION',
    });
    expect(unmeasuredProtectionPath(type, {}, undefined)).toBeUndefined();
    // A parent lock block can be a candidate in its own right. With the
    // block present, removing just one member does not turn off that lock.
    if (!UNMEASURED_PROTECTION_PATHS.get(type)!.some((p) => path.startsWith(p + '.'))) {
      for (const off of [false, 'False', 'DISABLED', null]) {
        expect(unmeasuredProtectionPath(type, nested(path, off))).toBeUndefined();
      }
    }
  });

  it('allows a global table delete with disassociation protection in either bag (#8334)', async () => {
    const type = 'AWS::DynamoDB::GlobalTable';
    const properties = {
      Replicas: [
        { Region: 'us-east-1', DisassociationProtectionEnabled: true },
        { Region: 'eu-west-1', DisassociationProtectionEnabled: true },
      ],
    };
    expect(unmeasuredProtectionPath(type, properties)).toBeUndefined();
    await expect(convertDeleteBag(type, {}, [], { observedProperties: properties })).resolves.toBeDefined();
  });

  it('leaves traffic management and recovery-point retention to the service', () => {
    expect(unmeasuredProtectionPath('AWS::GlobalAccelerator::Accelerator', { Enabled: true })).toBeUndefined();
    for (const lock of [{ MinRetentionDays: 1 }, { MinRetentionDays: 1, ChangeableForDays: 3 }]) {
      expect(unmeasuredProtectionPath('AWS::Backup::BackupVault', { LockConfiguration: lock })).toBeUndefined();
    }
  });

  it('recognizes active enum and object settings', () => {
    const type = 'AWS::Bedrock::DataSource';
    const path = 'DataSourceConfiguration.ManagedKnowledgeBaseConnectorConfiguration.DeletionProtectionConfiguration';
    const off = { DeletionProtectionStatus: 'DISABLED' };
    expect(unmeasuredProtectionPath(type, nested(path, off))).toBeUndefined();
    expect(unmeasuredProtectionPath(type, nested(path, { ...off, DeletionProtectionThreshold: 10 })))
      .toBe(path + '.DeletionProtectionThreshold');
    expect(unmeasuredProtectionPath(type, nested(path, { DeletionProtectionStatus: 'ENABLED' }))).toBe(path);
  });

  it.each(['***', '{{resolve:ssm:/secret}}', 'strange-value'])(
    'refuses an unknown setting without disclosing it (%s)', (value) => {
      const type = 'AWS::CloudTrail::EventDataStore';
      const bag = { FederationEnabled: false, TerminationProtectionEnabled: value };
      const error = (() => {
        try {
          assertNoUnmeasuredProtection(type, bag);
        } catch (e) {
          return e;
        }
        throw new Error('expected protection refusal');
      })();
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(String(error)).toContain('TerminationProtectionEnabled');
      expect(String(error)).not.toContain(value);
    }
  );
});
