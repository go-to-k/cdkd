import { describe, expect, it } from 'vite-plus/test';
import { credentialHoldFor, mergeHolds } from '../../../src/deployment/rollback-executor/credential-hold.js';
import type { ResourceState } from '../../../src/types/state.js';

const KEY = {
  logicalId: 'Key',
  resourceType: 'AWS::IAM::AccessKey',
  newCredentialMacs: { SecretAccessKey: 'kms-hmac-sha256:arn:aws:kms:us-east-1:123456789012:key/k:AAAA' },
  newCredentialMacBinding: { stackName: 'S', region: 'us-east-1', logicalId: 'Key' },
} as never;

const STATE: Record<string, ResourceState> = {
  Param: {
    physicalId: '/app/k',
    resourceType: 'AWS::SSM::Parameter',
    provisionedBy: 'sdk',
    properties: { Name: '/app/k', Type: 'String', Value: '***' },
  } as ResourceState,
};

describe('credentialHoldFor (go-to-k/cdkd#8841)', () => {
  it('holds nothing for a copy with no create-only credential', () => {
    const queue = { logicalId: 'Q', resourceType: 'AWS::SQS::Queue' } as never;
    expect(credentialHoldFor(queue, ['Param'], [], STATE)).toBeUndefined();
  });

  it('holds nothing with no holder', () => {
    expect(credentialHoldFor(KEY, [], [], STATE)).toBeUndefined();
  });

  it('a completed reader known only from state is held without a position, under its masked properties', () => {
    expect(credentialHoldFor(KEY, ['Param'], [], STATE)).toEqual({
      macs: { SecretAccessKey: expect.stringMatching(/^kms-hmac-sha256:/) },
      binding: { stackName: 'S', region: 'us-east-1', logicalId: 'Key' },
      holders: [
        {
          logicalId: 'Param',
          resourceType: 'AWS::SSM::Parameter',
          physicalId: '/app/k',
          provisionedBy: 'sdk',
          attribute: 'SecretAccessKey',
          properties: ['Value'],
        },
      ],
    });
  });

  it('a reader whose record holds no masked value holds nothing (a recorded credential is always masked)', () => {
    const plain = { Param: { ...STATE['Param']!, properties: { Value: 'plain' } } };
    expect(credentialHoldFor(KEY, ['Param'], [], plain)).toBeUndefined();
  });

  it('a reader that is no resource of this stack (a nested Output) is held with no type or properties', () => {
    expect(credentialHoldFor(KEY, ['Outputs.Leak'], [], STATE)?.holders).toEqual([
      { logicalId: 'Outputs.Leak', attribute: 'SecretAccessKey' },
    ]);
  });

  it('an older-journal failed reader is held under the masked properties of its record, previous record and attempt', () => {
    const failed = [
      {
        logicalId: 'Param',
        resourceType: 'AWS::SSM::Parameter',
        physicalId: '/app/k',
        previousState: { properties: { Description: '***' } },
        attemptedProperties: { Value: '***', Tier: 'Standard' },
      },
    ] as never;
    expect(credentialHoldFor(KEY, ['Param'], failed, STATE)?.holders).toEqual([
      expect.objectContaining({ logicalId: 'Param', properties: ['Description', 'Value'] }),
    ]);
  });

  it('a failed reader journaled reading only another producer holds nothing', () => {
    const failed = [
      {
        logicalId: 'Param',
        resourceType: 'AWS::SSM::Parameter',
        physicalId: '/app/k',
        credentialReads: [{ producer: 'OtherKey', attribute: 'SecretAccessKey', path: ['Value'] }],
      },
    ] as never;
    expect(credentialHoldFor(KEY, ['Param'], failed, STATE)).toBeUndefined();
  });

  it("a failed reader's journaled position for this copy is carried", () => {
    const failed = [
      {
        logicalId: 'Param',
        resourceType: 'AWS::SSM::Parameter',
        physicalId: '/app/k',
        credentialReads: [{ producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'] }],
      },
    ] as never;
    expect(credentialHoldFor(KEY, ['Param'], failed, STATE)?.holders).toEqual([
      expect.objectContaining({
        logicalId: 'Param',
        attribute: 'SecretAccessKey',
        path: ['Value'],
        properties: ['Value'],
      }),
    ]);
  });

  it('copies the MACs, never sharing the journal object', () => {
    const held = credentialHoldFor(KEY, ['Param'], [], STATE)!;
    held.macs['SecretAccessKey'] = 'x';
    expect((KEY as { newCredentialMacs: Record<string, string> }).newCredentialMacs['SecretAccessKey']).not.toBe('x');
  });
});

describe('mergeHolds (go-to-k/cdkd#8841)', () => {
  it('keeps every earlier holder beside the later ones, once each', () => {
    const a = credentialHoldFor(KEY, ['Param'], [], STATE)!;
    const b = credentialHoldFor(KEY, ['Later'], [], {
      Later: { ...STATE['Param']!, physicalId: '/app/later' },
    })!;
    expect(mergeHolds(a, b).holders.map((h) => h.logicalId)).toEqual(['Later', 'Param']);
    expect(mergeHolds(a, a).holders).toHaveLength(1);
    expect(mergeHolds(undefined, b)).toBe(b);
  });

  describe('fail-closed holder records', () => {
    const plain: Record<string, ResourceState> = {
      Param: { ...STATE['Param']!, properties: { Name: '/app/k', Type: 'String', Value: 'clear' } },
    };
    const failed = [
      {
        logicalId: 'Param',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        physicalId: '/app/k',
        attemptedProperties: { Value: 'clear' },
      },
    ] as never;

    it('an unconfirmed reader with nothing masked (a clear-text journal) is still held, without properties', () => {
      expect(credentialHoldFor(KEY, ['Param'], failed, plain)).toBeUndefined();
      const held = credentialHoldFor(KEY, ['Param'], failed, plain, { unconfirmed: new Set(['Param']) });
      expect(held?.holders).toEqual([
        { logicalId: 'Param', resourceType: 'AWS::SSM::Parameter', physicalId: '/app/k', provisionedBy: 'sdk', attribute: 'SecretAccessKey' },
      ]);
    });

    it('a reader whose failed update may still land is marked, and the mark survives a merge', () => {
      const held = credentialHoldFor(KEY, ['Param'], failed, STATE, { mayStillApply: (op) => op !== undefined })!;
      expect(held.holders.every((h) => h.mayStillApply === true)).toBe(true);
      const unmarked = credentialHoldFor(KEY, ['Param'], failed, STATE)!;
      expect(unmarked.holders.some((h) => h.mayStillApply === true)).toBe(false);
      expect(mergeHolds(held, unmarked).holders.every((h) => h.mayStillApply === true)).toBe(true);
    });
  });
});
