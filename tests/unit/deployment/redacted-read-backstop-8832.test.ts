/**
 * go-to-k/cdkd#8832: the provision-time backstop, `refuseRedactedAttributeReads`.
 * It lets through exactly the reader UPDATE the plan allowed, and only while
 * every property the plan named stays unsent; a cross-stack read names the
 * credential's cause and remedy before the general list.
 */
import { describe, it, expect } from 'vite-plus/test';
import { refuseRedactedAttributeReads } from '../../../src/deployment/deploy-engine/masking.js';
import type { RedactedAttributeRead } from '../../../src/deployment/intrinsic-resolver/context/refusals.js';
import type { ResourceState } from '../../../src/types/state.js';

const KEY = {
  physicalId: 'AKIAEXAMPLE',
  resourceType: 'AWS::IAM::AccessKey',
  properties: {},
  attributes: { SecretAccessKey: '***' },
} as ResourceState;
const CR = {
  physicalId: 'cr',
  resourceType: 'Custom::Thing',
  properties: {},
  attributes: { Data: '***' },
} as ResourceState;

const credentialRead = {
  kind: 'attribute',
  logicalId: 'Key',
  key: 'SecretAccessKey',
  display: 'Key.SecretAccessKey',
} as RedactedAttributeRead;
const otherRead = {
  kind: 'attribute',
  logicalId: 'Cr',
  key: 'Data',
  display: 'Cr.Data',
} as RedactedAttributeRead;

function attempt(
  reads: RedactedAttributeRead[],
  unsent?: { keys: ReadonlySet<string>; leavesUnsent: (key: string) => boolean }
): Error | undefined {
  try {
    refuseRedactedAttributeReads(
      'Secret',
      'AWS::SecretsManager::Secret',
      { resources: { Key: KEY, Cr: CR }, redactedAttributeReads: reads } as never,
      unsent
    );
    return undefined;
  } catch (e) {
    return e as Error;
  }
}

const KEYS = new Set(['SecretString']);

describe('refuseRedactedAttributeReads backstop (go-to-k/cdkd#8832)', () => {
  it('lets the plan-allowed update through while its property stays unsent', () => {
    expect(attempt([credentialRead], { keys: KEYS, leavesUnsent: () => true })).toBeUndefined();
  });

  it('refuses it once this update would send the property', () => {
    const error = attempt([credentialRead], { keys: KEYS, leavesUnsent: () => false });
    expect(error?.message).toContain('Serial');
  });

  it('refuses without a plan approval, and with an empty one', () => {
    expect(attempt([credentialRead])).toBeDefined();
    expect(attempt([credentialRead], { keys: new Set(), leavesUnsent: () => true })).toBeDefined();
  });

  it('refuses when any other masked value was read too', () => {
    expect(
      attempt([credentialRead, otherRead], { keys: KEYS, leavesUnsent: () => true })
    ).toBeDefined();
  });

  it('leads a cross-stack refusal with the credential cause and its one-run remedy', () => {
    const error = attempt([
      { kind: 'cross-stack', display: "Fn::ImportValue 'key-secret'" } as RedactedAttributeRead,
    ]);
    const message = error?.message ?? '';
    expect(message).toContain("AWS::IAM::AccessKey's SecretAccessKey");
    expect(message).toContain('Serial');
    expect(message).toContain('cdkd deploy --all');
    expect(message.indexOf('Serial')).toBeLessThan(message.indexOf('There are four ways'));
  });

  it('keeps the general message alone for a same-stack non-credential read', () => {
    const message = attempt([otherRead])?.message ?? '';
    expect(message).not.toContain("AWS::IAM::AccessKey's SecretAccessKey");
  });
});
