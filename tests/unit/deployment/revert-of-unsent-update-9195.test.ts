/**
 * go-to-k/cdkd#9195: `--revert-failed` told the provider that AWS holds the properties a failed
 * update attempted, although they never reached the recorded resource. Every way an update can
 * fail runs here against one fake service, deploy then revert.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import { RESOURCE_NOT_FOUND, type UpdateContext } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { markDeleteStarted } from '../../../src/provisioning/delete-started.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { provisioningSources } from './_refusal-sites.js';
import { callsBeforeRefusal } from './_calls-before-refusal.js';
import { ccUpdateUnsupportedRejection } from '../_cc-unsupported-action.js';
import { rollbackJournalFake, type RollbackJournalFakeShape } from '../_rollback-journal-fake.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: async (operation: () => Promise<unknown>) => {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ThrottlingException') throw error;
      return operation();
    }
  },
}));
vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

type Props = Record<string, unknown>;
const STACK = 'S';
const ID = 'R';
const BEFORE: Props = { Fixed: 'old', Mode: 'a' };
const AFTER: Props = { Fixed: 'new', Mode: 'b' };

/** One service: `Fixed` never changes in place, and an update writes only what differs. */
class FakeService {
  live = new Map<string, Props>([['old-id', { ...BEFORE }]]);
  minted = 0;
  onUpdate: (() => Promise<void> | void) | undefined;
  onCreate: (() => void) | undefined;
  onDelete: (() => void | { outcome: 'skipped'; reason: string }) | undefined;
  afterSelfReplace:
    | ((context: UpdateContext | undefined, created: { physicalId: string }) => Promise<void>)
    | undefined;
  selfReplaces: false | 'create-first' | 'delete-first' = false;

  provider = {
    create: vi.fn(async (_l: string, _t: string, props: Props) => {
      this.onCreate?.();
      const physicalId = `new-${++this.minted}`;
      this.live.set(physicalId, { ...props });
      return { physicalId, attributes: {} };
    }),
    update: vi.fn(
      async (
        logicalId: string,
        physicalId: string,
        type: string,
        desired: Props,
        previous: Props,
        context?: UpdateContext
      ) => {
        if (this.selfReplaces && desired['Fixed'] !== previous['Fixed']) {
          await this.onUpdate?.();
          await context?.beforeReplace?.(this.selfReplaces);
          if (this.selfReplaces === 'delete-first') {
            await this.provider.delete(logicalId, physicalId);
          }
          const created = await this.provider.create(logicalId, type, desired);
          await this.afterSelfReplace?.(context, created);
          return { ...created, wasReplaced: true };
        }
        await this.onUpdate?.();
        if (desired['Fixed'] !== previous['Fixed']) {
          throw new ResourceUpdateNotSupportedError(type, logicalId, 'Fixed cannot change');
        }
        const held = this.live.get(physicalId);
        for (const key of new Set([...Object.keys(desired), ...Object.keys(previous)])) {
          if (desired[key] === previous[key]) continue;
          if (held === undefined) throw new Error('no such thing');
          held[key] = desired[key];
        }
        return { physicalId, wasReplaced: false };
      }
    ),
    delete: vi.fn(async (_l: string, physicalId: string) => {
      const skipped = this.onDelete?.();
      if (skipped !== undefined) return skipped;
      this.live.delete(physicalId);
      return undefined;
    }),
    readCurrentState: vi.fn(async (physicalId: string) =>
      this.live.has(physicalId) ? { ...this.live.get(physicalId) } : RESOURCE_NOT_FOUND
    ),
    getAttribute: vi.fn(),
  };
}

interface Case {
  type?: string;
  replacement?: boolean;
  options?: Record<string, unknown>;
  policy?: 'Retain';
  arrange?: (service: FakeService) => void;
  /** The failure the deploy must reach. */
  says?: RegExp;
}

const fail = (message = 'service refused') => {
  throw new Error(message);
};
const refuse = () => {
  throw Object.assign(new Error('refused by AWS'), { name: 'DependencyViolation' });
};
const RECREATE = {
  recreateTargets: { stackName: STACK, viaCcApi: new Set([ID]), viaSdkProvider: new Set() },
};
/** Every route that deletes the old copy before it creates the new one. */
const DELETE_FIRST: Array<[string, Case]> = [
  ['--replace', { options: { replace: true } }],
  ['a recreate the user asked for', { options: RECREATE }],
  [
    'an ordinary delete-first replacement',
    { type: 'AWS::EC2::VPCGatewayAttachment', replacement: true },
  ],
];

function chainText(error: unknown): string {
  const links: string[] = [];
  for (let at = error; at instanceof Error; at = at.cause) links.push(at.message);
  return links.join('\n');
}

async function failDeploy(
  service: FakeService,
  c: Case
): Promise<{ op: FailedOperation; record: ResourceState }> {
  const type = c.type ?? 'AWS::Glue::SecurityConfiguration';
  const record: ResourceState = {
    physicalId: 'old-id',
    resourceType: type,
    properties: { ...BEFORE },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
  const change = {
    logicalId: ID,
    changeType: 'UPDATE',
    resourceType: type,
    currentProperties: { ...BEFORE },
    desiredProperties: { ...AFTER },
    propertyChanges: Object.keys(AFTER).map((path) => ({
      path,
      oldValue: BEFORE[path],
      newValue: AFTER[path],
      requiresReplacement: path === 'Fixed' && c.replacement === true,
    })),
  } as unknown as ResourceChange;
  const state: StackState = {
    version: 8,
    stackName: STACK,
    region: 'us-east-1',
    resources: { [ID]: record },
    outputs: {},
    lastModified: 1,
  };
  let segments: Array<{ failedOperations?: FailedOperation[] }> = [];
  const backend = {
    ...rollbackJournalFake(),
    getState: vi.fn().mockResolvedValue({ state, etag: 'e0' }),
    saveState: vi.fn().mockResolvedValue('e1'),
    readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'e1' }),
    stackRef: (stack: string) => stack,
    stackInstanceIdForFirstWrite: vi.fn(),
    listStacks: vi.fn().mockResolvedValue([]),
    appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: never) => {
      segments.push(segment);
    }),
    deleteRollbackJournal: vi.fn(),
    popRollbackJournalSegment: vi.fn(async () => {
      segments = segments.slice(0, -1);
      return segments.length;
    }),
    loadRollbackJournal: vi.fn().mockResolvedValue(null),
    purgeRollbackJournalVersions: vi.fn(),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    markRollbackJournalSuperseded: vi.fn(),
  } satisfies RollbackJournalFakeShape;
  const engine = new DeployEngine(
    backend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([[ID]]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as never,
    {
      calculateDiff: vi.fn().mockResolvedValue(new Map([[ID, change]])),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi.fn((changes: Map<string, ResourceChange>, kind: string) =>
        [...changes.values()].filter((x) => x.changeType === kind)
      ),
    } as never,
    {
      getProvider: vi.fn().mockReturnValue(service.provider),
      getProviderFor: vi
        .fn()
        .mockReturnValue({ provider: service.provider, provisionedBy: 'sdk' }),
      ccRouteUnavailableReason: vi.fn(() => undefined),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getCloudControlProvider: vi.fn().mockReturnValue(service.provider),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { concurrency: 1, noRollback: true, ...c.options },
    'us-east-1'
  );
  c.arrange?.(service);
  const failure = await engine
    .deploy(STACK, {
      Resources: {
        [ID]: {
          Type: type,
          Properties: { ...AFTER },
          ...(c.policy !== undefined && { UpdateReplacePolicy: c.policy }),
        },
      },
    })
    .then(
      () => 'the deploy succeeded',
      (error: unknown) => chainText(error)
    );
  expect(failure).toMatch(c.says ?? /service refused|refused by AWS/);
  expect(segments).toHaveLength(1);
  const journal = parseRollbackJournal(
    JSON.stringify({ journalVersion: 1, stackName: STACK, region: 'us-east-1', segments }),
    STACK
  );
  const op = journal.segments[0]!.failedOperations![0]!;
  return { op: op as FailedOperation, record };
}

async function revert(service: FakeService, op: FailedOperation, record: ResourceState) {
  service.onUpdate = service.onCreate = service.onDelete = undefined;
  const resources: Record<string, ResourceState> = { [ID]: structuredClone(record) };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
  const result = await replayFailedOperations(
    [op],
    resources,
    STACK,
    {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: service.provider, provisionedBy: 'sdk' }),
      },
    } as unknown as RollbackExecutorContext,
    {}
  );
  const errors = [...logger.error.mock.calls, ...logger.warn.mock.calls].flat().map(String).join('\n');
  return { result, record: resources[ID]!, errors };
}

/** Awaited helpers read to send no write; `view.update` is the same update under a masking view. */
/** Writes on a branch that returns or throws, or goes on only when AWS found nothing to change. */
const RETURNS_OR_CHANGED_NOTHING = new Set<string>([
  'ReplaceRouteCommand',
  'this.createSecurityGroupIngress',
  'updateSgRuleDescription',
]);
const REVIEWED_READS = new Set<string>([
  'recordedZoneForSwitch',
  'refuseClusterManagedRevert.call',
  'this.lookupIngressRuleId',
  'this.resolveHostedZoneId',
  'additionalStorageVolumeChanges',
  'args.callerAccountId',
  'guardKeylessReplicationRestart.call',
  'listRules',
  'replaceRemedy',
  'this.confirmRecordedSchedule',
  'this.describeClusterOrUndefined',
  'this.describeDBInstance(physicalId).then',
  'this.liveKeyMatches',
  'this.prepareSubnetProperties',
  'this.readLiveAllowedFirstAuthFactors',
  'this.refuseForeignRoute',
  'this.securityGroupsToSend',
  'unchanged',
  'unchangedBehindSecretReference',
  'view.update',
  'liveControllerIsCodeDeploy',
  'planSchemaAgainstPool.call',
]);

const UNSENT: Array<[string, Case]> = [
  ['the provider refuses the update, no --replace', { says: /Fixed cannot change/ }],
  [
    'Cloud Control has no update, and the kept-old create fails',
    {
      policy: 'Retain',
      arrange: (s) => {
        s.onUpdate = () => {
          throw ccUpdateUnsupportedRejection('AWS::Glue::SecurityConfiguration', ID, 'old-id');
        };
        s.onCreate = () => fail();
      },
    },
  ],
  [
    '--replace is refused for a stateful type',
    { type: 'AWS::DynamoDB::Table', options: { replace: true }, says: /stateful/i },
  ],
  [
    '--replace, and the create fails with the old copy retained',
    { options: { replace: true }, policy: 'Retain', arrange: (s) => (s.onCreate = () => fail()) },
  ],
  [
    'an ordinary replacement whose create fails',
    { replacement: true, arrange: (s) => (s.onCreate = () => fail()) },
  ],
  [
    'an ordinary replacement whose create fails with the old copy retained',
    { replacement: true, policy: 'Retain', arrange: (s) => (s.onCreate = () => fail()) },
  ],
  [
    'a replacement inside update() whose create fails',
    {
      arrange: (s) => {
        s.selfReplaces = 'create-first';
        s.onCreate = () => fail();
      },
    },
  ],
  ...DELETE_FIRST.map(([route, c]): [string, Case] => [
    `${route}, and AWS refuses the old copy's delete`,
    { ...c, arrange: (s) => (s.onDelete = refuse) },
  ]),
];

describe('--revert-failed after an update that never reached the recorded resource (#9195)', () => {
  let service: FakeService;
  beforeEach(() => {
    service = new FakeService();
  });

  it.each(UNSENT)('%s: AWS and the record stay at the pre-deploy values', async (_label, c) => {
    const { op, record } = await failDeploy(service, c);
    expect(service.live.get('old-id')).toEqual(BEFORE);
    expect(service.provider.delete.mock.calls.length).toBe(service.onDelete === undefined ? 0 : 1);
    service.selfReplaces = false;
    const after = await revert(service, op, record);
    expect(after.result.failures).toBe(0);
    expect(after.record.physicalId).toBe('old-id');
    expect(after.record.properties).toEqual(BEFORE);
    expect(service.live).toEqual(new Map([['old-id', BEFORE]]));
    const [, , , desired, previous] = service.provider.update.mock.calls.at(-1)!;
    expect(previous).toEqual(desired);
  });

  describe.each(DELETE_FIRST)('%s, and the delete of the old copy fails without proof', (_l, c) => {
    it('gone: the revert creates it again', async () => {
      const { op, record } = await failDeploy(service, {
        ...c,
        arrange: (s) => {
          s.onDelete = () => {
            s.live.clear();
            fail();
          };
        },
      });
      const after = await revert(service, op, record);
      expect(after.result.failures).toBe(0);
      expect([...service.live.values()]).toEqual([BEFORE]);
      expect(after.record.physicalId).toBe([...service.live.keys()][0]);
    });

    it.each([
      ['stripped', () => fail()],
      ['stripped, then refused by name', () => {
        throw markDeleteStarted(Object.assign(new Error('refused by AWS'), { name: 'DependencyViolation' }));
      }],
      ['a refused read, perhaps after AWS accepted the delete', () => {
        throw Object.assign(new Error('refused by AWS'), { name: 'AccessDeniedException' });
      }],
      ['perhaps still deleting', () => {
        throw Object.assign(new Error('refused by AWS'), { name: 'ResourceInUseException' });
      }],
    ])('%s: the revert says so and keeps the entry', async (_label, end) => {
      const { op, record } = await failDeploy(service, {
        ...c,
        arrange: (s) => {
          s.onDelete = () => {
            delete s.live.get('old-id')!['Mode'];
            end();
          };
        },
      });
      const sent = service.provider.update.mock.calls.length;
      const after = await revert(service, op, record);
      expect(after.result.failures).toBe(1);
      expect(after.result.remainingFailedOps ?? [op]).toHaveLength(1);
      expect(after.errors).toMatch(/drift --revert/);
      expect(service.provider.update.mock.calls.length).toBe(sent);
      expect(after.record.properties).toEqual(BEFORE);
    });
  });

  it('a skipped delete proves nothing either', async () => {
    const { op } = await failDeploy(service, {
      options: { replace: true },
      says: /no address/,
      arrange: (s) => (s.onDelete = () => ({ outcome: 'skipped', reason: 'no address' })),
    });
    expect(op.replacementAttempt).toBe('old-delete-sent');
  });

  it('a create-first replacement inside update() that fails while it deletes the old copy', async () => {
    const { op } = await failDeploy(service, {
      arrange: (s) => {
        s.selfReplaces = 'create-first';
        s.afterSelfReplace = async (context, created) => {
          await context?.beforeOldDelete?.(created);
          fail();
        };
      },
    });
    expect(op.replacementAttempt).toBe('old-delete-sent');
  });

  it('the automatic rollback keeps the entry of a copy our own delete removed', async () => {
    const { op, record } = await failDeploy(service, {
      options: { replace: true, noRollback: false },
      arrange: (s) => {
        s.onDelete = () => {
          s.live.clear();
          fail();
        };
      },
    });
    const after = await revert(service, op, record);
    expect(after.result.failures).toBe(0);
    expect([...service.live.values()]).toEqual([BEFORE]);
  });

  it('a copy that is gone although no delete was sent was deleted outside cdkd', async () => {
    const { op, record } = await failDeploy(service, {
      replacement: true,
      arrange: (s) => (s.onCreate = () => fail()),
    });
    service.live.clear();
    const after = await revert(service, op, record);
    expect(after.result.deletedOutsideOps).toHaveLength(1);
    expect(service.live.size).toBe(0);
  });

  it.each(['old-untouched', 'old-delete-sent'] as const)(
    '%s, and a later segment moved the record to another copy: the old id is not asked',
    async (replacementAttempt) => {
      const { op, record } = await failDeploy(service, {
        replacement: true,
        arrange: (s) => (s.onCreate = () => fail()),
      });
      service.live = new Map([['moved-id', { ...BEFORE }]]);
      const after = await revert(
        service,
        { ...op, replacementAttempt },
        { ...record, physicalId: 'moved-id' }
      );
      expect(after.result.failures).toBe(0);
      expect(service.live).toEqual(new Map([['moved-id', BEFORE]]));
    }
  );

  it('an entry that names the new copy keeps what that copy was sent', async () => {
    const { op, record } = await failDeploy(service, {
      replacement: true,
      arrange: (s) => (s.onCreate = () => fail()),
    });
    service.live = new Map([['new-1', { ...BEFORE, Mode: 'b' }]]);
    const attemptedProperties = { ...BEFORE, Mode: 'b' };
    await revert(
      service,
      { ...op, physicalId: 'new-1', attemptedProperties },
      { ...record, physicalId: 'new-1' }
    );
    expect(service.live.get('new-1')).toEqual(BEFORE);
  });

  it.each([
    [
      'a write that failed part-way',
      (s: FakeService) => {
        s.onUpdate = () => {
          s.live.get('old-id')!['Mode'] = 'b';
          fail();
        };
      },
    ],
    [
      'a refusal on a re-send, after an attempt that wrote',
      (s: FakeService) => {
        let sent = 0;
        s.onUpdate = () => {
          if (sent++ > 0) return;
          s.live.get('old-id')!['Mode'] = 'b';
          throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
        };
      },
      { says: /Fixed cannot change/ },
    ],
    [
      'the same re-send under --replace, whose old copy AWS then keeps',
      (s: FakeService) => {
        let sent = 0;
        s.onUpdate = () => {
          if (sent++ > 0) return;
          s.live.get('old-id')!['Mode'] = 'b';
          throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
        };
        s.onDelete = refuse;
      },
      { options: { replace: true } },
    ],
    [
      'a replacement inside update() on a re-send, after an attempt that wrote',
      (s: FakeService) => {
        let sent = 0;
        s.selfReplaces = 'create-first';
        s.onUpdate = () => {
          if (sent++ > 0) return;
          s.live.get('old-id')!['Mode'] = 'b';
          throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
        };
        s.onCreate = () => fail();
      },
    ],
    [
      'a delete-first replacement inside update()',
      (s: FakeService) => {
        s.selfReplaces = 'delete-first';
        s.onCreate = () => fail();
      },
    ],
  ] as Array<[string, (s: FakeService) => void, Case?]>)('%s: the journal keeps what was attempted', async (_label, arrange, c) => {
    const { op } = await failDeploy(service, { ...c, arrange });
    expect(op.attemptedProperties).toEqual(AFTER);
    expect(op.replacementAttempt).toBeUndefined();
  });
});

describe('the journal field', () => {
  const journal = (replacementAttempt: unknown) =>
    JSON.stringify({
      journalVersion: 1,
      stackName: STACK,
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          operations: [],
          failedOperations: [
            { logicalId: ID, changeType: 'UPDATE', resourceType: 'A::B::C', replacementAttempt },
          ],
        },
      ],
    });
  it.each(['old-untouched', 'old-delete-sent'])('accepts %s', (value) => {
    expect(() => parseRollbackJournal(journal(value), STACK)).not.toThrow();
  });
  it.each([true, 'other', null])('refuses %s', (value) => {
    expect(() => parseRollbackJournal(journal(value), STACK)).toThrow(/replacementAttempt/);
  });
});

describe('every place that throws the refusal (#9195)', () => {
  it('sends nothing before it, since a first refusal is journaled as an update never sent', () => {
    const found = callsBeforeRefusal(provisioningSources());
    expect(found.sites).toBeGreaterThan(80);
    const helper = (call: string) => call.slice(call.indexOf(': ') + 2);
    const reviewed = (call: string) =>
      REVIEWED_READS.has(helper(call)) || RETURNS_OR_CHANGED_NOTHING.has(helper(call));
    expect(found.calls.filter((call) => !reviewed(call))).toEqual([]);
    const seen = new Set(found.calls.map(helper));
    expect([...REVIEWED_READS].filter((name) => !seen.has(name))).toEqual([]);
  }, CONTENDED_CASE_TIMEOUT_MS);

  it('sees a write before a refusal', () => {
    const source = `async function update() {
      await Promise.all([client.send(new GetThingCommand({})), client.send(new PutThingCommand({}))]);
      throw new ResourceUpdateNotSupportedError('T', 'L', 'no');
    }`;
    expect(callsBeforeRefusal(new Map([['x.ts', source]])).calls).toEqual(['x.ts#update: PutThingCommand']);
  });
});

it("an SDK update whose fallback sent the old copy's delete no longer rules out its own removal", () => {
  const run = new ReplacementRunState();
  run.sdkUpdates.add(ID);
  expect(run.updateAttemptFields(ID)).toEqual({ updatedViaSdk: true });
  run.noteOldDeleteSent(ID);
  expect(run.updateAttemptFields(ID)).toEqual({});
});

it('a delete-first replacement that removed the old copy has its own field', () => {
  const run = new ReplacementRunState();
  run.noteReplacementAttempt(ID);
  run.noteOldDeleteSent(ID);
  expect(run.updateAttemptFields(ID)).toEqual({ replacementAttempt: 'old-delete-sent' });
  run.oldDeletedBeforeCreate.add(ID);
  expect(run.updateAttemptFields(ID)).toEqual({});
});
