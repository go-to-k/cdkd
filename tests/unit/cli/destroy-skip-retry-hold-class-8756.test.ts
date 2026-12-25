import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';

// go-to-k/cdkd#8756 (recurrence of #5670), the class closure. The class: a
// delete a later `cdkd destroy` retries, whose retry needs what the resource
// depends on, must keep those dependencies in this run. The mechanism is the
// `retryNeedsDependencies` property of the skip outcome, not a list of
// reasons. This file drives EVERY `'skipped'` producer arm of the real
// `CustomResourceProvider.delete` through the real destroy runner and asserts
// the runner holds the provider function, role and policy exactly for the arms
// whose handler a re-run reaches again, and deletes them for every other arm.
// The population is fenced both ways: every exported `CR_*_SKIP_REASON` is
// driven here, and the producer's `outcome: 'skipped'` literals are counted, so
// a new arm fails this file until it is classified.

const mockLambdaSend = vi.hoisted(() => vi.fn());
const mockS3Send = vi.hoisted(() => vi.fn());
const mockSnsSend = vi.hoisted(() => vi.fn());
const mockStsSend = vi.hoisted(() => vi.fn(() => Promise.resolve({ Account: '123456789012' })));
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => quiet(),
  });
  return { getLogger: () => quiet() };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    s3: { send: mockS3Send },
    sns: { send: mockSnsSend },
    sts: { send: mockStsSend },
  }),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: () => Promise.resolve('https://s3.example.com/presigned-url'),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import * as skipReasons from '../../../src/provisioning/providers/custom-resource/delete-skip-reasons.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';

const REGION = 'us-east-1';
const SERVICE_TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:Stack-CrHandler';
const CR = 'Cr';
const FN = 'ProviderFn';
const ROLE = 'ProviderRole';
const POLICY = 'CrPolicy';
const QUEUE = 'Queue';
const HELD = [FN, POLICY, ROLE].sort();

type Lambda = (cmd: { constructor: { name: string } }) => Promise<unknown>;
const functionActive: Lambda = () =>
  Promise.resolve({ Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } });
const invokeAnswers =
  (invoke: () => Promise<unknown>): Lambda =>
  (cmd) =>
    cmd.constructor.name === 'InvokeCommand' ? invoke() : functionActive(cmd);

interface Arm {
  reason: string;
  /** The handler is reached again by a re-run, so its dependencies are held. */
  retry: boolean;
  record: Partial<ResourceState>;
  lambda: Lambda;
  /** Extra destroy context: a template-holding `cdkd destroy` (C5). */
  ctx?: Record<string, unknown>;
  /**
   * The runner refuses a record with no `properties` map at the load, before
   * any delete, so this arm's outcome is taken from the provider directly and
   * handed to the runner as the provider's answer.
   */
  direct?: true;
}

/** One entry per `'skipped'` arm of `custom-resource/delete.ts`, in source order. */
const ARMS: Arm[] = [
  {
    reason: skipReasons.CR_NO_PROPERTIES_SKIP_REASON,
    retry: false,
    record: { properties: {} },
    lambda: functionActive,
    direct: true,
  },
  {
    reason: skipReasons.CR_NO_SERVICE_TOKEN_SKIP_REASON,
    retry: false,
    record: { properties: {} },
    lambda: functionActive,
  },
  {
    reason: skipReasons.CR_MASKED_SERVICE_TOKEN_SKIP_REASON,
    retry: false,
    record: { properties: { ServiceToken: SECRET_MASK } },
    lambda: functionActive,
  },
  {
    reason: skipReasons.CR_REFERENCE_SERVICE_TOKEN_SKIP_REASON,
    retry: false,
    record: { properties: { ServiceToken: '{{resolve:ssm:/provider/arn}}' } },
    lambda: functionActive,
  },
  // A run holding no template (`cdkd state destroy`): a `cdkd destroy` from
  // the app may re-resolve the value and reach the handler, so it is a retry.
  {
    reason: skipReasons.CR_NOECHO_PROPERTIES_SKIP_REASON,
    retry: true,
    record: {
      properties: { ServiceToken: SERVICE_TOKEN, Password: SECRET_MASK },
      noEchoLeaves: [['Password']],
    },
    lambda: functionActive,
  },
  // A run that holds the template and still could not re-resolve it: a
  // binding that failed here can resolve next run, so it is held too.
  {
    reason: skipReasons.CR_NOECHO_PROPERTIES_SKIP_REASON,
    retry: true,
    record: {
      properties: { ServiceToken: SERVICE_TOKEN, Password: SECRET_MASK },
      noEchoLeaves: [['Password']],
    },
    lambda: functionActive,
    ctx: {
      noEchoReresolver: {
        valuesFor: async () => undefined,
        recordedNoEchoValuesFor: () => undefined,
        printingNoEchoValues: async () => undefined,
        templateOf: () => undefined,
      },
    },
  },
  // Retried after a deploy records which positions hold a NoEcho value.
  {
    reason: skipReasons.CR_MASKED_PROPERTIES_SKIP_REASON,
    retry: true,
    record: { properties: { ServiceToken: SERVICE_TOKEN, Password: SECRET_MASK } },
    lambda: functionActive,
  },
  {
    reason: skipReasons.CR_BACKING_LAMBDA_GONE_SKIP_REASON,
    retry: false,
    record: { properties: { ServiceToken: SERVICE_TOKEN } },
    lambda: (cmd) =>
      cmd.constructor.name === 'GetFunctionCommand'
        ? Promise.reject(
            Object.assign(new Error('Function not found'), { name: 'ResourceNotFoundException' })
          )
        : functionActive(cmd),
  },
  {
    reason: skipReasons.CR_DELETE_HANDLER_FAILED_SKIP_REASON,
    retry: true,
    record: { properties: { ServiceToken: SERVICE_TOKEN } },
    lambda: invokeAnswers(() =>
      Promise.resolve({
        Payload: Buffer.from(JSON.stringify({ Status: 'FAILED', Reason: 'upstream refused' })),
      })
    ),
  },
  {
    reason: skipReasons.CR_DELETE_INVOKE_FAILED_SKIP_REASON,
    retry: true,
    record: { properties: { ServiceToken: SERVICE_TOKEN } },
    lambda: invokeAnswers(() =>
      Promise.reject(
        Object.assign(new Error('the request body is malformed'), {
          name: 'InvalidRequestContentException',
        })
      )
    ),
  },
];

const record = (
  resourceType: string,
  dependencies: string[],
  extra: Partial<ResourceState> = {}
): ResourceState => ({
  physicalId: `${resourceType}-phys`,
  resourceType,
  properties: {},
  attributes: {},
  dependencies,
  ...extra,
});

let lastMadeState: StackState | undefined;
function stackWith(arm: Arm): StackState {
  lastMadeState = {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources: {
      [CR]: record('Custom::Thing', [FN, POLICY], arm.record),
      [FN]: record('AWS::Lambda::Function', [ROLE]),
      [POLICY]: record('AWS::IAM::Policy', [ROLE]),
      [ROLE]: record('AWS::IAM::Role', []),
      [QUEUE]: record('AWS::SQS::Queue', []),
    },
    outputs: {},
    lastModified: 1,
  };
  return lastMadeState;
}

describe('every custom-resource skip arm: the destroy holds dependencies exactly when a re-run reaches the handler (#8756)', () => {
  const stubDelete = vi.fn();
  const recorded: DeploymentEvent[] = [];
  const saveState = vi.fn();

  function ctxFor(
    extra: Record<string, unknown> = {},crProvider: { delete: unknown } = new CustomResourceProvider({ responseBucket: 'test-bucket' })) {
    return {
      stateBackend: {
        saveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: vi.fn(async () => undefined),
        getState: vi.fn(async () => (lastMadeState ? { state: lastMadeState, etag: 'e' } : null)),
        listStacks: vi.fn(async () => []),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn(async () => true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: ({ resourceType }: { resourceType: string }) => ({
          provider: resourceType.startsWith('Custom::')
            ? crProvider
            : { delete: stubDelete, disableOuterRetry: true },
        }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      stackDestroy: true,
      ...extra,
      eventRecorder: {
        record: (event: DeploymentEvent) => {
          recorded.push(event);
        },
        finalize: vi.fn(),
      },
    };
  }

  beforeEach(() => {
    stubDelete.mockReset().mockResolvedValue(undefined);
    warnSpy.mockReset();
    saveState.mockReset().mockResolvedValue('"etag"');
    mockS3Send.mockReset().mockResolvedValue({});
    mockSnsSend.mockReset();
    mockLambdaSend.mockReset();
    recorded.length = 0;
    resetAccountInfoCache();
    process.env['CDKD_CR_AUTHZ_MAX_RETRIES'] = '0';
  });
  afterEach(() => {
    delete process.env['CDKD_CR_AUTHZ_MAX_RETRIES'];
  });

  it('drives every exported custom-resource skip reason, each exactly once', () => {
    const exported = Object.entries(skipReasons)
      .filter(([name]) => /^CR_[A-Z_]+_SKIP_REASON$/.test(name))
      .map(([, value]) => value as string)
      .sort();
    expect(exported.length).toBeGreaterThanOrEqual(9);
    expect([...new Set(ARMS.map((a) => a.reason))].sort()).toEqual(exported);
  });

  it("matches the producer's population: one arm per `outcome: 'skipped'`, the flag on the retry arms only", () => {
    const source = readFileSync(
      join(process.cwd(), 'src/provisioning/providers/custom-resource/delete.ts'),
      'utf8'
    );
    const count = (needle: string): number => source.split(needle).length - 1;
    // One literal per reason (the NoEcho arm is driven twice, its flag being
    // conditional on whether the run can re-resolve the value).
    // ...plus the backing-Lambda-gone arm's superseded-copy twin, driven by
    // the superseded case below.
    expect(count("outcome: 'skipped'")).toBe(new Set(ARMS.map((a) => a.reason)).size + 1);
    expect(count('retryNeedsDependencies: true')).toBe(
      new Set(ARMS.filter((a) => a.retry).map((a) => a.reason)).size
    );
  });

  it.each(ARMS.map((arm) => [arm.reason, arm] as const))('%s', async (_reason, arm) => {
    mockLambdaSend.mockImplementation(arm.lambda);

    let ctx = ctxFor(arm.ctx);
    if (arm.direct) {
      const answer = await new CustomResourceProvider({ responseBucket: 'test-bucket' }).delete(
        CR,
        'phys',
        'Custom::Thing',
        undefined,
        { stackDestroy: true }
      );
      ctx = ctxFor({}, { delete: vi.fn(async () => answer), disableOuterRetry: true } as never);
    }
    const result = await runDestroyForStack('TestStack', stackWith(arm), ctx);

    // The arm under test is the one reached: its reason is the skip's.
    const skip = recorded.find((e) => e.eventType === 'RESOURCE_SKIPPED' && e.logicalId === CR);
    expect(skip?.reason).toBe(arm.reason);
    expect(result.skippedCount).toBe(1);
    const attempted = stubDelete.mock.calls.map((c) => String(c[0]));
    // An unrelated resource is always deleted.
    expect(attempted).toContain(QUEUE);
    const kept = Object.keys(
      (saveState.mock.calls.at(-1)![2] as StackState).resources
    ).sort();
    if (arm.retry) {
      expect(attempted.filter((id) => HELD.includes(id))).toEqual([]);
      expect(result.blockedCount).toBe(HELD.length);
      expect(result.retrySkippedCount).toBe(1);
      expect(kept).toEqual([CR, ...HELD].sort());
    } else {
      expect(attempted.filter((id) => HELD.includes(id)).sort()).toEqual(HELD);
      expect(result.blockedCount).toBe(0);
      expect(result.retrySkippedCount).toBe(0);
      expect(kept).toEqual([CR]);
    }
  });
  // The other consumer of the custom-resource skip: an OLD copy a replacement
  // left to delete (`supersededResources`). It has no record of its own, so the
  // destroy drops it after one more attempt and holds nothing for it; the
  // provider must not promise a retry there (it is told by
  // `DeleteContext.supersededCopy`).
  it.each([
    [skipReasons.CR_DELETE_HANDLER_FAILED_SKIP_REASON],
    [skipReasons.CR_BACKING_LAMBDA_GONE_SKIP_REASON],
  ])('a superseded old copy (%s): dropped, nothing held, no retry promised', async (reason) => {
    mockLambdaSend.mockImplementation(ARMS.find((a) => a.reason === reason)!.lambda);
    const state = stackWith(ARMS.find((a) => a.reason === skipReasons.CR_DELETE_HANDLER_FAILED_SKIP_REASON)!);
    delete state.resources[CR];
    state.supersededResources = [
      {
        logicalId: CR,
        supersededAt: 1,
        state: record('Custom::Thing', [FN, POLICY], {
          physicalId: 'old-copy',
          properties: { ServiceToken: SERVICE_TOKEN },
        }),
      },
    ];

    const result = await runDestroyForStack('TestStack', state, ctxFor());

    const attempted = stubDelete.mock.calls.map((c) => String(c[0]));
    expect(attempted.filter((id) => HELD.includes(id)).sort()).toEqual(HELD);
    expect(result.blockedCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(result.journaledOrphanSkips).toBe(1);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain(skipReasons.CR_SUPERSEDED_COPY_REMEDY);
    expect(warned).not.toContain('This record is a retry');
    expect(warned).not.toContain('cdkd is KEEPING the state record');
  });
});
