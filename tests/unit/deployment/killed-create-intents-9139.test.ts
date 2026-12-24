/**
 * go-to-k/cdkd#9139: a deploy killed while it creates a type that REFUSES a taken name (Kinesis
 * stream, DynamoDB table) left the resource recorded nowhere. Such creates now leave a
 * `create-by-name:` intent in the stack's create-token ledger before they are sent, so the next
 * deploy names the real cause of the collision, a later deploy without the resource warns about
 * it, and the intent never licenses taking the holder back.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const loggerFns = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => loggerFns }));

import { GeneratedNameGuard, type GeneratedNameGuardInput } from '../../../src/deployment/generated-name-guard.js';
import {
  ADOPTING_CREATE_BASE,
  CREATE_BY_NAME_BASE,
  CreateTokenLedger,
  settleUnrecordedCreatesByName,
  recordedAdoptingCreates,
  withCreateTokenLedger,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import { generatedNameFor, withStackScope } from '../../../src/provisioning/resource-name.js';
import { orphanedNameCollisionAdvice } from '../../../src/deployment/deploy-engine/name-collision.js';
import { warnOfUnrecordedCreates } from '../../../src/deployment/deploy-engine/unrecorded-creates.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { CreateTokenLedgerDoc } from '../../../src/state/create-token-ledger.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { ProvisionedBy } from '../../../src/provisioning/provider-registry.js';
import { awsSdkError } from '../_aws-sdk-error.js';

const STREAM = 'AWS::Kinesis::Stream';
const TABLE = 'AWS::DynamoDB::Table';
const QUEUE = 'AWS::SQS::Queue';
const SCOPE = {
  stackName: 'App',
  stackInstanceId: '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  nameGenerations: new Map<string, number>(),
};

function storeOf(initial: CreateTokenLedgerDoc | null = null) {
  let doc = initial === null ? null : (JSON.parse(JSON.stringify(initial)) as CreateTokenLedgerDoc);
  return {
    load: vi.fn(async () => (doc === null ? null : (JSON.parse(JSON.stringify(doc)) as CreateTokenLedgerDoc))),
    save: vi.fn(async (next: CreateTokenLedgerDoc) => {
      doc = JSON.parse(JSON.stringify(next)) as CreateTokenLedgerDoc;
    }),
    current: () => doc,
  };
}

const create = (logicalId: string, resourceType: string, properties: Record<string, unknown> = {}): ResourceChange => ({
  logicalId,
  changeType: 'CREATE',
  resourceType,
  desiredProperties: properties,
});

/** A name-refusing SDK provider: no guard hooks, the import a lookup would use is a spy. */
const refusingProvider = () =>
  ({ create: vi.fn(), update: vi.fn(), delete: vi.fn(), import: vi.fn(async () => null) }) as unknown as ResourceProvider & {
    import: ReturnType<typeof vi.fn>;
  };

function inputOf(
  changes: ResourceChange[],
  provider: ResourceProvider,
  extra: Partial<GeneratedNameGuardInput> & { provisionedBy?: ProvisionedBy } = {}
): GeneratedNameGuardInput {
  return {
    stackName: 'App',
    region: 'us-east-1',
    changes,
    providerFor: () => ({ provider, provisionedBy: extra.provisionedBy ?? 'sdk' }),
    records: {},
    orphans: undefined,
    loadJournal: vi.fn(async () => null),
    loadRetained: vi.fn(async () => null),
    accountInfo: vi.fn(async () => ({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' })),
    timing: { cooldownMs: 0 },
    ...extra,
  };
}

const run = <T>(store: ReturnType<typeof storeOf>, fn: () => Promise<T>): Promise<T> =>
  withCreateTokenLedger(new CreateTokenLedger(store, { stackName: 'App', region: 'us-east-1' }), () =>
    withStackScope(SCOPE, fn)
  );

const nameOf = (type: string, logicalId: string): string =>
  withStackScope(SCOPE, () => generatedNameFor(type, logicalId));

const sentDoc = (sent: CreateTokenLedgerDoc['sent']): CreateTokenLedgerDoc => ({
  ledgerVersion: 1,
  nonce: 'n-1',
  sent,
  stateRecorded: true,
});

describe('which creates record a create-by-name intent', () => {
  it('an unnamed SDK create of a name-refusing type does, without looking anything up', async () => {
    const provider = refusingProvider();
    await run(storeOf(), async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM), create('T', TABLE)], provider));
      expect(guard?.candidate('S')?.name).toBe(nameOf(STREAM, 'S'));
      expect(guard?.candidate('T')?.name).toBe(nameOf(TABLE, 'T'));
      await expect(guard!.verdict('S')).resolves.toEqual({ kind: 'free' });
    });
    expect(provider.import).not.toHaveBeenCalled();
  });

  it.each([
    ['a create that names its resource', [create('S', STREAM, { Name: 'mine' })], 'sdk'],
    ['a create Cloud Control serves', [create('S', STREAM)], 'cc-api'],
    ['a create-token type', [create('F', 'AWS::EFS::FileSystem')], 'sdk'],
    ['a type whose provider rewrites the derived name', [create('R', 'AWS::IAM::Role')], 'sdk'],
    ['a type with no generated-name rule', [create('X', 'AWS::Lambda::Permission')], 'sdk'],
  ] as const)('%s does not', async (_label, changes, provisionedBy) => {
    await run(storeOf(), async () => {
      const guard = GeneratedNameGuard.start(
        inputOf([...changes], refusingProvider(), { provisionedBy: provisionedBy as ProvisionedBy })
      );
      expect(guard).toBeUndefined();
    });
  });

  it('a replacement at a later generation does not: its own refusal names the interrupted attempt', async () => {
    await run(storeOf(), async () => {
      const guard = GeneratedNameGuard.start(
        inputOf([{ ...create('T', TABLE), changeType: 'UPDATE' }], refusingProvider(), {
          replacementGeneration: () => 2,
        })
      );
      expect(guard).toBeUndefined();
    });
  });
});

describe('the intent is written before the create, then settled', () => {
  it('admit resolves only after the create-by-name intent is in the ledger', async () => {
    const store = storeOf();
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider()))!;
      guard.recordPlannedIntents();
      await expect(guard.admit('S', {})).resolves.toEqual({ kind: 'free' });
      expect(store.current()!.sent['S']).toMatchObject({
        base: `${CREATE_BY_NAME_BASE}${STREAM}`,
        token: nameOf(STREAM, 'S'),
      });
      // The intent licenses nothing: it is not an adopting create.
      await expect(recordedAdoptingCreates()).resolves.toEqual(new Map());
    });
  });

  it('a create that returned drops its intent; one whose outcome is unknown keeps it', async () => {
    const store = storeOf();
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(
        inputOf([create('S', STREAM), create('T', TABLE)], refusingProvider())
      )!;
      guard.recordPlannedIntents();
      await guard.admit('S', {});
      await guard.admit('T', {});
      guard.noteSent('S');
      guard.noteReturned('S');
      guard.noteSent('T');
      guard.noteFailed('T', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      await guard.settle();
    });
    expect(Object.keys(store.current()!.sent)).toEqual(['T']);
    expect(store.current()!.sent['T']!.failedAt).toEqual(expect.any(Number));
  });

  it('a name the create resolves from an intrinsic records nothing more and refuses nothing', async () => {
    const store = storeOf();
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(
        inputOf([create('S', STREAM, { Name: { Ref: 'StreamName' } })], refusingProvider())
      );
      // An unresolved name counts as declared: no intent at plan time.
      expect(guard).toBeUndefined();
    });
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider()))!;
      guard.recordPlannedIntents();
      await expect(guard.admit('S', { Name: 'resolved-at-create' })).resolves.toBeUndefined();
    });
  });

  it('a create-by-name intent that cannot be cleared warns of a later warning, never of a license', async () => {
    const store = storeOf();
    const warn = vi.fn();
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider(), { warn }))!;
      guard.recordPlannedIntents();
      await guard.admit('S', {});
      guard.noteSent('S');
      guard.noteReturned('S');
      store.save.mockRejectedValue(new Error('SlowDown'));
      await guard.settle();
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not clear this deploy's settled creates"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('license'));
  });

  it('a ledger that cannot be written warns and still lets the create go', async () => {
    const store = storeOf();
    store.save.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }));
    const warn = vi.fn();
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider(), { warn }))!;
      guard.recordPlannedIntents();
      await expect(guard.admit('S', {})).resolves.toEqual({ kind: 'free' });
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not record its create'));
  });
});

describe("an earlier deploy's unfinished create", () => {
  const earlier = () =>
    sentDoc({
      S: { base: `${CREATE_BY_NAME_BASE}${STREAM}`, token: nameOf(STREAM, 'S'), firstSentAt: 1 },
      Q: { base: `${CREATE_BY_NAME_BASE}${STREAM}`, token: 'another-name', firstSentAt: 1 },
    });

  it('is told apart from this deploy’s own intent, by type and name', async () => {
    await run(storeOf(earlier()), async () => {
      const guard = GeneratedNameGuard.start(
        inputOf([create('S', STREAM), create('Q', STREAM), create('T', TABLE)], refusingProvider())
      )!;
      guard.recordPlannedIntents();
      await guard.admit('T', {});
      await expect(guard.earlierUnfinishedCreate('S')).resolves.toBe(true);
      await expect(guard.earlierUnfinishedCreate('Q')).resolves.toBe(false);
      // T's intent is this deploy's own write, read after the start: it counts for nothing.
      await expect(guard.earlierUnfinishedCreate('T')).resolves.toBe(false);
    });
  });

  it("a re-run that stops before sending the create keeps the earlier intent; its own new one goes", async () => {
    for (const stop of ['unsent', 'rejected'] as const) {
      const store = storeOf(earlier());
      await run(store, async () => {
        const guard = GeneratedNameGuard.start(
          inputOf([create('S', STREAM), create('T', TABLE)], refusingProvider())
        )!;
        guard.recordPlannedIntents();
        await guard.admit('S', {});
        await guard.admit('T', {});
        if (stop === 'rejected') {
          guard.noteSent('S');
          guard.noteFailed('S', Object.assign(new Error('bad'), { $metadata: { httpStatusCode: 400 } }));
        }
        await guard.settle();
      });
      expect(Object.keys(store.current()!.sent).sort()).toEqual(['Q', 'S']);
    }
  });

  it('an unreadable earlier read keeps the entry through an unsent re-run', async () => {
    const store = storeOf(earlier());
    store.load.mockRejectedValueOnce(new Error('SlowDown'));
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider()))!;
      guard.recordPlannedIntents();
      await guard.admit('S', {});
      await guard.settle();
    });
    expect(store.current()!.sent['S']).toBeDefined();
  });

  it('a successful deploy whose template no longer has it warns of it once, then forgets it', async () => {
    const store = storeOf(
      sentDoc({
        S: { base: `${CREATE_BY_NAME_BASE}${STREAM}`, token: 'App-S-abc', firstSentAt: 1 },
        T: { base: `${CREATE_BY_NAME_BASE}${TABLE}`, token: 'App-T-abc', firstSentAt: 1 },
        A: { base: `${ADOPTING_CREATE_BASE}${QUEUE}`, token: 'App-A-abc', firstSentAt: 1 },
      })
    );
    const left: unknown[] = [];
    await run(store, () =>
      settleUnrecordedCreatesByName(
        (id) => id === 'T',
        (l) => left.push(l)
      )
    );
    expect(left).toEqual([{ logicalId: 'S', resourceType: STREAM, name: 'App-S-abc' }]);
    expect(Object.keys(store.current()!.sent).sort()).toEqual(['A', 'T']);
  });

  it('warns before it forgets: a forget that cannot be written still warned', async () => {
    const store = storeOf(
      sentDoc({ T: { base: `${CREATE_BY_NAME_BASE}${TABLE}`, token: 'App-T-abc', firstSentAt: 1 } })
    );
    const order: string[] = [];
    store.save.mockImplementation(async () => {
      order.push('forget');
      throw new Error('SlowDown');
    });
    await run(store, () => settleUnrecordedCreatesByName(() => false, () => order.push('warn')));
    expect(order).toEqual(['warn', 'forget']);
  });

  it("a re-run's unsent create keeps an entry of another kind its own write skipped", async () => {
    const store = storeOf(sentDoc({ S: { base: `${ADOPTING_CREATE_BASE}${QUEUE}`, token: 'App-S-queue', firstSentAt: 1 } }));
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider()))!;
      guard.recordPlannedIntents();
      await guard.admit('S', {});
      await guard.settle();
    });
    expect(store.current()!.sent['S']).toMatchObject({ base: `${ADOPTING_CREATE_BASE}${QUEUE}`, token: 'App-S-queue' });
  });

  it("never drops another entry for the id: an earlier create's token stays beneath it", async () => {
    const store = storeOf(sentDoc({ S: { base: 'cdkd-S-token', token: 'fs-token', firstSentAt: 1 } }));
    await run(store, async () => {
      const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider()))!;
      guard.recordPlannedIntents();
      await guard.admit('S', {});
    });
    expect(store.current()!.sent['S']).toMatchObject({
      base: `${CREATE_BY_NAME_BASE}${STREAM}`,
      earlier: [{ base: 'cdkd-S-token', token: 'fs-token', superseded: true }],
    });
  });

  it('never replaces another name intent for the id', async () => {
    const other = { base: `${CREATE_BY_NAME_BASE}${STREAM}`, token: 'other-name', firstSentAt: 1 };
    for (const entry of [other, { base: 'b', token: 'fs-token', firstSentAt: 2, earlier: [other] }]) {
      const store = storeOf(sentDoc({ S: entry }));
      await run(store, async () => {
        const guard = GeneratedNameGuard.start(inputOf([create('S', STREAM)], refusingProvider()))!;
        guard.recordPlannedIntents();
        await guard.admit('S', {});
      });
      expect(store.current()!.sent['S']).toEqual(entry);
    }
  });
});

describe('which intents a successful deploy warns of', () => {
  const engineWith = (candidates: Record<string, string> = {}) =>
    ({
      logger: { warn: vi.fn() },
      generatedNameGuard: { candidate: (id: string) => (candidates[id] ? { name: candidates[id] } : undefined) },
    }) as never as { logger: { warn: ReturnType<typeof vi.fn> } };
  const intents = () =>
    storeOf(
      sentDoc({
        Gone: { base: `${CREATE_BY_NAME_BASE}${STREAM}`, token: 'App-Gone-abc', firstSentAt: 1 },
        Imported: { base: `${CREATE_BY_NAME_BASE}${TABLE}`, token: 'App-Imported-abc', firstSentAt: 1 },
        Renamed: { base: `${CREATE_BY_NAME_BASE}${TABLE}`, token: 'App-Renamed-abc', firstSentAt: 1 },
        Same: { base: `${CREATE_BY_NAME_BASE}${TABLE}`, token: 'App-Same-abc', firstSentAt: 1 },
      })
    );
  const records = {
    Imported: { physicalId: 'App-Imported-abc', resourceType: TABLE, properties: {} },
    Renamed: { physicalId: 'explicit-name', resourceType: TABLE, properties: {} },
    Same: { physicalId: 'App-Same-abc', resourceType: TABLE, properties: {} },
  };
  const warned = (engine: { logger: { warn: ReturnType<typeof vi.fn> } }) =>
    engine.logger.warn.mock.calls.map((c) => String(c[0]).split(' ')[0]).sort();

  it('names the one no record holds and the one this deploy created under another name, never an import', async () => {
    const store = intents();
    const engine = engineWith();
    await run(store, () => warnOfUnrecordedCreates(engine as never, records as never, (id) => id === 'Renamed'));
    expect(warned(engine)).toEqual(['Gone', 'Renamed']);
    expect(Object.keys(store.current()!.sent).sort()).toEqual(['Imported', 'Same']);
  });

  it('a no-change deploy creates nothing, so only the one no record holds is named', async () => {
    const store = intents();
    const engine = engineWith();
    await run(store, () => warnOfUnrecordedCreates(engine as never, records as never, () => false));
    expect(warned(engine)).toEqual(['Gone']);
  });
});

describe('the collision advice names the cause', () => {
  const registry = {
    getProviderFor: () => ({ provider: { import: vi.fn() }, provisionedBy: 'sdk' }),
    getAllowedUnsupportedProperties: () => [],
  } as unknown as ProviderRegistry;
  const advice = (earlierUnfinishedCreate: boolean): string | undefined =>
    withStackScope(SCOPE, () => {
      const name = generatedNameFor(STREAM, 'S');
      const error = new ProvisioningError(
        `Failed to create Kinesis stream S: Stream ${name} under account already exists.`,
        STREAM,
        'S',
        name,
        awsSdkError(`Stream ${name} under account already exists.`, 'ResourceInUseException')
      );
      return orphanedNameCollisionAdvice(registry, 'CREATE', 'S', error, {}, earlierUnfinishedCreate);
    });

  it('an unfinished earlier deploy of this stack, never a Retain rollback, when the ledger says so', () => {
    const text = advice(true)!;
    expect(text).toContain('an earlier deploy of this stack was about to send this create under that name');
    expect(text).not.toMatch(/Retain/);
    expect(text).toContain('Adopt with: cdkd import App');
    // The intent is written before the send, so the holder may still be another deployment's.
    expect(text).toContain('If that deploy stopped before the create reached AWS, the holder is another resource');
  });

  it('both causes when it cannot tell', () => {
    const text = advice(false)!;
    expect(text).toContain('is one cdkd DERIVED from the logical id');
    expect(text).toContain('DeletionPolicy: Retain');
    expect(text).toContain('never recorded because it was killed before the create returned');
    expect(text).not.toContain('since Retain is what kept it');
  });
});
