import { describe, expect, it } from 'vite-plus/test';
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
