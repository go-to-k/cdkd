import { describe, expect, it } from 'vite-plus/test';
import {
  credentialHoldFor,
  deleteKeptKeyCommand,
  heldCopyReaderNames,
  heldCopyRemedy,
  mergeHolds,
} from '../../../src/deployment/rollback-executor/credential-hold.js';
import { credentialReadsOf } from '../../../src/deployment/credential-reads.js';
import {
  orphanReaders,
  readerReferences,
  revertReferences,
} from '../../../src/deployment/rollback-executor/plan.js';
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

  it('an op journaled reading only another key holds nothing, though its record names another resource', () => {
    const completed = [
      {
        logicalId: 'Param',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        physicalId: '/old',
        credentialReads: [{ producer: 'OtherKey', attribute: 'SecretAccessKey', path: ['Value'] }],
      },
    ] as never;
    expect(credentialHoldFor(KEY, ['Param'], [], STATE, { completed })).toBeUndefined();
  });

  it('an op with no journaled reads whose record names another resource holds both, without a position', () => {
    const completed = [
      { logicalId: 'Param', changeType: 'UPDATE', resourceType: 'AWS::SSM::Parameter', physicalId: '/old', provisionedBy: 'sdk' },
    ] as never;
    const held = credentialHoldFor(KEY, ['Param'], [], STATE, { completed });
    expect(held?.holders.map((h) => [h.physicalId, h.path])).toEqual([
      ['/old', undefined],
      ['/app/k', undefined],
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

describe('heldCopyRemedy (go-to-k/cdkd#8841)', () => {
  const key = { physicalId: 'AKIAKEPT0000000000', properties: { UserName: 'app-user' } };

  it('names the steps, the pasteable IAM delete and the two-key limit', () => {
    const text = heldCopyRemedy(key);
    expect(text).toContain('point each reader named at the current key, or remove it');
    expect(text).toContain(
      "aws iam delete-access-key --user-name app-user --access-key-id AKIAKEPT0000000000"
    );
    expect(text).toContain('drops the record');
    expect(text).toContain('IAM allows two access keys per user');
    expect(text).not.toMatch(/rewrite|proves/);
  });

  it.each([
    ['a masked user name', { ...key, properties: { UserName: '***' } }, "--user-name '<user-name>'"],
    ['no user name', { ...key, properties: {} }, "--user-name '<user-name>'"],
    ['a shell-active key id', { ...key, physicalId: 'AKIA$(x)' }, "--access-key-id '<access-key-id>'"],
  ])('%s becomes a hole', (_l, k, hole) => {
    expect(deleteKeptKeyCommand(k)).toContain(hole);
  });

  it('names each holder once, and an unnamed one as such', () => {
    expect(heldCopyReaderNames([{ logicalId: 'B' }, { logicalId: 'A' }, { logicalId: 'B' }])).toBe('A, B');
    expect(heldCopyReaderNames([{ logicalId: 'A' }, null])).toBe('A, a reader cdkd could not name');
    expect(heldCopyReaderNames([])).toBe('a reader cdkd could not name');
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

describe('a completed reader known by its journaled read only (go-to-k/cdkd#8841)', () => {
  const op = {
    logicalId: 'Later',
    changeType: 'UPDATE',
    resourceType: 'AWS::SSM::Parameter',
    physicalId: '/a',
    previousState: { physicalId: '/b', resourceType: 'AWS::SSM::Parameter', properties: {}, dependencies: [] },
    credentialReads: [{ producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'] }],
  } as never;
  const state = {
    Later: { physicalId: '/c', resourceType: 'AWS::SSM::Parameter', properties: {}, dependencies: [] },
  } as Record<string, ResourceState>;

  it('names the key among its references, though neither record does', () => {
    expect(revertReferences(op, state).has('Key')).toBe(false);
    expect(readerReferences(op, state).has('Key')).toBe(true);
  });

  it('an --orphan-ed one counts as a reader of the key', () => {
    expect(orphanReaders([{ operations: [op] }], state, new Set(['Later'])).get('Later')).toEqual(
      new Set(['Key'])
    );
  });
});
