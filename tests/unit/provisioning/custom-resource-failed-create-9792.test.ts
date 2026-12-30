import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const lambdaSend = vi.fn();
const snsSend = vi.fn();
const s3Send = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: lambdaSend },
    sns: { send: snsSend },
    s3: { send: s3Send },
    sts: { send: () => Promise.resolve({ Account: '123456789012' }) },
  }),
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: () => Promise.resolve('https://url') }));

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
} from '../../../src/provisioning/created-resource-sink.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import { redactOperationsForJournal } from '../../../src/deployment/deploy-engine/rollback.js';
import { noEchoDeleteValuesFromResolved } from '../../../src/deployment/noecho-delete-reresolution.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { applySuccessRule } from '../../../src/deployment/rollback-executor/journaled-orphans/success-rule.js';
import { keptForAnotherHolder } from '../../../src/deployment/rollback-executor/messages.js';
import { planFailedOps } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import { replacementOrphanOpFor } from '../../../src/deployment/deploy-engine/execute/helpers.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { ResourceState } from '../../../src/types/state.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { orphanDeleteNeedsIdentity } from '../../../src/deployment/rollback-executor/orphan-identity.js';

const LAMBDA = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:handler';
const TYPE = 'Custom::Thing';
const GENERATED = /^MyStack-Thing-[0-9A-F]{12}$/;
const SCOPE = { stackName: 'MyStack', stackInstanceId: undefined, nameGenerations: undefined };

const refused = (status: number): Error =>
  Object.assign(new Error('refused'), { $metadata: { httpStatusCode: status } });

let provider: CustomResourceProvider;
let answer: string;
beforeEach(() => {
  answer = '';
  provider = new CustomResourceProvider({ responseBucket: 'bucket', asyncResponseTimeoutMs: 1 });
  provider.responseClientResolved = true;
  vi.spyOn(provider, 'waitForBackingLambdaReady').mockResolvedValue(undefined);
  s3Send.mockImplementation(() =>
    Promise.resolve({ Body: { transformToString: () => Promise.resolve(answer) } })
  );
  snsSend.mockResolvedValue({});
  lambdaSend.mockResolvedValue({ Payload: new TextEncoder().encode('null') });
});

/** The id the rollback sends the Delete for; `undefined`: no Delete. */
async function reported(token = LAMBDA): Promise<string | undefined> {
  // A handler that answers must not race the wait for one that never does.
  const waitMs = answer === '' ? 1 : 30_000;
  Object.assign(provider, { SYNC_RESPONSE_TIMEOUT_MS: waitMs, asyncResponseTimeoutMs: waitMs });
  const sink = new CreatedResourceSink('Thing', TYPE);
  let error: unknown;
  await withStackScope(SCOPE, () =>
    collectCreatedResources(sink, () => provider.create('Thing', TYPE, { ServiceToken: token }))
  ).catch((e: unknown) => {
    error = e;
  });
  // The sink serves an operation the deadline abandoned, the mark an ordinary failure.
  if (error !== undefined) {
    expect(createdBeforeFailure(error, 'Thing', TYPE)).toBe(sink.report?.physicalId);
  }
  return sink.report?.physicalId;
}

describe('what the journal keeps for the Delete', () => {
  it.each([true, false])('is the StackId and types of the Create (refused: %s)', (refused) => {
    const replacementRun = new ReplacementRunState();
    const sent = { customResourceStackId: 'arn:stack', typedPayloadLeaves: [['On']] };
    replacementRun.noteCustomRequest('Thing', sent, 'arn:fn', async () => undefined);
    replacementRun.noteCustomRequest('Bucket', {}, undefined, async () => undefined);
    const engine = { replacementRun, attemptedResolvedProps: new Map() } as unknown as DeployEngine;
    const record = { physicalId: 'old', resourceType: TYPE, properties: {} } as ResourceState;
    const op = (id: string) =>
      replacementOrphanOpFor(engine, { Resources: {} }, id, TYPE, record, 'made-1', refused);
    expect(op('Thing')).toMatchObject(sent);
    expect(op('Bucket')).not.toHaveProperty('customResourceStackId');
  });
});

describe('the NoEcho value of a failed Create', () => {
  it.each([
    ['the handler of the failed Create', 'arn:fn', 1],
    ['another handler', 'arn:new', 0],
  ])('is looked for while the template names %s', async (_who, serviceToken, asked) => {
    const run = new ReplacementRunState();
    const find = vi.fn(async () => undefined);
    run.noteCustomRequest('Thing', { customResourceStackId: 'arn:stack' }, serviceToken, find);
    const attempted = { properties: { ServiceToken: 'arn:fn' } } as unknown as ResourceState;
    await run.customNoEchoValues.get('Thing')!(attempted);
    expect(find).toHaveBeenCalledTimes(asked);
  });

  const template = { ServiceToken: 'arn:fn', Token: { Ref: 'Password' } };
  const journaled = (inputs: Record<string, string>) => {
    const deps = {
      options: {},
      noEchoRun: () => ({}),
      secretsRun: () => ({
        perResourceSecrets: new Map([['Thing', new Map([['hunter2-secret', '***']])]]),
        perResourceTemplateProps: new Map([['Thing', template]]),
        perResourceInputFingerprints: new Map([['Thing', inputs]]),
        fingerprintNoEchoValues: new Map(),
      }),
    };
    const op = {
      logicalId: 'Thing',
      changeType: 'CREATE',
      resourceType: TYPE,
      customResourceStackId: 'arn:stack',
      attemptedProperties: { ServiceToken: 'arn:fn', Token: 'hunter2-secret' },
    };
    return redactOperationsForJournal(deps as never, [op as FailedOperation])[0]!;
  };

  it('is journaled as a mask with the text it came from', () => {
    const op = journaled({});
    expect(JSON.stringify(op)).not.toContain('hunter2-secret');
    expect(op.maskedPropertyFingerprints).toEqual({ Token: expect.any(String) });
  });

  it.each([
    ['the same parameter', template, 1],
    ['another parameter', { ...template, Token: { Ref: 'Other' } }, 0],
  ])('is found again only from the same text: %s', async (_what, Properties, found) => {
    const op = journaled({});
    const values = await noEchoDeleteValuesFromResolved({
      record: {
        physicalId: 'x',
        resourceType: TYPE,
        properties: op.attemptedProperties!,
        attributes: {},
        dependencies: [],
        noEchoLeaves: [['Token']],
        maskedPropertyFingerprints: op.maskedPropertyFingerprints,
      },
      templateResource: { Type: TYPE, Properties },
      resolvedProperties: { ServiceToken: 'arn:fn', Token: 'today' },
      noEchoParameters: new Set(['Password', 'Other']),
      secrets: new Map(),
    });
    expect(values?.leaves ?? []).toHaveLength(found);
  });
});

describe('an id another custom resource also records', () => {
  const op = (resourceType: string): FailedOperation => ({
    logicalId: 'A',
    changeType: 'CREATE',
    resourceType,
    physicalId: 'thing',
    provisionedBy: 'sdk',
    physicalIdRecoveredFromError: true,
    attemptedProperties: {},
  });
  const record = (resourceType: string): ResourceState =>
    ({ physicalId: 'thing', resourceType, properties: {} }) as ResourceState;

  it.each([
    [TYPE, 'delete-failed-create', []],
    ['AWS::SNS::Topic', 'skip-failed-noop', ['A']],
  ])('of type %s: %s', async (type, action, tracked) => {
    expect(planFailedOps([op(type)], { B: record(type) })[0]!.action).toBe(action);
    const segment = { timestamp: 1, reason: 'no-rollback', operations: [] };
    const verdict = await applySuccessRule(
      { segments: [{ segment, ops: [op(type)] }], count: 1 } as never,
      { B: record(type) },
      new Set(),
      async () => undefined,
      'App',
      { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      undefined,
      { providerRegistry: { getProviderFor: () => ({ provider: {} }) } } as never
    );
    expect([...verdict.tracked].map(({ logicalId }) => logicalId)).toEqual(tracked);
  });

  it('asks no other stack while the deploy rolls itself back', async () => {
    const createdResourceHolder = vi.fn(async () => ({ kind: 'held' as const, by: 'Other' }));
    const scope = { ctx: { createdResourceHolder } };
    await expect(
      keptForAnotherHolder(scope as never, { warn: vi.fn() }, op(TYPE), 'thing')
    ).resolves.toBe(false);
    expect(createdResourceHolder).not.toHaveBeenCalled();
  });
});

describe('the id a failed Create leaves for the rollback', () => {
  it('is the one the handler answered with FAILED', async () => {
    answer = JSON.stringify({ Status: 'FAILED', Reason: 'no', PhysicalResourceId: 'made-1' });
    expect(await reported()).toBe('made-1');
  });

  it.each([
    ['answers FAILED without an id', () => (answer = '{"Status":"FAILED","Reason":"no"}')],
    ['never answers', () => undefined],
    ['throws', () => lambdaSend.mockResolvedValue({ FunctionError: 'Unhandled' })],
    ['may have run: the connection broke', () => lambdaSend.mockRejectedValue(new Error('reset'))],
    ['may have run: Lambda answered 500', () => lambdaSend.mockRejectedValue(refused(500))],
  ])('is a generated one when the handler %s', async (_case, arrange) => {
    arrange();
    expect(await reported()).toMatch(GENERATED);
  });

  it('is never made up for an Update: its Delete would remove the live resource', async () => {
    lambdaSend.mockRejectedValue(new Error('reset'));
    const sink = new CreatedResourceSink('Thing', TYPE);
    Object.assign(provider, { SYNC_RESPONSE_TIMEOUT_MS: 1 });
    const properties = { ServiceToken: LAMBDA };
    await expect(
      collectCreatedResources(sink, () =>
        provider.update('Thing', 'live', TYPE, { ...properties, A: '2' }, properties)
      )
    ).rejects.toThrow('reset');
    expect(sink.report).toBeUndefined();
  });

  it('is generated for a topic that took the request', async () => {
    expect(await reported(TOPIC)).toMatch(GENERATED);
  });

  it.each([LAMBDA, TOPIC])('is none when AWS refused to deliver to %s', async (token) => {
    lambdaSend.mockRejectedValue(refused(404));
    snsSend.mockRejectedValue(refused(404));
    expect(await reported(token)).toBeUndefined();
  });

  it('is none when no request was sent', async () => {
    expect(await reported('')).toBeUndefined();
  });

  it('is the real one after a success, for a failure that comes later', async () => {
    answer = JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'made-2' });
    expect(await reported()).toBe('made-2');
  });

  it('needs no identity read: only its own handler is told to delete it', () => {
    expect(orphanDeleteNeedsIdentity(TYPE, 'made-1')).toBe(false);
    expect(orphanDeleteNeedsIdentity('AWS::CloudFormation::CustomResource', 'x')).toBe(false);
    expect(orphanDeleteNeedsIdentity('AWS::S3::Bucket', 'made-1')).toBe(true);
  });
});
