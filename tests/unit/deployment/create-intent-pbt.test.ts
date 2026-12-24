/**
 * Property twin of specs/tla/create-intent/CdkdCreateIntent.tla (go-to-k/cdkd#9139): a deploy is
 * killed at any point of a name-refusing create, re-runs may stop before sending it (Rerun), then
 * the same template, one without the resource, or a destroy runs. NoSilentLeak
 * (CdkdCreateIntent.tla:98): a resource AWS holds that no record names is named to the user.
 * CauseNamed (CdkdCreateIntent.tla:100): a collision over it names the killed deploy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';

const loggerFns = vi.hoisted(() => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): unknown => fns };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => loggerFns }));

import { GeneratedNameGuard, type GeneratedNameGuardInput } from '../../../src/deployment/generated-name-guard.js';
import {
  CreateTokenLedger,
  settleUnrecordedCreatesByName,
  withCreateTokenLedger,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import {
  ledgerOnlyCreatesKeepRecord,
  namedAtStart,
} from '../../../src/cli/commands/destroy-runner/ledger-only-creates.js';
import type { CreateTokenLedgerDoc } from '../../../src/state/create-token-ledger.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';

const TYPE = 'AWS::Kinesis::Stream';
const SCOPE = { stackName: 'App', stackInstanceId: '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', nameGenerations: new Map<string, number>() };
const change: ResourceChange = { logicalId: 'S', changeType: 'CREATE', resourceType: TYPE, desiredProperties: {} };

type KillAt = 'beforeSend' | 'afterSend' | 'afterReturn';
type NextRun = 'same' | 'without' | 'destroy';

class Store {
  doc: CreateTokenLedgerDoc | null = null;
  load = async (): Promise<CreateTokenLedgerDoc | null> => (this.doc === null ? null : structuredClone(this.doc));
  save = async (next: CreateTokenLedgerDoc): Promise<void> => {
    this.doc = structuredClone(next);
  };
}

const input = (): GeneratedNameGuardInput => ({
  stackName: 'App',
  region: 'us-east-1',
  changes: [change],
  providerFor: () => ({ provider: { create: vi.fn(), update: vi.fn(), delete: vi.fn() } as unknown as ResourceProvider, provisionedBy: 'sdk' }),
  records: {},
  orphans: undefined,
  loadJournal: async () => null,
  loadRetained: async () => null,
  accountInfo: async () => ({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
  timing: { cooldownMs: 0 },
});

const inRun = <T>(store: Store, fn: () => Promise<T>): Promise<T> =>
  withCreateTokenLedger(new CreateTokenLedger(store, { stackName: 'App', region: 'us-east-1' }), () =>
    withStackScope(SCOPE, fn)
  );

/** The killed deploy: what AWS and the record hold once it is gone. */
async function killedDeploy(store: Store, killAt: KillAt): Promise<{ aws: boolean; recorded: boolean }> {
  return inRun(store, async () => {
    const guard = GeneratedNameGuard.start(input())!;
    guard.recordPlannedIntents();
    await guard.admit('S', {});
    if (killAt === 'beforeSend') return { aws: false, recorded: false };
    guard.noteSent('S');
    if (killAt === 'afterSend') return { aws: true, recorded: false };
    guard.noteReturned('S');
    await guard.settle();
    return { aws: true, recorded: true };
  });
}

/** Rerun: the same template again, stopping before its create is sent. */
async function failedRerun(store: Store): Promise<void> {
  await inRun(store, async () => {
    const guard = GeneratedNameGuard.start(input())!;
    guard.recordPlannedIntents();
    await guard.admit('S', {});
    await guard.settle();
  });
}

async function nextRun(store: Store, next: NextRun, recorded: boolean): Promise<{ told: boolean; causeNamed: boolean }> {
  if (next === 'same') {
    return inRun(store, async () => {
      const guard = GeneratedNameGuard.start(input())!;
      const causeNamed = await guard.earlierUnfinishedCreate('S');
      return { told: true, causeNamed };
    });
  }
  if (next === 'without') {
    let told = false;
    await inRun(store, () =>
      settleUnrecordedCreatesByName(
        (id) => recorded && id === 'S',
        (l) => (told ||= l.logicalId === 'S')
      )
    );
    return { told, causeNamed: true };
  }
  const warns: string[] = [];
  await ledgerOnlyCreatesKeepRecord({
    ctx: {
      stateBackend: {
        loadCreateTokenLedger: async () => store.load(),
        saveCreateTokenLedger: async (_s: string, _r: string, d: CreateTokenLedgerDoc) => store.save(d),
      },
    },
    stackName: 'App',
    region: 'us-east-1',
    named: namedAtStart({ resources: (recorded ? { S: { physicalId: 'x', resourceType: TYPE } } : {}) as never }, { segments: [] }),
    providerFor: () => ({}) as never,
    isInterrupted: () => false,
    recordedBefore: async () => new Set(),
    logger: { info: vi.fn(), debug: vi.fn(), warn: (m: string) => warns.push(m) },
    result: { deletedCount: 0, skippedCount: 0 } as never,
  });
  return { told: warns.some((w) => w.includes('S (AWS::Kinesis::Stream)')), causeNamed: true };
}

describe('CdkdCreateIntent twin (go-to-k/cdkd#9139)', () => {
  it('NoSilentLeak and CauseNamed hold for every kill point and next run', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<KillAt>('beforeSend', 'afterSend', 'afterReturn'),
        fc.constantFrom<NextRun>('same', 'without', 'destroy'),
        fc.nat({ max: 2 }),
        async (killAt, next, reruns) => {
          const store = new Store();
          const { aws, recorded } = await killedDeploy(store, killAt);
          if (!recorded) for (let i = 0; i < reruns; i++) await failedRerun(store);
          // A collision happens only when the killed run's resource is in AWS and unrecorded.
          const effective: NextRun = next === 'same' && (!aws || recorded) ? 'without' : next;
          const { told, causeNamed } = await nextRun(store, effective, recorded);
          if (aws && !recorded) expect(told).toBe(true);
          if (effective === 'same') expect(causeNamed).toBe(true);
        }
      ),
      { numRuns: 60 }
    );
  });
});
