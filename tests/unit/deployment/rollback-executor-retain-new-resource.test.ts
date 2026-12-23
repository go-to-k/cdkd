import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  planRollback,
  replayRollback,
  rollbackRetainsNewResource,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { awsSdkError, relayedAwsSdkError } from '../_aws-sdk-error.js';
import { displayIdent } from '../../../src/utils/display-safe.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

const noteRetained = vi.hoisted(() =>
  vi.fn(async (_resourceType: string, _logicalId: string) => undefined)
);
vi.mock('../../../src/provisioning/providers/create-token-ledger.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/providers/create-token-ledger.js')
  >('../../../src/provisioning/providers/create-token-ledger.js');
  return { ...actual, noteRetainedResource: noteRetained };
});
beforeEach(() => {
  noteRetained.mockClear();
});

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: 'AWS::SQS::Queue',
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function makeCtx(provider: { create?: unknown; delete?: unknown; update?: unknown }): {
  ctx: RollbackExecutorContext;
  warns: string[];
} {
  const warns: string[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => warns.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return {
    ctx: {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    },
    warns,
  };
}

function replacementOp(oldResourceRetained?: boolean): CompletedOperation {
  return {
    logicalId: 'B',
    changeType: 'UPDATE',
    resourceType: 'AWS::SQS::Queue',
    physicalId: 'phys-new',
    // Both records name queue `q`, so a collision is provably the new copy's and reaches the
    // Retain arm.
    previousState: res({ physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } }),
    ...(oldResourceRetained !== undefined && { oldResourceRetained }),
  };
}

describe('rollbackRetainsNewResource', () => {
  it('reads UpdateReplacePolicy and ignores DeletionPolicy', () => {
    expect(rollbackRetainsNewResource(res({ updateReplacePolicy: 'Retain' }))).toBe(true);
    expect(rollbackRetainsNewResource(res({ deletionPolicy: 'Retain' }))).toBe(false);
    expect(rollbackRetainsNewResource(res({ updateReplacePolicy: 'Snapshot' }))).toBe(false);
    expect(rollbackRetainsNewResource(res())).toBe(false);
    expect(rollbackRetainsNewResource(undefined)).toBe(false);
  });
});

describe('a replacement rollback honours UpdateReplacePolicy: Retain on the NEW copy (issue #2598)', () => {
  describe('reverse-replacement (re-create the old, then dispose of the new)', () => {
    it('retains the new resource, still re-creates the old, and counts a warning', async () => {
      const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx, warns } = makeCtx({ create, delete: del });
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
      };

      const result = await replayRollback([replacementOp()], state, 'S', ctx);

      expect(create).toHaveBeenCalledTimes(1);
      expect(del).not.toHaveBeenCalled();
      expect(noteRetained).toHaveBeenCalledWith('AWS::SQS::Queue', 'B', 'phys-new', 'phys-new');
      expect(state.B!.physicalId).toBe('phys-old-2');
      expect(result.failures).toBe(0);
      expect(result.warnings).toBe(1);
      expect(result.skipped).toBe(0);
      const warnText = warns.join('\n');
      expect(warnText).toContain('phys-new');
      expect(warnText).toContain('UpdateReplacePolicy: Retain');
      expect(warnText).toContain('phys-old-2');
    });

    it('DeletionPolicy: Retain on the new copy does NOT save it', async () => {
      const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({ create, delete: del });
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { a: 2 }, deletionPolicy: 'Retain' }),
      };

      const result = await replayRollback([replacementOp()], state, 'S', ctx);

      expect(del).toHaveBeenCalledWith('B', 'phys-new', 'AWS::SQS::Queue', { a: 2 }, {
        expectedRegion: 'us-east-1',
        stackHoldersStillAttached: true,
        deletionPolicy: 'Delete',
        supersededCopy: true,
        recordedAttributes: {},
        maskSecrets: expect.any(Function),
      });
      expect(result.warnings).toBe(0);
    });

    it('issues no delete-provider lookup on the Retain warn path', async () => {
      const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
      const lookups: Array<'create' | 'delete'> = [];
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
      };
      const warns: string[] = [];
      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn((m: string) => warns.push(m)),
        error: vi.fn(),
        setLevel: vi.fn(),
        child() {
          return this;
        },
      } as unknown as RollbackExecutorContext['logger'];
      const ctx: RollbackExecutorContext = {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: (input: { provisionedBy?: 'sdk' | 'cc-api' }) => {
            if (input.provisionedBy === 'cc-api') {
              lookups.push('create');
              return { provider: { create, delete: vi.fn(), update: vi.fn() } };
            }
            lookups.push('delete');
            throw new Error('No provider available for resource type: AWS::Weird::Thing');
          },
        } as unknown as RollbackExecutorContext['providerRegistry'],
      };
      const op = replacementOp();
      op.previousState = res({
        physicalId: 'phys-old',
        properties: { a: 1 },
        provisionedBy: 'cc-api',
      });

      const result = await replayRollback([op], state, 'S', ctx);

      expect(lookups).toEqual(['create']);
      expect(result.failures).toBe(0);
      expect(result.warnings).toBe(1);
      expect(state.B!.physicalId).toBe('phys-old-2');
    });

    it('issues no delete-provider lookup on the collision REFUSAL path either', async () => {
      const lookups: Array<'create' | 'delete'> = [];
      const warns: string[] = [];
      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn((m: string) => warns.push(m)),
        error: vi.fn(),
        setLevel: vi.fn(),
        child() {
          return this;
        },
      } as unknown as RollbackExecutorContext['logger'];
      const ctx: RollbackExecutorContext = {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: (input: { provisionedBy?: 'sdk' | 'cc-api' }) => {
            if (input.provisionedBy === 'cc-api') {
              lookups.push('create');
              return {
                provider: {
                  create: async () => {
                    throw awsSdkError('Queue already exists');
                  },
                  delete: vi.fn(),
                  update: vi.fn(),
                },
              };
            }
            lookups.push('delete');
            throw new Error('No provider available for resource type: AWS::Weird::Thing');
          },
        } as unknown as RollbackExecutorContext['providerRegistry'],
      };
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
      };
      const op = replacementOp();
      op.previousState = res({
        physicalId: 'phys-old',
        properties: { QueueName: 'q', a: 1 },
        provisionedBy: 'cc-api',
      });

      const result = await replayRollback([op], state, 'S', ctx, { isInterrupted: () => false });

      expect(warns.join('\n')).toContain('UpdateReplacePolicy: Retain pins');
      expect(lookups).toEqual(['create']);
      expect(result.failures).toBe(1);
      expect(state.B!.physicalId).toBe('phys-new');
    });

    it('an unroutable delete layer AFTER a successful re-create degrades to warn-and-count', async () => {
      const lookups: Array<'create' | 'delete'> = [];
      const warns: string[] = [];
      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn((m: string) => warns.push(m)),
        error: vi.fn(),
        setLevel: vi.fn(),
        child() {
          return this;
        },
      } as unknown as RollbackExecutorContext['logger'];
      const ctx: RollbackExecutorContext = {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: (input: { provisionedBy?: 'sdk' | 'cc-api' }) => {
            if (input.provisionedBy === 'cc-api') {
              lookups.push('create');
              return {
                provider: {
                  create: async () => ({ physicalId: 'phys-old-2' }),
                  delete: vi.fn(),
                  update: vi.fn(),
                },
              };
            }
            lookups.push('delete');
            throw new Error('No provider available for resource type: AWS::Weird::Thing');
          },
        } as unknown as RollbackExecutorContext['providerRegistry'],
      };
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { a: 2 } }),
      };
      const op = replacementOp();
      op.previousState = res({
        physicalId: 'phys-old',
        properties: { a: 1 },
        provisionedBy: 'cc-api',
      });

      const result = await replayRollback([op], state, 'S', ctx);

      expect(lookups).toEqual(['create', 'delete']);
      expect(result.failures).toBe(0);
      expect(result.warnings).toBe(1);
      expect(state.B!.physicalId).toBe('phys-old-2');
      const degradeWarn = warns.join('\n');
      expect(degradeWarn).toContain('phys-new');
      expect(degradeWarn).toContain('no longer tracked');
    });

    it('a name collision under Retain REFUSES rather than deleting the pinned holder', async () => {
      const create = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({ create, delete: del });
      const refusals: string[] = [];
      ctx.recordEvent = (e) => {
        if (e.error?.message) refusals.push(e.error.message);
      };
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
      };

      const result = await replayRollback([replacementOp()], state, 'S', ctx, {
        isInterrupted: () => false,
      });

      expect(del).not.toHaveBeenCalled();
      expect(result.failures).toBe(1);
      expect(state.B!.physicalId).toBe('phys-new');
      expect(refusals.join('\n')).toContain('Cannot reverse the replacement of B');
    });

    it('the UNROUTABLE refusal prints its --orphan remedy unwrapped, named or as a quoted hole', async () => {
      const errors: Array<{ logicalId?: string; message?: string }> = [];
      const { ctx } = makeCtx({ create: vi.fn(), delete: vi.fn() });
      ctx.recordEvent = (e) => {
        if (e.error) errors.push({ logicalId: e.logicalId, message: e.error.message });
      };
      const unroutable = (logicalId: string): CompletedOperation => ({
        logicalId,
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        previousState: { ...res({ physicalId: 'phys-old', properties: { a: 1 } }), resourceType: '' },
      });
      const ids = ['B', 'Bad Id', ...PASTE_PAYLOADS.map(({ value }) => value)];
      const state: Record<string, ResourceState> = Object.fromEntries(
        ids.map((id) => [id, res({ physicalId: 'phys-new' })])
      );

      const result = await replayRollback(ids.map(unroutable), state, 'S', ctx, {
        isInterrupted: () => false,
      });

      expect(result.failures).toBe(ids.length);
      const text = errors.map((e) => e.message ?? '').join('\n');
      expect(text.match(/Cannot reverse the replacement of/g)).toHaveLength(ids.length);
      withPasteDir((dir) => {
        for (const id of ids) {
          const message = errors.find((e) => e.logicalId === id)?.message;
          expect(message, id).toMatch(
            id === 'B'
              ? /^Cannot reverse the replacement of B \(/
              : /^Cannot reverse the replacement of a resource whose logical id is not a plain CloudFormation logical id \(/
          );
          if (id !== 'B') expect(message, id).not.toContain(id);
          if (id === 'B') {
            expect(message).toMatch(/\nTo orphan it: cdkd rollback --orphan B$/);
            expect(message).not.toContain('withheld');
          } else {
            expect(message, id).toMatch(/\nTo orphan it: cdkd rollback --orphan '<id>'$/);
            expect(message, id).toContain(
              'The id is left out of the prose above and of that command: it is not a plain'
            );
            expect(message, id).toContain('read it from cdkd events and fill the quoted hole.');
          }
          // A plain id like `B` may be named beside its own command, so the display rule applies
          // only to the other ids.
          if (id !== 'B') expectNoCommandBesideDisplay(message!, id);
          expect(spansThatRun(message!, dir), id).toEqual([]);
        }
      });
      expect(text).toContain('\nTo orphan it: cdkd rollback --orphan B');
      expect(text).toContain("\nTo orphan it: cdkd rollback --orphan '<id>'");
      expect(text).toContain('read it from cdkd events and fill the quoted hole.');
      expect(text).not.toContain('`cdkd rollback');
      expect(text).not.toContain('--orphan <id>`');
      expect(text).not.toMatch(/--orphan \S+ to leave/);
      expect(text).toContain('fix forward with cdkd deploy, or leave this resource');
      expect(text).not.toContain('`cdkd deploy`');
    }, 120_000);


    it("in a nested child's own rollback, both refusals' --orphan command names the child stack (go-to-k/cdkd#3859)", async () => {
      const run = async (child: string): Promise<string[]> => {
        const errors: string[] = [];
        const collide = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
        const { ctx } = makeCtx({ create: collide, delete: vi.fn() });
        ctx.nestedChildStack = child;
        ctx.recordEvent = (e) => {
          if (e.error?.message) errors.push(e.error.message);
        };
        const unroutable: CompletedOperation = {
          logicalId: 'U',
          changeType: 'UPDATE',
          resourceType: 'AWS::SQS::Queue',
          physicalId: 'phys-new',
          previousState: { ...res({ physicalId: 'phys-old', properties: { a: 1 } }), resourceType: '' },
        };
        const result = await replayRollback(
          [replacementOp(), unroutable],
          {
            B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
            U: res({ physicalId: 'phys-new' }),
          },
          child,
          ctx,
          { isInterrupted: () => false }
        );
        expect(result.failures).toBe(2);
        return errors;
      };

      const named = await run('Top~Child');
      const collision = named.find((m) => m.includes('replacement of B ('));
      const unrouted = named.find((m) => m.includes('replacement of U ('));
      expect(collision).toContain('UpdateReplacePolicy: Retain pins that new resource in place');
      expect(unrouted).toContain('so cdkd will not guess which provider re-creates');
      expect(collision).toMatch(/\nTo orphan it: cdkd rollback 'Top~Child' --stack-region us-east-1 --orphan B$/);
      expect(unrouted).toMatch(/\nTo orphan it: cdkd rollback 'Top~Child' --stack-region us-east-1 --orphan U$/);
      expect(collision).not.toContain('re-run cdkd rollback —');
      expect(collision).toContain(
        "then re-run the rollback of the nested stack 'Top~Child' itself — the journal is kept"
      );
      for (const message of [collision!, unrouted!]) {
        expect(message).toContain('This is the rollback of the nested stack itself, and only a rollback of the nested stack itself honours --orphan for this op');
        expect(message).toContain('command below');
      }

      const held = await run('Top~Child; touch OWNED');
      for (const message of held) {
        expect(message).toMatch(/\nTo orphan it: cdkd rollback '<stack>' --stack-region us-east-1 --orphan [BU]$/);
        expect(message).toContain('The name of the nested stack');
      }

      withPasteDir((dir) => {
        for (const message of [...named, ...held]) expect(spansThatRun(message, dir)).toEqual([]);
      });
    }, 120_000);

    it("in a nested child's own rollback, a payload id is described beside the stack clause's --orphan (go-to-k/cdkd#3950)", async () => {
      const errors: Array<{ logicalId?: string; message: string }> = [];
      const collide = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
      const { ctx } = makeCtx({ create: collide, delete: vi.fn() });
      ctx.nestedChildStack = 'Top~Child';
      ctx.recordEvent = (e) => {
        if (e.error?.message) errors.push({ logicalId: e.logicalId, message: e.error.message });
      };
      const ids = PASTE_PAYLOADS.map(({ value }) => value);
      const collisions = ids.map((id) => ({ ...replacementOp(), logicalId: `C${id}` }));
      const unrouted: CompletedOperation[] = ids.map((id) => ({
        logicalId: `U${id}`,
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        previousState: { ...res({ physicalId: 'phys-old', properties: { a: 1 } }), resourceType: '' },
      }));
      const state: Record<string, ResourceState> = Object.fromEntries([
        ...collisions.map((op) => [
          op.logicalId,
          res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
        ]),
        ...unrouted.map((op) => [op.logicalId, res({ physicalId: 'phys-new' })]),
      ]);
      await replayRollback([...collisions, ...unrouted], state, 'Top~Child', ctx, {
        isInterrupted: () => false,
      });
      withPasteDir((dir) => {
        for (const op of [...collisions, ...unrouted]) {
          const message = errors.find((e) => e.logicalId === op.logicalId)?.message;
          expect(message, op.logicalId).toContain(
            'only a rollback of the nested stack itself honours --orphan for this op'
          );
          expect(message, op.logicalId).toContain(
            'Cannot reverse the replacement of a resource whose logical id is not a plain CloudFormation logical id ('
          );
          expect(message, op.logicalId).not.toContain(op.logicalId);
          expectNoCommandBesideDisplay(message!, op.logicalId);
          expect(spansThatRun(message!, dir), op.logicalId).toEqual([]);
        }
      });
    }, 120_000);

    it('inside a nested child revert, a described payload id points at cdkd events (go-to-k/cdkd#3950)', async () => {
      const errors: Array<{ logicalId?: string; message: string }> = [];
      const { ctx } = makeCtx({ create: vi.fn(), delete: vi.fn() });
      ctx.nestedChildRevert = true;
      ctx.recordEvent = (e) => {
        if (e.error?.message) errors.push({ logicalId: e.logicalId, message: e.error.message });
      };
      const ids = ['B', ...PASTE_PAYLOADS.map(({ value }) => value)];
      await replayRollback(
        ids.map((logicalId) => ({
          logicalId,
          changeType: 'UPDATE' as const,
          resourceType: 'AWS::SQS::Queue',
          physicalId: 'phys-new',
          previousState: { ...res({ physicalId: 'phys-old', properties: { a: 1 } }), resourceType: '' },
        })),
        Object.fromEntries(ids.map((id) => [id, res({ physicalId: 'phys-new' })])),
        'S',
        ctx,
        { isInterrupted: () => false }
      );
      const pointer = 'The id is left out of the prose above: it is not a plain CloudFormation logical id — read it from cdkd events.';
      for (const id of ids) {
        const message = errors.find((e) => e.logicalId === id)?.message;
        expect(message, id).toContain("where cdkd rollback --orphan cannot reach it");
        if (id === 'B') {
          expect(message, id).not.toContain(pointer);
        } else {
          expect(message, id).toContain(pointer);
          expect(message, id).not.toContain(id);
          expectNoCommandBesideDisplay(message!, id);
        }
      }
    });

    it('inside a nested child revert, neither refusal offers an --orphan command (go-to-k/cdkd#3845)', async () => {
      const errors: string[] = [];
      const collide = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
      const { ctx } = makeCtx({ create: collide, delete: vi.fn() });
      ctx.nestedChildRevert = true;
      ctx.recordEvent = (e) => {
        if (e.error?.message) errors.push(e.error.message);
      };
      const unroutable: CompletedOperation = {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        previousState: { ...res({ physicalId: 'phys-old', properties: { a: 1 } }), resourceType: '' },
      };
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
        U: res({ physicalId: 'phys-new' }),
      };

      const result = await replayRollback([replacementOp(), unroutable], state, 'S', ctx, {
        isInterrupted: () => false,
      });

      expect(result.failures).toBe(2);
      const collision = errors.find((m) => m.includes('replacement of B ('));
      const unrouted = errors.find((m) => m.includes('replacement of U ('));
      expect(collision).toContain('UpdateReplacePolicy: Retain pins that new resource in place');
      expect(unrouted).toContain('so cdkd will not guess which provider re-creates');
      for (const message of [collision!, unrouted!]) {
        expect(message).not.toMatch(/--orphan (?:B|U|'<id>')/);
        expect(message.split('\n').filter((l) => !l.startsWith('Underlying collision: '))).toHaveLength(1);
        expect(message).not.toContain('To orphan it:');
        expect(message).not.toContain('command below');
        expect(message).toContain(
          'where cdkd rollback --orphan cannot reach it: resolve the cause and re-run the rollback of the top-level stack'
        );
      }
      expect(collision).toContain(
        `Underlying collision: "ResourceConflictException. Re-run with verbose logging for AWS's own message."`
      );
      expect(collision).not.toContain('Queue already exists');
      expect(unrouted).toContain('fix forward with cdkd deploy. This op is reverted inside');
    });

    it('the collision refusal keeps provider text that echoes the id off the prose line (go-to-k/cdkd#3950)', async () => {
      const errors: Array<{ logicalId?: string; message?: string }> = [];
      const create = vi.fn((logicalId: string) => Promise.reject(relayedAwsSdkError(`Queue ${logicalId} already exists`)));
      const { ctx } = makeCtx({ create, delete: vi.fn() });
      ctx.recordEvent = (e) => {
        if (e.error) errors.push({ logicalId: e.logicalId, message: e.error.message });
      };
      const ids = PASTE_PAYLOADS.map(({ value }) => value);
      const state: Record<string, ResourceState> = Object.fromEntries(
        ids.map((id) => [
          id,
          res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
        ])
      );
      await replayRollback(
        ids.map((id) => ({ ...replacementOp(), logicalId: id })),
        state,
        'S',
        ctx,
        { isInterrupted: () => false }
      );
      for (const id of ids) {
        const message = errors.find((e) => e.logicalId === id)?.message;
        expect(message, id).toContain('UpdateReplacePolicy: Retain pins that new resource in place');
        const lines = message!.split('\n');
        expect(lines.find((l) => l.startsWith('Underlying collision: ')), id).toContain(id);
        expect(lines[0], id).not.toContain(id);
        expectNoCommandBesideDisplay(message!, id);
      }
    });

    it('the collision refusal names the pinning policy and the recovery path', async () => {
      const errors: Array<{ logicalId?: string; message?: string }> = [];
      const create = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
      const { ctx } = makeCtx({ create, delete: vi.fn() });
      ctx.recordEvent = (e) => {
        if (e.error) errors.push({ logicalId: e.logicalId, message: e.error.message });
      };
      const ids = ['B', 'Bad Id', ...PASTE_PAYLOADS.map(({ value }) => value)];
      const state: Record<string, ResourceState> = Object.fromEntries(
        ids.map((id) => [
          id,
          res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
        ])
      );

      await replayRollback(
        ids.map((id) => ({ ...replacementOp(), logicalId: id })),
        state,
        'S',
        ctx,
        { isInterrupted: () => false }
      );

      const text = errors.map((e) => e.message ?? '').join('\n');
      expect(text.match(/UpdateReplacePolicy: Retain pins that new resource in place/g)).toHaveLength(
        ids.length
      );
      expect(text).toContain('UpdateReplacePolicy: Retain pins that new resource in place');
      expect(text).toContain('phys-new');
      expect(text).toContain('journal is kept');
      expect(text).toContain('\nTo orphan it: cdkd rollback --orphan B');
      expect(text).not.toContain('`cdkd rollback --orphan');
      expect(text).not.toMatch(/--orphan \S+: one op failure/);
      expect(text).toMatch(/Underlying collision: [^\n]*\nTo orphan it: cdkd rollback --orphan B$/m);
      expect(text).toContain('then re-run cdkd rollback — the');
      expect(text).not.toContain('`cdkd rollback`');
      withPasteDir((dir) => {
        for (const id of ids) {
          const message = errors.find((e) => e.logicalId === id)?.message;
          expect(message, id).toMatch(
            id === 'B'
              ? /^Cannot reverse the replacement of B \(/
              : /^Cannot reverse the replacement of a resource whose logical id is not a plain CloudFormation logical id \(/
          );
          if (id !== 'B') expect(message, id).not.toContain(id);
          if (id === 'B') {
            expect(message).toMatch(/\nTo orphan it: cdkd rollback --orphan B$/);
            expect(message).not.toContain('withheld');
          } else {
            expect(message, id).toMatch(/\nTo orphan it: cdkd rollback --orphan '<id>'$/);
            expect(message, id).toContain(
              'The id is left out of the prose above and of that command: it is not a plain'
            );
          }
          if (id !== 'B') expectNoCommandBesideDisplay(message!, id);
          expect(spansThatRun(message!, dir), id).toEqual([]);
        }
      });
    }, 120_000);

  });

  describe('reverse-replacement-readopt (the old resource is still alive)', () => {
    it('retains the new resource and still re-points state at the old one', async () => {
      const del = vi.fn().mockResolvedValue(undefined);
      const create = vi.fn();
      const { ctx, warns } = makeCtx({ create, delete: del });
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
      };

      const result = await replayRollback([replacementOp(true)], state, 'S', ctx);

      expect(del).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(state.B!.physicalId).toBe('phys-old');
      expect(result.failures).toBe(0);
      expect(result.warnings).toBe(1);
      const readoptWarn = warns.join('\n');
      expect(readoptWarn).toContain('phys-new');
      expect(readoptWarn).toContain('phys-old');
    });

    it('issues no provider lookup at all when the new copy is retained', async () => {
      const warns: string[] = [];
      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn((m: string) => warns.push(m)),
        error: vi.fn(),
        setLevel: vi.fn(),
        child() {
          return this;
        },
      } as unknown as RollbackExecutorContext['logger'];
      const ctx: RollbackExecutorContext = {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: () => {
            throw new Error('No provider available for resource type: AWS::Weird::Thing');
          },
        } as unknown as RollbackExecutorContext['providerRegistry'],
      };
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
      };

      const result = await replayRollback([replacementOp(true)], state, 'S', ctx);

      expect(result.failures).toBe(0);
      expect(state.B!.physicalId).toBe('phys-old');
      expect(warns.join('\n')).toContain('phys-new');
    });

    it('without the policy the new resource is still deleted (a record the ENGINE cannot produce)', async () => {
      // Deliberately unreachable from the engine (readopt implies `Retain` on the new record):
      // models a hand-edited state.
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({ create: vi.fn(), delete: del });
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { a: 2 } }),
      };

      const result = await replayRollback([replacementOp(true)], state, 'S', ctx);

      expect(del).toHaveBeenCalledTimes(1);
      expect(state.B!.physicalId).toBe('phys-old');
      expect(result.warnings).toBe(0);
    });
  });

  describe('the survivor reaches the DURABLE record, not just the terminal', () => {
    type CapturedEvent = {
      eventType: string;
      logicalId?: string;
      physicalId?: string;
      reason?: string;
      provisionedBy?: 'sdk' | 'cc-api';
    };

    /**
     * Survivor and op layers must differ, or a threaded `provisionedBy` cannot be told from a
     * defaulted one.
     */
    const SURVIVOR_LAYER = 'cc-api' as const;
    const OP_LAYER = 'sdk' as const;

    function opWithLayer(oldResourceRetained?: boolean): CompletedOperation {
      return { ...replacementOp(oldResourceRetained), provisionedBy: OP_LAYER };
    }

    function captureEvents(ctx: RollbackExecutorContext): CapturedEvent[] {
      const seen: CapturedEvent[] = [];
      ctx.recordEvent = (e) => {
        seen.push(e as CapturedEvent);
      };
      return seen;
    }

    it('readopt: the success event carries the survivor id and a reason', async () => {
      const { ctx } = makeCtx({ create: vi.fn(), delete: vi.fn() });
      const events = captureEvents(ctx);
      const state: Record<string, ResourceState> = {
        B: res({
          physicalId: 'phys-new',
          properties: { a: 2 },
          updateReplacePolicy: 'Retain',
          provisionedBy: SURVIVOR_LAYER,
        }),
      };

      const result = await replayRollback([opWithLayer(true)], state, 'S', ctx);

      expect(result.warnings).toBe(1);
      const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
      expect(ok).toBeDefined();
      expect(ok!.physicalId).toBe('phys-new');
      expect(ok!.reason).toContain('UpdateReplacePolicy: Retain');
      expect(ok!.reason).toContain('phys-new');
      expect(ok!.reason).toContain('State is restored to the old resource (phys-old)');
      expect(ok!.reason).not.toContain('re-created');
      expect(ok!.provisionedBy).toBe(SURVIVOR_LAYER);
      expect(ok!.provisionedBy).not.toBe(OP_LAYER);
    });

    it('reverse-replacement: the success event carries the survivor id and a reason', async () => {
      const { ctx } = makeCtx({
        create: vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' }),
        delete: vi.fn(),
      });
      const events = captureEvents(ctx);
      const state: Record<string, ResourceState> = {
        B: res({
          physicalId: 'phys-new',
          properties: { a: 2 },
          updateReplacePolicy: 'Retain',
          provisionedBy: SURVIVOR_LAYER,
        }),
      };

      const result = await replayRollback([opWithLayer()], state, 'S', ctx);

      expect(result.warnings).toBe(1);
      const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
      expect(ok).toBeDefined();
      expect(ok!.physicalId).toBe('phys-new');
      expect(ok!.reason).toContain('UpdateReplacePolicy: Retain');
      expect(ok!.reason).toContain('phys-new');
      expect(ok!.reason).toContain('phys-old-2');
      expect(ok!.reason).toContain('State records the re-created old resource (phys-old-2)');
      expect(ok!.reason).not.toContain('restored to');
      expect(ok!.provisionedBy).toBe(SURVIVOR_LAYER);
      expect(ok!.provisionedBy).not.toBe(OP_LAYER);
    });

    it('reverse-replacement WITHOUT retention: neither field is set, layer stays the OP\'s', async () => {
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({
        create: vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' }),
        delete: del,
      });
      const events = captureEvents(ctx);
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { a: 2 }, provisionedBy: SURVIVOR_LAYER }),
      };

      const result = await replayRollback([opWithLayer()], state, 'S', ctx);

      expect(del).toHaveBeenCalledTimes(1);
      expect(result.warnings).toBe(0);
      const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
      expect(ok).toBeDefined();
      expect(ok!.physicalId).toBeUndefined();
      expect(ok!.reason).toBeUndefined();
      expect(ok!.provisionedBy).toBe(OP_LAYER);
    });

    it('reports the OP\'s layer when the survivor record predates provisionedBy', async () => {
      const { ctx } = makeCtx({ create: vi.fn(), delete: vi.fn() });
      const events = captureEvents(ctx);
      const state: Record<string, ResourceState> = {
        B: res({
          physicalId: 'phys-new',
          properties: { a: 2 },
          updateReplacePolicy: 'Retain',
          // provisionedBy deliberately absent.
        }),
      };

      const result = await replayRollback([opWithLayer(true)], state, 'S', ctx);

      expect(result.warnings).toBe(1);
      const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
      expect(ok!.physicalId).toBe('phys-new');
      expect(ok!.provisionedBy).toBe(OP_LAYER);
    });

    it('a delete-new that FAILS publishes the survivor too (same class, pre-existing)', async () => {
      const del = vi.fn().mockRejectedValue(new Error('AccessDenied: cannot delete'));
      const { ctx } = makeCtx({
        create: vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' }),
        delete: del,
      });
      const events = captureEvents(ctx);
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { a: 2 }, provisionedBy: SURVIVOR_LAYER }),
      };

      const result = await replayRollback([opWithLayer()], state, 'S', ctx);

      expect(del).toHaveBeenCalledTimes(1);
      expect(result.warnings).toBe(1);
      const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
      expect(ok!.physicalId).toBe('phys-new');
      expect(ok!.reason).toContain('could not be deleted');
      expect(ok!.reason).toContain('AccessDenied: cannot delete');
      expect(ok!.provisionedBy).toBe(SURVIVOR_LAYER);
      expect(state.B!.physicalId).toBe('phys-old-2');
    });

    it('WITHOUT retention neither field is set — the id would name a DELETED resource', async () => {
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({ create: vi.fn(), delete: del });
      const events = captureEvents(ctx);
      const state: Record<string, ResourceState> = {
        B: res({ physicalId: 'phys-new', properties: { a: 2 }, provisionedBy: SURVIVOR_LAYER }),
      };

      const result = await replayRollback([opWithLayer(true)], state, 'S', ctx);

      expect(del).toHaveBeenCalledTimes(1);
      expect(result.warnings).toBe(0);
      const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
      expect(ok).toBeDefined();
      expect(ok!.physicalId).toBeUndefined();
      expect(ok!.reason).toBeUndefined();
      expect(ok!.provisionedBy).toBe(OP_LAYER);
    });
  });

  describe('the plan preview cannot promise a delete the replay will skip', () => {
    it('flags the retention on both replacement actions and nowhere else', () => {
      const state: Record<string, ResourceState> = {
        Reverse: res({
          physicalId: 'phys-new',
          properties: { a: 2 },
          updateReplacePolicy: 'Retain',
        }),
        Readopt: res({
          physicalId: 'r-new',
          properties: { a: 2 },
          updateReplacePolicy: 'Retain',
        }),
        Created: res({ physicalId: 'c-new', updateReplacePolicy: 'Retain' }),
      };
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Reverse',
          changeType: 'UPDATE',
          resourceType: 'AWS::SQS::Queue',
          physicalId: 'phys-new',
          previousState: res({ physicalId: 'phys-old', properties: { a: 1 } }),
        },
        {
          logicalId: 'Readopt',
          changeType: 'UPDATE',
          resourceType: 'AWS::SQS::Queue',
          physicalId: 'r-new',
          previousState: res({ physicalId: 'r-old', properties: { a: 1 } }),
          oldResourceRetained: true,
        },
        {
          logicalId: 'Created',
          changeType: 'CREATE',
          resourceType: 'AWS::SQS::Queue',
          physicalId: 'c-new',
        },
      ];

      const byId = new Map(planRollback(ops, state).map((i) => [i.op.logicalId, i]));

      expect(byId.get('Reverse')?.action).toBe('reverse-replacement');
      expect(byId.get('Reverse')?.retainsNewResource).toBe(true);
      expect(byId.get('Readopt')?.action).toBe('reverse-replacement-readopt');
      expect(byId.get('Readopt')?.retainsNewResource).toBe(true);
      expect(byId.get('Created')?.action).toBe('delete');
      expect(byId.get('Created')?.retainsNewResource).toBe(false);
    });
  });
});
