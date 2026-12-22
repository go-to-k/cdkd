import { describe, expect, it, vi } from 'vite-plus/test';
import { substituteMarkedNoEchoLeaves } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints.js';
import {
  discardedNoEchoProducers,
  unrestorableCredentialProducers,
} from '../../../src/deployment/rollback-executor/unrestorable-credential.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

// go-to-k/cdkd#8832: the rollback refusal for a reader whose revert cannot give
// back a credential the same rollback discards.

const key = (id: string): ResourceState => ({
  physicalId: id,
  resourceType: 'AWS::IAM::AccessKey',
  properties: { UserName: 'u' },
  attributes: { SecretAccessKey: '***', Id: id },
});

const reader = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'arn:fake:reader',
  resourceType: 'AWS::SecretsManager::Secret',
  properties,
  dependencies: ['Key'],
  ...extra,
});

const keyReplacement: CompletedOperation = {
  logicalId: 'Key',
  changeType: 'UPDATE',
  resourceType: 'AWS::IAM::AccessKey',
  physicalId: 'AKIANEW',
  previousState: key('AKIAOLD'),
  wasReplaced: true,
} as CompletedOperation;

const readerUpdate = (baseline: ResourceState): CompletedOperation =>
  ({
    logicalId: 'Reader',
    changeType: 'UPDATE',
    resourceType: 'AWS::SecretsManager::Secret',
    physicalId: 'arn:fake:reader',
    previousState: baseline,
  }) as CompletedOperation;

describe('unrestorableCredentialProducers (go-to-k/cdkd#8832)', () => {
  const state = (): Record<string, ResourceState> => ({
    Key: key('AKIANEW'),
    Reader: reader({ SecretString: '***' }),
  });

  it('counts only a create-only credential producer, never a custom resource declaring NoEcho', () => {
    const custom: CompletedOperation = {
      logicalId: 'Custom',
      changeType: 'CREATE',
      resourceType: 'Custom::Thing',
      physicalId: 'c',
    } as CompletedOperation;
    const resources = {
      ...state(),
      Custom: {
        physicalId: 'c',
        resourceType: 'Custom::Thing',
        properties: {},
        noEchoAttributeNames: ['Password'],
      } as ResourceState,
    };
    expect([...discardedNoEchoProducers([keyReplacement, custom], resources)]).toEqual(['Key']);
  });

  it('refuses a reader whose baseline holds the mask at a noEchoLeaves coordinate', () => {
    const producers = discardedNoEchoProducers([keyReplacement], state());
    const op = readerUpdate(reader({ SecretString: '***' }, { noEchoLeaves: [['SecretString']] }));
    expect(unrestorableCredentialProducers(op, state(), producers)).toEqual(['Key']);
  });

  it('refuses a reader whose mask has no coordinate (an attribute name a parameter chose)', () => {
    const producers = discardedNoEchoProducers([keyReplacement], state());
    const op = readerUpdate(reader({ SecretString: '***' }));
    expect(unrestorableCredentialProducers(op, state(), producers)).toEqual(['Key']);
  });

  it('lets a reader holding no mask revert', () => {
    const producers = discardedNoEchoProducers([keyReplacement], state());
    const op = readerUpdate(reader({ SecretString: 'plain' }));
    expect(unrestorableCredentialProducers(op, state(), producers)).toEqual([]);
  });
});

describe('the inert Secrets Manager arm of a rollback revert (go-to-k/cdkd#8832)', () => {
  const SECRET_TYPE = 'AWS::SecretsManager::Secret';
  const secret = (source: unknown, description: string): ResourceState => ({
    physicalId: 'arn:fake:secret',
    resourceType: SECRET_TYPE,
    provisionedBy: 'sdk',
    properties: { SecretString: '***', Description: description },
    dependencies: ['Key'],
    noEchoLeaves: [['SecretString']],
    maskedPropertyFingerprints: { SecretString: maskedPropertyFingerprint(source) },
  });
  async function substitute(
    source: unknown,
    liveSource: unknown = source,
    liveRecord: (record: ResourceState) => ResourceState = (record) => record,
    liveRecordsInMemory?: true
  ): Promise<unknown> {
    const readCurrentState = vi.fn().mockResolvedValue({ Description: 'd2' });
    return substituteMarkedNoEchoLeaves({
      desired: { SecretString: '***', Description: 'd1' },
      baseline: secret(source, 'd1'),
      live: liveRecord(secret(liveSource, 'd2')),
      logicalId: 'Secret',
      ctx: {
        region: 'us-east-1',
        providerRegistry: { getProviderFor: () => ({ provider: { readCurrentState } }) },
        liveRecordsInMemory,
      } as never,
      secrets: new Map(),
      routedVia: ['sdk'],
      stackName: 'S',
      stateResources: { Key: key('AKIAOLD') },
    });
  }

  it('leaves SecretString unsent when it is a bare GetAtt of the access key secret', async () => {
    const out = (await substitute({ 'Fn::GetAtt': ['Key', 'SecretAccessKey'] })) as {
      inert: unknown;
    };
    expect(out.inert).toEqual([['SecretString']]);
  });

  const unfingerprinted = (record: ResourceState): ResourceState => {
    const { maskedPropertyFingerprints: _f, ...rest } = record;
    return rest;
  };

  it("accepts an unfingerprinted live record only as the automatic rollback's in-memory one", async () => {
    const source = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
    const out = (await substitute(source, undefined, unfingerprinted, true)) as { inert: unknown };
    expect(out.inert).toEqual([['SecretString']]);
    await expect(substitute(source, undefined, unfingerprinted)).rejects.toThrow(
      /cannot read the value AWS holds/
    );
  });

  it('refuses when the live record has no fingerprint and no dependency on the key', async () => {
    await expect(
      substitute({ 'Fn::GetAtt': ['Key', 'SecretAccessKey'] }, undefined, (record) => {
        const { maskedPropertyFingerprints: _f, ...rest } = record;
        return { ...rest, dependencies: [] };
      })
    ).rejects.toThrow(/cannot read the value AWS holds/);
  });

  it("refuses when the saved forward record's SecretString source differs (another key)", async () => {
    await expect(
      substitute(
        { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
        { 'Fn::GetAtt': ['OtherKey', 'SecretAccessKey'] }
      )
    ).rejects.toThrow(/cannot read the value AWS holds/);
  });

  it('refuses when SecretString comes from a NoEcho parameter (its value may have changed)', async () => {
    await expect(substitute({ Ref: 'SecretParam' })).rejects.toThrow(/cannot read the value AWS holds/);
  });
});
