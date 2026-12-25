import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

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

// Per-test DescribeType knobs (review round 8): a type's write-only list, and
// a lookup that fails outright (the snapshot fallback then answers).
const describeType = vi.hoisted(() => ({
  writeOnly: new Map<string, string[]>(),
  fail: false,
}));

vi.mock('../../../src/utils/aws-clients.js', async () => {
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  return {
    getAwsClients: () => ({
      cloudFormation: {
        send: vi.fn((command: { input?: { TypeName?: string } }) => {
          const paths = CREATE_ONLY_PATHS_SNAPSHOT.get(command.input?.TypeName ?? '');
          if (paths === undefined || describeType.fail) {
            return Promise.reject(
              Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
                name: 'AccessDeniedException',
                $metadata: { httpStatusCode: 403 },
              })
            );
          }
          return Promise.resolve({
            Schema: JSON.stringify({
              createOnlyProperties: paths.map((path) => `/properties/${path.join('/')}`),
              writeOnlyProperties: (describeType.writeOnly.get(command.input?.TypeName ?? '') ?? []).map(
                (name) => `/properties/${name}`
              ),
            }),
          });
        }),
      },
      sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
      secretsManager: {
        send: vi
          .fn()
          .mockResolvedValue({ SecretString: JSON.stringify({ pw: 'sm-secret-plaintext-value' }) }),
      },
    }),
  };
});

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'noecho-witness-scalar-7896';
const REGION = 'us-east-1';
const QUEUE = 'queue-7896-distinctive';
const QUEUE_URL = `https://sqs.us-east-1.amazonaws.com/123456789012/${QUEUE}`;

/**
 * go-to-k/cdkd#7896: the migration witness compares the record converted to
 * its schema's scalar types, but the provider is handed the record as STORED.
 * A NoEcho value that changed is recorded as a print-only needle in BOTH
 * spellings, so a provider error echoing the stored `"0042"` is masked even
 * though the converted needle (`42`) is too short to match inside text.
 */
/** What the mocked provider echoes of the previous value: as stored, or as AWS normalizes it. */
let echo: (previous: Record<string, unknown>) => unknown = () => undefined;

describe('DeployEngine - a previous NoEcho value is masked in its stored spelling (go-to-k/cdkd#7896)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let stateBackend: {
    getState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    appendRollbackJournalSegment: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    describeType.writeOnly.clear();
    describeType.fail = false;
    clearCreateOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    vi.clearAllMocks();
    provider = {
      create: vi.fn(),
      update: vi.fn((_l: string, _p: string, _t: string, _d: unknown, previous: Record<string, unknown>) =>
        Promise.reject(
          Object.assign(new Error(`InvalidAttributeValue: DelaySeconds was ${String(echo(previous))}, cannot apply`), {
            name: 'InvalidAttributeValue',
            $metadata: { httpStatusCode: 400 },
          })
        )
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(),
    };
    stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    } as never;
  });

  function makeEngine(): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, captureObservedState: false, noRollback: true },
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }

  it('the provider error naming the stored "0042" prints it masked', async () => {
    echo = (previous) => previous['DelaySeconds'];
    // Written while `DelaySeconds` was an ordinary parameter, spelled as the
    // template had it: stored in plaintext, unmarked.
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: {
        Queue: {
          physicalId: QUEUE_URL,
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: QUEUE, DelaySeconds: '0042' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    };
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    const template = {
      Parameters: { Delay: { Type: 'String', NoEcho: true, Default: '43' } },
      Resources: {
        Queue: {
          Type: 'AWS::SQS::Queue',
          Properties: { QueueName: QUEUE, DelaySeconds: { Ref: 'Delay' } },
        },
      },
    } as unknown as CloudFormationTemplate;
    await makeEngine()
      .deploy(STACK, template)
      .catch(() => undefined);
    expect(provider.update).toHaveBeenCalled();
    const logger = getLogger();
    const printed = [logger.error, logger.warn, logger.info, logger.debug]
      .flatMap((fn) => vi.mocked(fn).mock.calls.map((c) => c.map(String).join(' ')))
      .join('\n');
    expect(printed).toContain('DelaySeconds was');
    expect(printed).not.toContain('0042');
  });

  it('the provider error naming the CONVERTED spelling ("+12345" stored, 12345 sent) prints it masked', async () => {
    // AWS normalizes the value it was handed and echoes 12345: only the
    // converted needle covers it (the stored "+12345" is not inside "12345").
    echo = () => 12345;
    // Written while `DelaySeconds` was an ordinary parameter, spelled as the
    // template had it: stored in plaintext, unmarked.
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: {
        Queue: {
          physicalId: QUEUE_URL,
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: QUEUE, DelaySeconds: '+12345' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    };
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    const template = {
      Parameters: { Delay: { Type: 'String', NoEcho: true, Default: '43' } },
      Resources: {
        Queue: {
          Type: 'AWS::SQS::Queue',
          Properties: { QueueName: QUEUE, DelaySeconds: { Ref: 'Delay' } },
        },
      },
    } as unknown as CloudFormationTemplate;
    await makeEngine()
      .deploy(STACK, template)
      .catch(() => undefined);
    expect(provider.update).toHaveBeenCalled();
    const logger = getLogger();
    const printed = [logger.error, logger.warn, logger.info, logger.debug]
      .flatMap((fn) => vi.mocked(fn).mock.calls.map((c) => c.map(String).join(' ')))
      .join('\n');
    expect(printed).toContain('DelaySeconds was');
    expect(printed).not.toContain('12345');
  });
});
