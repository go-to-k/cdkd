import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ secretsManager: { send: vi.fn() }, ssm: { send: vi.fn() } }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const QUEUE = 'AWS::SQS::Queue';

const warnLines: string[] = [];
const infoLines: string[] = [];
const logger = {
  debug: vi.fn(),
  info: vi.fn((line: unknown) => {
    infoLines.push(String(line));
  }),
  warn: vi.fn((line: unknown) => {
    warnLines.push(String(line));
  }),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: QUEUE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function prevWithoutProperties(physicalId = 'phys'): ResourceState {
  const { properties: _dropped, ...rest } = res({ physicalId });
  return rest as ResourceState;
}

function makeCtx(provider: Record<string, unknown>): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: () => {},
  };
}

beforeEach(() => {
  warnLines.length = 0;
  infoLines.length = 0;
});

describe('a replay arm refuses an ABSENT desired bag instead of sending {} (issue #3203)', () => {
  it('revert (UPDATE): does not call provider.update with an empty desired state', async () => {
    const update = vi.fn();
    const ctx = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Q',
        changeType: 'UPDATE',
        resourceType: QUEUE,
        physicalId: 'phys',
        previousState: prevWithoutProperties(),
      },
    ];
    const state = { Q: res({ properties: { DelaySeconds: '30' } }) };

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(update).not.toHaveBeenCalled();
    expect(result.warnings).toBe(1);
    expect(result.failures).toBe(0);
    const warn = warnLines.join('\n');
    expect(warn).toContain('Cannot restore Q');
    expect(warn).toContain('has no `properties` bag');
    expect(warn).toContain('a patch provider removes every property');
    expect(warn).toContain('an SDK provider may reset a subset or replace the resource');
    // Pin the whole remedy: the `--revert-failed` remedy also contains `cdkd deploy`.
    expect(warn).not.toContain('cdkd drift');
    expect(warn).toContain(
      'Rollback: Cannot restore Q — its recorded previous state has no `properties` bag, so ' +
        'there is nothing to restore it to. An empty desired state would be applied as a ' +
        'complete desired state: a patch provider removes every property, and an SDK provider ' +
        'may reset a subset or replace the resource. The resource is therefore left exactly as ' +
        'it is. Re-run `cdkd deploy` to re-converge it.'
    );
    expect(state['Q']!.properties).toEqual({ DelaySeconds: '30' });
    expect(infoLines.join('\n')).not.toContain('Restoring Q');
  });

  it('reverse-replacement: creates nothing and deletes nothing', async () => {
    const create = vi.fn();
    const del = vi.fn();
    const ctx = makeCtx({ create, delete: del });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Q',
        changeType: 'UPDATE',
        resourceType: QUEUE,
        physicalId: 'phys-new',
        previousState: prevWithoutProperties('phys-old'),
        oldResourceRetained: false,
      },
    ];
    const state = { Q: res({ physicalId: 'phys-new', properties: { DelaySeconds: '30' } }) };

    const result = await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    expect(create).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(result.warnings).toBe(1);
    expect(result.failures).toBe(0);
    const warn = warnLines.join('\n');
    expect(warn).toContain('create a default-configured resource and then delete the live one');
    expect(warn).toContain('Re-run `cdkd deploy` to re-converge it.');
    expect(warn).not.toContain('cdkd drift');
    expect(state['Q']!.physicalId).toBe('phys-new');
    // The needle must be this arm's own announcement: it logs `Reversing replacement of`, not
    // `Restoring`.
    expect(infoLines.join('\n')).not.toContain('Reversing replacement of Q');
  });

  it('revert-failed: skips the op and STILL processes the rest of the pass', async () => {
    // Order matters: failed ops replay in REVERSE, so the bad op goes last to run first.
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-2' });
    const ctx = makeCtx({ update });
    const failed: FailedOperation[] = [
      {
        logicalId: 'Good',
        changeType: 'UPDATE',
        resourceType: QUEUE,
        physicalId: 'phys-2',
        previousState: res({ physicalId: 'phys-2', properties: { DelaySeconds: '10' } }),
        attemptedProperties: { DelaySeconds: '60' },
      },
      {
        logicalId: 'Bad',
        changeType: 'UPDATE',
        resourceType: QUEUE,
        physicalId: 'phys',
        previousState: prevWithoutProperties(),
        attemptedProperties: { DelaySeconds: '60' },
      },
    ];
    const state = {
      Bad: res({ properties: { DelaySeconds: '30' } }),
      Good: res({ physicalId: 'phys-2', properties: { DelaySeconds: '60' } }),
    };

    const result = await replayFailedOperations(failed, state, 'S', ctx);

    expect(warnLines.join('\n')).toContain('Cannot restore Bad');
    expect(result.warnings).toBe(1);
    expect(result.failures).toBe(0);
    expect(warnLines.join('\n')).toContain(
      'Inspect it with `cdkd drift` (this op died mid-flight, so its remote state is unknown) and re-converge with `cdkd drift --revert` or `cdkd deploy`.'
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0]).toBe('Good');
    expect(infoLines.join('\n')).not.toContain('force-reverting failed UPDATE of Bad');
    expect(infoLines.join('\n')).toContain('force-reverting failed UPDATE of Good');
  });

  it.each([
    ['null', null, 'null'],
    ['a string', 'abc', 'a string'],
    ['an array', [], 'an array'],
  ])(
    'REFUSES (does not skip) a previousState.properties that is %s, keeping the journal',
    async (_l, bag, shown) => {
      const update = vi.fn();
      const ctx = makeCtx({ update });
      const prev = { ...res(), properties: bag } as unknown as ResourceState;
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Q',
          changeType: 'UPDATE',
          resourceType: QUEUE,
          physicalId: 'phys',
          previousState: prev,
        },
      ];
      const state = { Q: res({ properties: { DelaySeconds: '30' } }) };

      const result = await replayRollback(ops, state, 'S', ctx);

      expect(update).not.toHaveBeenCalled();
      expect(result.failures).toBe(1);
      expect(result.warnings).toBe(0);
      const warn = warnLines.join('\n');
      expect(warn).toContain(
        `Cannot roll Q back: its recorded previous state has a \`properties\` field that is not ` +
          `a property bag (${shown}), so cdkd cannot tell what to restore it to. Replaying it ` +
          `would do one of two things, and cdkd does neither: send the malformed value to the ` +
          `provider as-is, or send an empty desired state (which would be applied as a complete ` +
          `desired state: a patch provider removes every property, and an SDK provider may reset ` +
          `a subset or replace the resource). The rollback JOURNAL record is kept: once that ` +
          `record holds a property bag again, re-running \`cdkd rollback\` retries this op. ` +
          `Otherwise fix forward with \`cdkd deploy\`, or remove the stack with \`cdkd destroy\`.`
      );
      expect(warn).toContain('a patch provider removes every property');
      expect(warn).toContain('re-running `cdkd rollback` retries this op');
      expect(warn).not.toContain('abc');
    }
  );

  it.each([
    ['reverse-replacement', 'rr'],
    ['revert-failed', 'rf'],
  ])('the %s arm uses the same predicate, not an absence test', async (_label, arm) => {
    const update = vi.fn();
    const create = vi.fn();
    const ctx = makeCtx({ update, create, delete: vi.fn() });
    const prev = { ...res({ physicalId: 'phys-old' }), properties: null } as unknown as ResourceState;

    if (arm === 'rr') {
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Q',
          changeType: 'UPDATE',
          resourceType: QUEUE,
          physicalId: 'phys-new',
          previousState: prev,
          oldResourceRetained: false,
        },
      ];
      const state = { Q: res({ physicalId: 'phys-new', properties: { DelaySeconds: '30' } }) };
      const result = await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });
      expect(create).not.toHaveBeenCalled();
      expect(result.failures).toBe(1);
    } else {
      const failed: FailedOperation[] = [
        {
          logicalId: 'Q',
          changeType: 'UPDATE',
          resourceType: QUEUE,
          physicalId: 'phys',
          previousState: prev,
          attemptedProperties: { DelaySeconds: '60' },
        },
      ];
      const state = { Q: res({ properties: { DelaySeconds: '30' } }) };
      const result = await replayFailedOperations(failed, state, 'S', ctx);
      expect(update).not.toHaveBeenCalled();
      expect(result.failures).toBe(1);
    }
    const warn = warnLines.join('\n');
    expect(warn).toContain('not a property bag');
    expect(warn).toContain(
      arm === 'rr'
        ? 'create a default-configured resource and then delete the live one'
        : 'a patch provider removes every property'
    );
    expect(warn).toContain(
      arm === 'rf'
        ? '`cdkd rollback --revert-failed` retries this op'
        : 're-running `cdkd rollback` retries this op'
    );
  });

  it.each([
    ['in-place update', 'up'],
    ['reverse-replacement', 'rr'],
  ])(
    "in a nested child's own rollback, the %s arm's retry names the nested stack (go-to-k/cdkd#3859)",
    async (_label, arm) => {
      const update = vi.fn();
      const create = vi.fn();
      const ctx = makeCtx({ update, create, delete: vi.fn() });
      ctx.nestedChildStack = 'Top~Child';
      const prev = { ...res({ physicalId: 'phys-old' }), properties: 'abc' } as unknown as ResourceState;
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Q',
          changeType: 'UPDATE',
          resourceType: QUEUE,
          physicalId: arm === 'rr' ? 'phys-new' : 'phys-old',
          previousState: prev,
          ...(arm === 'rr' && { oldResourceRetained: false }),
        },
      ];
      const state = {
        Q: res({ physicalId: arm === 'rr' ? 'phys-new' : 'phys-old', properties: { DelaySeconds: '30' } }),
      };
      const result = await replayRollback(ops, state, 'Top~Child', ctx, { isInterrupted: () => false });
      expect(update).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(result.failures).toBe(1);
      const warn = warnLines.join('\n');
      expect(warn).toContain('not a property bag');
      expect(warn).toContain(
        "re-running the rollback of the nested stack 'Top~Child' itself retries this op"
      );
      expect(warn).not.toContain('re-running `cdkd rollback` retries this op');
    }
  );

  it('a PRESENT but empty bag is still replayed: absent and empty are different states', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const ctx = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Q',
        changeType: 'UPDATE',
        resourceType: QUEUE,
        physicalId: 'phys',
        previousState: res({ properties: {} }),
      },
    ];
    const state = { Q: res({ properties: { DelaySeconds: '30' } }) };

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[3]).toEqual({});
    expect(result.warnings).toBe(0);
    expect(warnLines.join('\n')).not.toContain('Cannot restore');
  });
});
