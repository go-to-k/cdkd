/**
 * go-to-k/cdkd#8224: the deploy's observed capture of a Cloud Control routed
 * record lists the snapshot-known top-level keys the read lacked and the
 * template did not declare (`ResourceState.ccUnsetKeysAtCapture`), the proof
 * `cdkd drift` needs to compare one AWS later reports set. Driven through
 * `DeployEngine.deploy`; no AWS call is added (the provider's
 * `readCurrentState` is the only read, called once per capture).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const REGION = 'us-east-1';
const STACK = 'unset-keys-stack';
const TOPIC = 'AWS::SNS::Topic';
/** The measured Cloud Control model of a topic created with a name and tags only. */
const TOPIC_READ = {
  ArchivePolicy: {},
  FifoTopic: false,
  Tags: [{ Key: 'phase', Value: 'v1' }],
  TopicArn: 'arn:aws:sns:us-east-1:123456789012:t',
  TopicName: 't',
};

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

function provider(): Provider {
  return {
    create: vi.fn(() => Promise.resolve({ physicalId: TOPIC_READ.TopicArn, attributes: {} })),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(TOPIC_READ),
    update: vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    ),
  };
}

function makeEngine(p: Provider, b: Backend, provisionedBy: 'cc-api' | 'sdk') {
  return new DeployEngine(
    b as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(p),
      getProviderFor: vi.fn().mockReturnValue({ provider: p, provisionedBy }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false, captureObservedState: true },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

function backend(resources: Record<string, ResourceState>): Backend {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources,
  };
  return {
    getState: vi.fn().mockResolvedValue({ state: structuredClone(state), etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
}

const savedRecord = (b: Backend): ResourceState => {
  for (const call of b.saveState.mock.calls.slice().reverse()) {
    for (const arg of call) {
      const r = (arg as { resources?: Record<string, ResourceState> })?.resources?.['R'];
      if (r !== undefined) return r;
    }
  }
  throw new Error('no saved record R');
};

const template = (props: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: { R: { Type: TOPIC, Properties: props } },
});

beforeEach(() => vi.clearAllMocks());

describe('DeployEngine - the unset-key list a Cloud Control capture records (#8224)', () => {
  it('after a CREATE lists every snapshot key the read lacked and the template did not declare', async () => {
    const p = provider();
    const b = backend({});
    await makeEngine(p, b, 'cc-api').deploy(
      STACK,
      template({ TopicName: 't', Tags: [{ Key: 'phase', Value: 'v1' }] })
    );
    const expected = TOP_LEVEL_PROPERTIES.get(TOPIC)!
      .filter((k) => !Object.hasOwn(TOPIC_READ, k) && k !== 'TopicName' && k !== 'Tags')
      .sort();
    expect(savedRecord(b).ccUnsetKeysAtCapture).toEqual(expected);
    expect(savedRecord(b).ccUnsetKeysAtCapture).toContain('DisplayName');
    expect(p['readCurrentState']).toHaveBeenCalledTimes(1);
  });

  it('on an SDK routed record lists the keys its provider declares reading, the read lacked (#8234)', async () => {
    const p = provider();
    p['getDriftReadbackKeys'] = vi.fn(() => ['DisplayName', 'KmsMasterKeyId', 'TopicName']);
    const b = backend({});
    await makeEngine(p, b, 'sdk').deploy(STACK, template({ TopicName: 't' }));
    expect(savedRecord(b).ccUnsetKeysAtCapture).toEqual(['DisplayName', 'KmsMasterKeyId']);
    expect(p['readCurrentState']).toHaveBeenCalledTimes(1);
  });

  it('records none on an SDK routed record whose provider declares nothing', async () => {
    const p = provider();
    const b = backend({});
    await makeEngine(p, b, 'sdk').deploy(STACK, template({ TopicName: 't' }));
    expect(savedRecord(b)).not.toHaveProperty('ccUnsetKeysAtCapture');
  });
});
