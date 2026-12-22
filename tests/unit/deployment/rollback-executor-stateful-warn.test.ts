import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { ResourceState } from '../../../src/types/state.js';

const STATEFUL_TYPE = 'AWS::S3::Bucket';
const EPHEMERAL_TYPE = 'AWS::Lambda::Function';

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: STATEFUL_TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function makeCtx(provider: { create?: unknown; delete?: unknown }): {
  ctx: RollbackExecutorContext;
  warns: string[];
} {
  const warns: string[] = [];
  const events: Array<Omit<DeploymentEvent, 'timestamp'>> = [];
  const logger = {
    debug: () => {},
    info: () => {},
    warn: (m: string) => warns.push(m),
    error: () => {},
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return {
    warns,
    ctx: {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: (e) => events.push(e),
    },
  };
}

/**
 * `UpdateReplacePolicy` is deliberately absent: `Retain` would take the readopt arm, which has no
 * warn.
 */
function reverseReplacementOp(resourceType: string): {
  ops: CompletedOperation[];
  state: Record<string, ResourceState>;
} {
  return {
    ops: [
      {
        logicalId: 'Target',
        changeType: 'UPDATE',
        resourceType,
        physicalId: 'phys-NEW',
        previousState: res({ resourceType, physicalId: 'phys-OLD' }),
      },
    ],
    state: { Target: res({ resourceType, physicalId: 'phys-NEW' }) },
  };
}

async function replayReverseReplacement(resourceType: string): Promise<{
  warns: string[];
  result: Awaited<ReturnType<typeof replayRollback>>;
  create: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
}> {
  const create = vi.fn(async () => ({ physicalId: 'phys-OLD' }));
  const del = vi.fn(async () => undefined);
  const { ctx, warns } = makeCtx({ create, delete: del });
  const { ops, state } = reverseReplacementOp(resourceType);
  const result = await replayRollback(ops, state, 'S', ctx);
  return { warns, result, create, del };
}

describe('the reverse-replacement stateful advisory warn (#2554)', () => {
  it('warns for a STATEFUL type, scoped to this rollback rather than claiming the data is unrecoverable', async () => {
    const { warns, create, del } = await replayReverseReplacement(STATEFUL_TYPE);

    expect(create).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);

    const warn = warns.find((m) => m.includes('is a stateful type'));
    expect(warn, `no stateful warn in: ${JSON.stringify(warns)}`).toBeDefined();
    expect(warn).toContain('Target');
    expect(warn).toContain(STATEFUL_TYPE);
    expect(warn).toContain('is NOT recovered by this rollback');
    expect(warn).not.toContain('CANNOT be recovered');
    expect(warn).not.toContain('cannot be recovered');
  });

  it('does NOT warn for a non-stateful type — the gate is the membership test, not the arm', async () => {
    const { warns, create, del } = await replayReverseReplacement(EPHEMERAL_TYPE);

    expect(create).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(warns.filter((m) => m.includes('is a stateful type'))).toEqual([]);
  });

  it('keeps the advisory warn OUT of result.warnings — the op succeeded', async () => {
    const { result } = await replayReverseReplacement(STATEFUL_TYPE);

    expect(result.warnings).toBe(0);
    expect(result.failures).toBe(0);
  });
});
