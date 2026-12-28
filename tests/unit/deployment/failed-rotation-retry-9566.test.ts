/**
 * go-to-k/cdkd#9566: a deploy that rotates an access key fails after the secret that stores it was
 * updated. The rollback keeps the new key and the secret, and the next deploy, which it names as
 * the way forward, must go through.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import { readAtKeyRegion } from '../_state-read-double.js';
import { getLogger } from '../../../src/utils/logger.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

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
const setupMock = vi.hoisted(() => vi.fn());
const registry = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../../src/cli/commands/state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/state.js')>()),
  setupStateBackend: (...args: unknown[]) => setupMock(...args),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/provider-registry.js')>()),
  ProviderRegistry: vi.fn(() => registry.current),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const TOP = 'failed-rotation-stack';
const CHILD = 'Parent~Child';
const TOPIC = 'AWS::SNS::Topic';
const REGION = 'us-east-1';
const USER = 'AWS::IAM::User';
const KEY = 'AWS::IAM::AccessKey';
const SECRET = 'AWS::SecretsManager::Secret';
const SECRET_READ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

const named = (name: string, message: string): Error => Object.assign(new Error(message), { name });


const QUEUE = 'AWS::SQS::Queue';

describe('the deploy after a failed access key rotation (go-to-k/cdkd#9566)', () => {
  let state: StackState;
  let journal: { segments: unknown[] } | null;
  let made: number;
  let secretWrites: string[];
  let STACK: string;
  let topicUpdates: number;
  let interruptAt: 'the held key is saved' | 'another revert runs' | undefined;
  let interrupts: number;
  let bodies: StackState[];

  beforeEach(() => {
    STACK = TOP;
    topicUpdates = 0;
    interruptAt = undefined;
    interrupts = 0;
    bodies = [];
    state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: {},
      outputs: {},
      lastModified: 0,
    };
    journal = null;
    made = 0;
    secretWrites = [];
  });

  const interrupt = (): void => {
    interruptAt = undefined;
    interrupts++;
    process.emit('SIGINT');
  };
  const provider = {
    create: async (id: string, type: string, props: Record<string, unknown>) => {
      if (type === QUEUE) throw named('InvalidAttributeValue', 'the queue was refused');
      if (type === KEY) {
        const key = `AKIANEWEXAMPLE${++made}`;
        return {
          physicalId: key,
          attributes: { SecretAccessKey: `plaintext-of-${key}`, Id: key },
          noEchoAttributeNames: ['SecretAccessKey'],
        };
      }
      if (type === SECRET) secretWrites.push(String(props['SecretString']));
      return { physicalId: type === USER ? String(props['UserName']) : `arn:${id}`, attributes: {} };
    },
    update: async (
      _id: string,
      physicalId: string,
      type: string,
      props: Record<string, unknown>
    ) => {
      if (type === SECRET) secretWrites.push(String(props['SecretString']));
      if (type === TOPIC && props['DisplayName'] === 'v1') {
        topicUpdates++;
        if (interruptAt === 'another revert runs') interrupt();
      }
      return { physicalId, wasReplaced: false };
    },
    delete: async () => undefined,
    getAttribute: async () => undefined,
    readHeldKey: async () => ({ UserName: 'ci-user' }),
  };

  const locks = {
    acquireLockWithRetry: async () => true,
    releaseLock: async () => undefined,
  };
  const providers = {
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    getCloudControlProvider: () => provider,
    getRegisteredTypes: () => [],
    validateResourceTypes: () => undefined,
    validateResourceProperties: () => undefined,
    ccRouteUnavailableReason: () => undefined,
    setCustomResourceResponseBucket: () => undefined,
  };
  registry.current = providers;
  const index = {
    updateForStack: async () => undefined,
    prefetch: async () => undefined,
    lookup: async () => null,
    loadCount: 1,
    patchEntry: async () => undefined,
    removeStack: async () => ({ ok: true, heldIn: [] }),
  };
  const backend = {
    prefix: 'cdkd',
    getRegistryMarker: async () => null,
    claimRegistryMarker: async () => 'claimed',
    lockUnderPrefix: async () => false,
    listTopLevelPrefixes: async () => [],
    recordUnderPrefix: async () => 'absent',
    listRawKeys: async () => [],
    stackRef: (s: string, r: string) => `${s} (${r})`,
    loadCreateTokenLedger: async () => null,
    saveCreateTokenLedger: async () => undefined,
    readOwnStateWrite: async () => ({ kind: 'foreign' }),
    ...rollbackJournalFake({
      setRollbackJournalFailedOperations: async () => undefined,
      appendRollbackJournalSegment: async (_stack, _region, segment) => {
        journal ??= { segments: [] };
        journal.segments.push(structuredClone(segment));
      },
      deleteRollbackJournal: async () => {
        journal = null;
        return true;
      },
      loadRollbackJournal: async () =>
        journal === null
          ? null
          : ({ journalVersion: 1, stackName: STACK, region: REGION, ...structuredClone(journal) } as RollbackJournal),
      markRollbackJournalSuperseded: async () => undefined,
      popRollbackJournalSegment: async () => 0,
    }),
    deleteState: async () => undefined,
    getState: async () => readAtKeyRegion(structuredClone(state), REGION),
    saveState: async (_s: string, _r: string, next: StackState) => {
      state = structuredClone(next);
      bodies.push(state);
      const holds = (next.supersededResources ?? []).some((h) => h.heldForCredentialReaders);
      if (holds && interruptAt === 'the held key is saved') interrupt();
      return 'e';
    },
    purgeRollbackJournalVersions: async () => undefined,
    rollbackJournalReadAbsent: () => false,
    warmConnections: async () => undefined,
    listStacks: async () => [{ stackName: STACK, region: REGION }],
  };

  const deploy = async (
    serial: number,
    withQueue: boolean,
    topic?: string,
    noRollback = false
  ): Promise<string | undefined> => {
    const engine = new DeployEngine(
      backend as never,
      locks as never,
      new DagBuilder(),
      new DiffCalculator(),
      providers as never,
      { dryRun: false, ...(noRollback && { noRollback }) } as never,
      REGION,
      index as never
    );
    const template = {
      Resources: {
        User: { Type: USER, Properties: { UserName: 'ci-user' } },
        Key: { Type: KEY, Properties: { UserName: { Ref: 'User' }, Serial: serial } },
        Secret: { Type: SECRET, Properties: { Name: 'k', SecretString: SECRET_READ } },
        ...(topic !== undefined && {
          Topic: { Type: TOPIC, Properties: { DisplayName: topic }, DependsOn: ['Secret'] },
        }),
        ...(withQueue && {
          Queue: {
            Type: QUEUE,
            Properties: { QueueName: 'q' },
            DependsOn: ['Secret', ...(topic === undefined ? [] : ['Topic'])],
          },
        }),
      },
    };
    return await engine.deploy(STACK, template as never).then(
      () => undefined,
      (error: unknown) => {
        const messages: string[] = [];
        for (let e = error; e instanceof Error; e = e.cause) messages.push(e.message);
        return messages.join(' <- ');
      }
    );
  };

  for (const [name, serial, keys] of [
    ['the same Serial finishes the rotation without another key', 2, 2],
    ['a further Serial rotates again', 3, 3],
  ] as const) {
    it(name, async () => {
      expect(await deploy(1, false)).toBeUndefined();
      expect(await deploy(2, true)).toContain('the queue was refused');
      expect(state.resources['Key']?.physicalId).toBe('AKIANEWEXAMPLE2');

      expect(await deploy(serial, false)).toBeUndefined();
      expect(state.resources['Key']?.physicalId).toBe(`AKIANEWEXAMPLE${keys}`);
      expect(secretWrites).toEqual(
        Array.from({ length: keys }, (_, i) => `plaintext-of-AKIANEWEXAMPLE${i + 1}`)
      );
      expect(state.resources['Secret']).not.toHaveProperty('unsettledProperties');
      expect(JSON.stringify(state)).not.toContain('plaintext-of-');
    });
  }

  const rollback = async (): Promise<unknown> => {
    setupMock.mockResolvedValue({
      stateBackend: backend,
      lockManager: locks,
      awsClients: {},
      region: REGION,
      bucket: 'b',
      prefix: 'cdkd',
      exportIndexStore: index,
      dispose: vi.fn(),
    });
    return await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).then(
      () => undefined,
      (error: unknown) => error
    );
  };
  const nestedRevert = async (): Promise<unknown> => {
    const segment = journal!.segments.at(-1) as { runId?: string; reason: string };
    segment.runId = 'run-1';
    segment.reason = 'nested-pending-parent';
    return await revertNestedChildFromJournal({
      ctx: {
        stateBackend: backend,
        lockManager: locks,
        providerRegistry: providers,
        parentStackName: 'Parent',
        parentRegion: REGION,
        accountId: '1',
        awsClients: {},
        stateBucket: 'b',
        exportIndexStore: index,
      } as never,
      logicalId: 'Child',
      childStackName: STACK,
      region: REGION,
      run: { runId: 'run-1', settled: new Map(), journaled: true, warnings: 0 },
      logger: getLogger() as never,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
  };

  // The refusal of Secret runs ahead of the other reverts, so only the first point stops before it.
  for (const kind of ['the automatic rollback', 'cdkd rollback', 'a nested stack'] as const) {
    for (const at of ['the held key is saved', 'another revert runs'] as const) {
      for (const between of ['nothing', 'another cdkd rollback'] as const) {
        it(`${kind}, Ctrl-C while ${at}, then ${between}, then the same Serial`, async () => {
          if (kind === 'a nested stack') STACK = CHILD;
          expect(await deploy(1, false, 'v1')).toBeUndefined();
          bodies = [];
          if (kind === 'the automatic rollback') interruptAt = at;
          expect(await deploy(2, true, 'v2', kind !== 'the automatic rollback')).toContain(
            'the queue was refused'
          );
          if (kind !== 'the automatic rollback') {
            interruptAt = at;
            const run = kind === 'cdkd rollback' ? rollback : nestedRevert;
            expect(await run()).toBeDefined();
          }
          expect(interrupts).toBe(1);
          // A nested stack's revert runs to its end.
          expect(topicUpdates).toBe(at === 'another revert runs' || kind === 'a nested stack' ? 1 : 0);
          expect(state.resources['Secret']).not.toHaveProperty('unsettledProperties');

          if (between !== 'nothing') {
            await rollback();
            expect(topicUpdates).toBeGreaterThan(0);
            expect(state.resources['Secret']).not.toHaveProperty('unsettledProperties');
          }

          expect(await deploy(2, false, 'v2')).toBeUndefined();
          expect(state.resources['Key']?.physicalId).toBe('AKIANEWEXAMPLE2');
          expect(secretWrites).toEqual([
            'plaintext-of-AKIANEWEXAMPLE1',
            'plaintext-of-AKIANEWEXAMPLE2',
          ]);
          expect(JSON.stringify(state)).not.toContain('plaintext-of-');
        });
      }
    }
  }
});
