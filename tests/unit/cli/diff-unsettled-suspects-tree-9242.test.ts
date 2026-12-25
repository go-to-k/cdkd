/**
 * go-to-k/cdkd#9242: `cdkd diff` previews a marked record the way the next deploy plans it: a
 * resource AWS reports gone as a create, and one it cannot read as the deploy's refusal (exit 3).
 */
import { describe, it, expect, vi } from 'vite-plus/test';

// Inert client: the create-only DescribeType prefetch reads the process-global AWS client factory.
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

import { buildDiffTree, countBlocking } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState, StackOrphanRecord } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const STACK = 'S';
const REGION = 'us-east-1';

function entry(properties: unknown): ResourceState {
  return {
    physicalId: 'q',
    resourceType: 'AWS::SQS::Queue',
    properties: properties as Record<string, unknown>,
  };
}

function record(extra: Partial<StackState> = {}): StackState {
  return {
    stackName: STACK,
    region: REGION,
    version: 10,
    resources: { Q: entry({ QueueName: 'q' }) },
    outputs: {},
    lastModified: 0,
    ...extra,
  };
}

function backendHolding(states: Record<string, StackState>): S3StateBackend {
  return {
    getState: async (stackName: string) => {
      const state = states[stackName];
      return state ? { state, etag: 'fake' } : null;
    },
  } as unknown as S3StateBackend;
}

import { unsettledSuspectReader } from '../../../src/cli/commands/diff-recursive/unsettled-suspects.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const marked = (): StackState =>
  record({ destroyUnsettled: { since: Date.now(), inFlight: ['Q'], by: 'deploy' } });

function reader(read: () => Promise<unknown>) {
  return unsettledSuspectReader({
    registryFor: () =>
      ({
        getProviderFor: () => ({ provider: { readCurrentState: vi.fn(read) } }),
        getCloudControlProvider: () => ({}),
      }) as never,
    inRegion: (_region, fn) => fn(),
    stateBackend: { getState: async () => null } as never,
    logger: { debug: vi.fn(), warn: vi.fn() },
  });
}

async function diffWith(readUnsettledSuspects?: ReturnType<typeof reader>) {
  return buildDiffTree({
    stackName: STACK,
    displayName: STACK,
    region: REGION,
    template: { Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } } },
    nestedTemplates: {},
    recursive: false,
    stateBackend: backendHolding({ [STACK]: marked() }),
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
    ...(readUnsettledSuspects && { readUnsettledSuspects }),
  });
}

describe('cdkd diff over a marked record (#9242)', () => {
  it('previews a resource AWS reports gone as a create', async () => {
    const node = await diffWith(reader(async () => RESOURCE_NOT_FOUND));
    expect(node.changes.get('Q')?.changeType).toBe('CREATE');
    expect(countBlocking(node)).toBe(0);
  });

  it("blocks with the deploy's refusal when AWS cannot be read", async () => {
    const node = await diffWith(
      reader(async () => {
        throw new Error('AccessDenied');
      })
    );
    expect(countBlocking(node)).toBe(1);
  });

  it('CONTROL: a resource AWS still holds stays unchanged, and so does a diff with no reader', async () => {
    expect((await diffWith(reader(async () => ({})))).changes.get('Q')?.changeType).toBe('NO_CHANGE');
    expect((await diffWith()).changes.get('Q')?.changeType).toBe('NO_CHANGE');
  });
});
