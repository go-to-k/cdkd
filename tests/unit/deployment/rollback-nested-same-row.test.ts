import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan/classify.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import { aws, resetDoubles } from './_held-reference-doubles.js';
import { World } from './_held-reference-world.js';

type Bag = Record<string, unknown>;

let feed = 'one';
const topic = (DisplayName: unknown): Bag => ({
  Type: 'AWS::SNS::Topic',
  Properties: { DisplayName },
});
const boom = { ...topic('b'), DependsOn: 'C' };

beforeEach(() => {
  resetDoubles();
  feed = 'one';
  aws.ssm = async () => ({ Parameter: { Value: feed, Type: 'String', Version: 1 } });
});

/** Deploys, moves what the child reads, then fails the parent after the child updated. */
async function failAfterChild(w: World, first: Bag, second: Bag): Promise<unknown> {
  expect(await w.deploy(first)).toBeUndefined();
  feed = 'two';
  w.failing.add('Boom');
  return w.deploy(second, {
    eventRecorder: { runId: 'run-1', record: () => undefined, flush: async () => undefined },
  } as never);
}

const sent = (w: World): unknown[] => w.sent.map(({ props }) => props['DisplayName']);

describe('a rollback reverts a nested stack whose own row reads the same before and after', () => {
  it('that ran because an SSM parameter its row names by key moved', async () => {
    const w = new World();
    const child = {
      Parameters: { P: { Type: 'AWS::SSM::Parameter::Value<String>' } },
      Resources: { T: topic({ Ref: 'P' }) },
    };
    const C = w.nested(child, { P: '/feed' });
    const error = await failAfterChild(w, { Resources: { C } }, { Resources: { C, Boom: boom } });
    expect(String(error)).toContain('Boom');
    expect(sent(w)).toEqual(['two', 'one']);
    expect(w.live.get('T')).toEqual({ DisplayName: 'one' });
  });

  it('that ran because a value only its template reads moved', async () => {
    const w = new World();
    const C = w.nested({ Resources: { T: topic('{{resolve:ssm:/feed}}') } });
    await failAfterChild(w, { Resources: { C } }, { Resources: { C, Boom: boom } });
    expect(sent(w)).toEqual(['two', 'one']);
    expect(w.states.get('R~C')!.resources['T']!.properties).toEqual({ DisplayName: 'one' });
  });

  it('that ran because a NoEcho value, masked in both records, moved', async () => {
    const w = new World();
    const child = {
      Parameters: { P: { Type: 'String', NoEcho: true } },
      Resources: { T: topic('{{resolve:ssm:/feed}}') },
    };
    const template = (value: string, more: Bag = {}): Bag => ({
      Parameters: { Q: { Type: 'String', NoEcho: true, Default: value } },
      Resources: { C: w.nested(child, { P: { Ref: 'Q' } }), ...more },
    });
    await failAfterChild(w, template('first-made-up'), template('second-made-up', { Boom: boom }));
    expect(sent(w)).toEqual(['two', 'one']);
  });

  it('and leaves one the deploy never ran alone', async () => {
    const w = new World();
    const C = w.nested({ Resources: { T: topic('fixed') } });
    const D = w.nested({ Resources: { U: topic('{{resolve:ssm:/feed}}') } });
    const error = await failAfterChild(
      w,
      { Resources: { C, D } },
      { Resources: { C: { ...C, DeletionPolicy: 'Retain' }, D, Boom: { ...boom, DependsOn: ['C', 'D'] } } }
    );
    expect(String(error)).toContain('Boom');
    expect(sent(w)).toEqual(['two', 'one']);
    expect(w.states.get('R')!.resources['C']!.deletionPolicy).toBeUndefined();
  });
});

describe('an update whose record already reads as before it', () => {
  const NESTED = 'AWS::CloudFormation::Stack';
  const before = { TemplateURL: 'u', Parameters: { P: 'one' } };
  const classify = (resourceType: string, was: unknown, sentProps: unknown): string => {
    const record = { physicalId: 'c', resourceType, properties: was };
    const op = {
      logicalId: 'C',
      changeType: 'UPDATE',
      resourceType,
      physicalId: 'c',
      wasReplaced: false,
      previousState: record,
      properties: sentProps,
    } as unknown as CompletedOperation;
    return classifyRollbackOp(op, { C: record } as never, new Set());
  };
  it.each<[string, string, unknown, unknown, string]>([
    ['a nested stack sent the same row', NESTED, before, before, 'revert'],
    ['another type sent the same properties', 'AWS::SNS::Topic', before, before, 'skip-already-done'],
    [
      'a nested stack whose own changed row is reverted',
      NESTED,
      before,
      { ...before, Parameters: { P: 'two' } },
      'skip-already-done',
    ],
    ['a nested stack journaled without properties', NESTED, undefined, undefined, 'skip-already-done'],
  ])('%s', (_label, type, was, sentProps, expected) => {
    expect(classify(type, was, sentProps)).toBe(expected);
  });
});
