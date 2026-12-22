import { describe, expect, it } from 'vite-plus/test';
import {
  credentialHoldFor,
  heldCopyRemedy,
  mergeHolds,
} from '../../../src/deployment/rollback-executor/credential-hold.js';
import { credentialReadsOf } from '../../../src/deployment/credential-reads.js';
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

describe('a completed reader of the rotated copy (go-to-k/cdkd#8841)', () => {
  // The forward template the failed deploy journaled for the completed op, read by the shared walker.
  const templateWith = (value: unknown) => ({
    Resources: {
      Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
      Param: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: value } },
    },
  });
  const completedWith = (value: unknown) => [
    {
      logicalId: 'Param',
      changeType: 'UPDATE',
      resourceType: 'AWS::SSM::Parameter',
      physicalId: '/app/k',
      credentialReads: credentialReadsOf(templateWith(value) as never, 'Param'),
    },
  ] as never;

  it('a bare GetAtt in its journaled template gives it the exact position', () => {
    const value = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
    const held = credentialHoldFor(KEY, ['Param'], [], STATE, { completed: completedWith(value) });
    expect(held?.holders).toEqual([
      expect.objectContaining({ logicalId: 'Param', path: ['Value'], properties: ['Value'] }),
    ]);
  });

  it.each([
    ['another physical id', { physicalId: '/app/other' }],
    ['another type', { resourceType: 'AWS::SecretsManager::Secret' }],
    ['another route', { provisionedBy: 'cc-api' }],
  ])('a record with %s than the op holds both, by identity and without a position', (_l, over) => {
    const value = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
    const state = { Param: { ...STATE['Param']!, ...over } as ResourceState };
    const held = credentialHoldFor(KEY, ['Param'], [], state, { completed: completedWith(value) });
    expect(held?.holders.map((h) => [h.physicalId, h.resourceType, h.provisionedBy, h.path])).toEqual([
      ['/app/k', 'AWS::SSM::Parameter', undefined, undefined],
      [state['Param']!.physicalId, state['Param']!.resourceType, state['Param']!.provisionedBy, undefined],
    ]);
  });

  it('a composite read stays pathless, though state masks the whole leaf', () => {
    const value = { 'Fn::Join': ['', ['{"k":"', { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] }, '"}']] };
    const held = credentialHoldFor(KEY, ['Param'], [], STATE, { completed: completedWith(value) });
    expect(held?.holders).toHaveLength(1);
    expect(held!.holders[0]).not.toHaveProperty('path');
    expect(held!.holders[0]!.properties).toEqual(['Value']);
  });

  it('with no journaled reads it stays pathless, never positioned from its masked state leaf', () => {
    const completed = [{ logicalId: 'Param', changeType: 'UPDATE', resourceType: 'AWS::SSM::Parameter' }] as never;
    const held = credentialHoldFor(KEY, ['Param'], [], STATE, { completed });
    expect(held!.holders[0]).not.toHaveProperty('path');
  });
});

describe('heldCopyRemedy per holder kind (go-to-k/cdkd#8841)', () => {
  const positioned = {
    logicalId: 'Fn',
    resourceType: 'AWS::Lambda::Function',
    provisionedBy: 'sdk',
    attribute: 'SecretAccessKey',
    path: ['Environment', 'Variables', 'K'],
  };
  const pathless = { logicalId: 'Joined', attribute: 'SecretAccessKey', properties: ['SecretString'] };

  it('a positioned holder on an audited SDK write is told a rewrite deletes the key', () => {
    const text = heldCopyRemedy([positioned]);
    expect(text).toContain('a deploy that rewrites each reader');
    expect(text).not.toContain('no update or read cdkd can check');
    expect(text).toContain('delete the kept key in IAM');
  });

  it.each([
    ['a pathless holder', pathless, 'Joined'],
    ['a Cloud Control holder', { ...positioned, logicalId: 'Cc', provisionedBy: 'cc-api' }, 'Cc'],
    ['a holder of a type with no audited write', { ...positioned, logicalId: 'Cb', resourceType: 'AWS::CodeBuild::Project' }, 'Cb'],
    ['a holder outside the audited member', { ...positioned, logicalId: 'Ds', path: ['Description'] }, 'Ds'],
  ])('%s is told to remove the reader or delete the key in IAM, never that a rewrite helps', (_l, holder, name) => {
    const text = heldCopyRemedy([holder]);
    expect(text).toContain(`no update or read cdkd can check proves ${name} off the key`);
    expect(text).toContain('remove that reader');
    expect(text).toContain('the deploy after deletes the kept key');
    expect(text).toContain('delete the kept key in IAM');
    expect(text).not.toContain('rewrites each reader');
  });

  it('a Cloud Control Secret or SSM holder at its verbatim member is told a change proves it off', () => {
    for (const holder of [
      { logicalId: 'Sec', resourceType: 'AWS::SecretsManager::Secret', provisionedBy: 'cc-api', attribute: 'SecretAccessKey', path: ['SecretString'] },
      { logicalId: 'Par', resourceType: 'AWS::SSM::Parameter', provisionedBy: 'cc-api', attribute: 'SecretAccessKey', path: ['Value'] },
    ]) {
      const text = heldCopyRemedy([holder]);
      expect(text).toContain('rewrites each reader');
      expect(text).not.toContain('no update or read cdkd can check');
      expect(heldCopyRemedy([{ ...holder, tainted: true }])).toContain(
        `no update or read cdkd can check proves ${holder.logicalId} off the key`
      );
    }
  });

  it('a tainted holder is told which rewrite counts', () => {
    expect(heldCopyRemedy([positioned])).not.toContain('Only a rewrite');
    const text = heldCopyRemedy([{ ...positioned, tainted: true }]);
    expect(text).toContain('rewrites each reader');
    expect(text).toContain('Only a rewrite whose written value reads no `{{resolve:...}}` reference');
  });

  it('a mix names the unprovable holders apart', () => {
    const text = heldCopyRemedy([positioned, pathless]);
    expect(text).toContain('rewrites each reader');
    expect(text).toContain('no update or read cdkd can check proves Joined off the key');
    expect(text).not.toContain('proves Fn');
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
