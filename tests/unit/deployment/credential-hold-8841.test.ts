import { describe, expect, it } from 'vite-plus/test';
import { credentialHoldFor } from '../../../src/deployment/rollback-executor/credential-hold.js';
import type { ResourceState } from '../../../src/types/state.js';

const KEY = {
  logicalId: 'Key',
  resourceType: 'AWS::IAM::AccessKey',
  newCredentialMacs: { SecretAccessKey: 'kms-hmac-sha256:arn:aws:kms:us-east-1:123456789012:key/k:AAAA' },
  newCredentialMacBinding: { stackName: 'S', region: 'us-east-1' },
} as never;

const STATE: Record<string, ResourceState> = {
  Param: {
    physicalId: '/app/k',
    resourceType: 'AWS::SSM::Parameter',
    provisionedBy: 'sdk',
    properties: {},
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

  it('a completed reader known only from state is held without a position (unprovable)', () => {
    expect(credentialHoldFor(KEY, ['Param'], [], STATE)).toEqual({
      macs: { SecretAccessKey: expect.stringMatching(/^kms-hmac-sha256:/) },
      binding: { stackName: 'S', region: 'us-east-1' },
      holders: [
        {
          logicalId: 'Param',
          resourceType: 'AWS::SSM::Parameter',
          physicalId: '/app/k',
          provisionedBy: 'sdk',
          attribute: 'SecretAccessKey',
        },
      ],
    });
  });

  it('a failed reader journaled reading another producer is still held, without a position', () => {
    const failed = [
      {
        logicalId: 'Param',
        resourceType: 'AWS::SSM::Parameter',
        physicalId: '/app/k',
        credentialReads: [{ producer: 'OtherKey', attribute: 'SecretAccessKey', path: ['Value'] }],
      },
    ] as never;
    const held = credentialHoldFor(KEY, ['Param'], failed, STATE);
    expect(held?.holders).toEqual([
      expect.objectContaining({ logicalId: 'Param', attribute: 'SecretAccessKey' }),
    ]);
    expect(held?.holders[0]).not.toHaveProperty('path');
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
      expect.objectContaining({ logicalId: 'Param', attribute: 'SecretAccessKey', path: ['Value'] }),
    ]);
  });

  it('copies the MACs, never sharing the journal object', () => {
    const held = credentialHoldFor(KEY, ['Param'], [], STATE)!;
    held.macs['SecretAccessKey'] = 'x';
    expect((KEY as { newCredentialMacs: Record<string, string> }).newCredentialMacs['SecretAccessKey']).not.toBe('x');
  });
});
