import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7627 (after #7619): a destroy-then-create replacement deletes
 * the old resource and only then calls the replacement's `create()`, so a
 * template `create()` refuses before its first AWS call left NO resource. Each
 * arm runs the provider's `refuseCreate` before the delete; this drives every
 * arm per provider with a template its `create()` refuses, and asserts the
 * refusal surfaces and the old resource's `delete` is never called. Which
 * providers must implement `refuseCreate` at all is the wire harness's fence
 * (`refuseCreateMismatch` in `tests/unit/provisioning/sdk-wire-harness.ts`);
 * the cases here are the refusals that fence reaches, one per provider.
 */

const stubLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => stubLogger,
};
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => stubLogger,
  Logger: class {},
  LogLevel: { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 },
}));
// What runs before the refusal on the update-not-supported fallback and reads
// AWS or the template: neither decides the refusal under test.
vi.mock('../../../src/deployment/deploy-engine/replacement.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/deployment/deploy-engine/replacement.js')>()),
  checkedReplacementNameChange: vi.fn(async () => undefined),
}));
// The final snapshot each arm takes before its delete (go-to-k/cdkd#7632:
// the read-side pre-flight runs before it), observed, still the real one.
const snapshotTaken = vi.hoisted(() => vi.fn());
vi.mock('../../../src/deployment/deploy-engine/replacement/delete-context.js', async (orig) => {
  const actual =
    await orig<typeof import('../../../src/deployment/deploy-engine/replacement/delete-context.js')>();
  return {
    ...actual,
    prepareFinalSnapshotForDelete: (...args: Parameters<typeof actual.prepareFinalSnapshotForDelete>) => {
      snapshotTaken(args[1]);
      return actual.prepareFinalSnapshotForDelete(...args);
    },
  };
});
vi.mock('../../../src/deployment/noecho-delete-reresolution.js', () => ({
  noEchoDeleteValuesFromResolved: vi.fn(async () => undefined),
}));
vi.mock('../../../src/deployment/restore-source-identity.js', () => ({
  verifyRestoreSourceIdentity: vi.fn(async () => undefined),
}));

import { REFUSE_CREATE_CASES } from './replacement-refuse-create-cases-7627.js';
import { recreateDestroyThenCreate } from '../../../src/deployment/deploy-engine/update-replace/recreate.js';
import { replaceDeleteFirstAndRecreate } from '../../../src/deployment/deploy-engine/replacement/delete-first.js';
import { replaceFallbackFor } from '../../../src/deployment/deploy-engine/update-in-place/replace-fallback.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { SecretsRunState } from '../../../src/deployment/deploy-engine/masking.js';
import { getCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import { isLogMuted } from '../../../src/utils/log-mute.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const LOGICAL_ID = 'Res';

/**
 * The engine's generic retry: single-shot unless a test retries once. An arm
 * wraps its read-side pre-flight (go-to-k/cdkd#7632) and its create in it.
 */
const engineRetry = vi.fn((operation: () => Promise<unknown>, ..._rest: unknown[]) => operation());

function engineFor(provider: ResourceProvider) {
  const secretsRun = new SecretsRunState();
  const withRetry = engineRetry;
  const registry = {
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' as const }),
  };
  const deps = {
    userInterrupted: () => false,
    stackRegion: 'us-east-1',
    options: { forceStatefulRecreation: true },
    logger: stubLogger,
    secretsRun: () => secretsRun,
    providerRegistry: () => registry,
    withRetry,
  };
  const engine = {
    stackRegion: 'us-east-1',
    options: { forceStatefulRecreation: true },
    logger: stubLogger,
    secretsRun,
    noEchoRun: { noEchoConditions: undefined },
    replacementRun: new ReplacementRunState(),
    replacementDeps: () => deps,
    providerRegistry: registry,
    withRetry,
  };
  return { deps, engine, withRetry };
}

/** Each destroy-then-create arm, run to its refusal. */
const ARMS: Record<
  string,
  (args: {
    provider: ResourceProvider;
    oldDeleteProvider: ResourceProvider;
    resourceType: string;
    record: ResourceState;
    props: Record<string, unknown>;
    /** The resolved-secret bag the arm binds for the replacement. */
    secrets?: Map<string, string>;
    /** The old record's type, when the replacement changes it (default: `resourceType`). */
    oldResourceType?: string;
  }) => Promise<unknown>
> = {
  '--recreate-via-sdk-provider': ({
    provider,
    oldDeleteProvider,
    resourceType,
    record,
    props,
    secrets = new Map(),
    oldResourceType = resourceType,
  }) =>
    recreateDestroyThenCreate(engineFor(provider).engine as never, {
      currentResource: record,
      equalIdIsSameResource: true,
      logicalId: LOGICAL_ID,
      noEchoDeleteValues: undefined,
      oldDeleteProvider,
      oldDeleteRoute: { provider: oldDeleteProvider, provisionedBy: 'sdk' },
      oldResourceType,
      replaceDecision: { provider, provisionedBy: 'sdk' },
      replaceProps: props,
      replaceProvider: provider,
      resolvedProps: props,
      resourceType,
      stackName: 'MyStack',
      updateReplacePolicy: undefined,
      updateSecrets: secrets,
      recreateViaCcApi: false,
    } as never),
  'the delete-first arm': ({
    provider,
    oldDeleteProvider,
    resourceType,
    record,
    props,
    secrets = new Map(),
    oldResourceType = resourceType,
  }) =>
    replaceDeleteFirstAndRecreate(
      new ReplacementRunState(),
      engineFor(provider).deps as never,
      LOGICAL_ID,
      resourceType,
      oldResourceType,
      record,
      oldDeleteProvider,
      provider,
      props,
      secrets,
      undefined,
      'sdk'
    ),
  'the update-not-supported fallback': ({
    provider,
    resourceType,
    record,
    props,
    secrets = new Map(),
  }) => {
    const { engine } = engineFor(provider);
    return replaceFallbackFor(engine as never, {
      currentProps: record.properties,
      currentResource: record,
      logicalId: LOGICAL_ID,
      replaceOptIn: false,
      resolvedProps: props,
      resourceType,
      stackName: 'MyStack',
      stateResources: {},
      template: undefined,
      updateDecision: { provider, provisionedBy: 'sdk' },
      updateError: new Error('update not supported'),
      updateProvider: provider,
      updateReplacePolicy: undefined,
      updateSecrets: secrets,
    } as never);
  },
};

describe('a destroy-then-create replacement refuses the create before the delete (#7627)', () => {
  let oldDelete: ReturnType<typeof vi.fn>;
  let oldDeleteProvider: ResourceProvider;

  beforeEach(() => {
    engineRetry.mockClear();
    engineRetry.mockImplementation((operation) => operation());
    snapshotTaken.mockClear();
    oldDelete = vi.fn().mockResolvedValue(undefined);
    oldDeleteProvider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: oldDelete,
    } as unknown as ResourceProvider;
  });

  const rows = REFUSE_CREATE_CASES.flatMap((c) =>
    Object.keys(ARMS).map((arm) => ({ ...c, arm }))
  );

  it.each(rows)('$resourceType ($why), $arm: refused, never deleted', async (c) => {
    const provider = c.provider();
    const deleteSpy = vi.spyOn(provider, 'delete').mockResolvedValue(undefined as never);
    const record = {
      physicalId: c.physicalId ?? 'old-id',
      resourceType: c.resourceType,
      properties: c.recordProps ?? {},
      attributes: {},
    } as unknown as ResourceState;
    const error = await ARMS[c.arm]!({
      provider,
      oldDeleteProvider,
      resourceType: c.resourceType,
      record,
      props: structuredClone(c.refused),
      ...(c.secrets !== undefined && { secrets: c.secrets }),
    }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(c.says);
    // A refusal over a resolved secret names paths only, never the value.
    for (const value of c.secrets?.keys() ?? []) {
      expect((error as Error).message).not.toContain(value);
    }
    expect(oldDelete).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  // The control: with a pre-flight that passes, each arm does reach the
  // delete, so a case above passing is the refusal's doing.
  it.each(Object.keys(ARMS))('%s: a template the pre-flight accepts reaches the delete', async (arm) => {
    // It runs in the create's resolved-secret scope (a custom resource's
    // resolved-secret refusal reads that bag).
    const scopes: unknown[] = [];
    const refuseCreate = vi.fn(() => {
      scopes.push(getCurrentResourceSecrets());
    });
    const provider = {
      refuseCreate,
      create: vi.fn().mockRejectedValue(new Error('stop after the delete')),
      update: vi.fn(),
      delete: oldDelete,
    } as unknown as ResourceProvider;
    const record = {
      physicalId: 'old-id',
      resourceType: 'AWS::SQS::Queue',
      properties: {},
      attributes: {},
    } as unknown as ResourceState;
    // A marker bag per arm: the pre-flight must see THIS arm's bag, not a
    // fresh Map the arm built in its place.
    const secrets = new Map<string, string>([[`marker-${arm}`, 'ref']]);
    await ARMS[arm]!({
      provider,
      oldDeleteProvider: provider,
      resourceType: 'AWS::SQS::Queue',
      record,
      props: {},
      secrets,
    }).catch(() => undefined);
    expect(refuseCreate).toHaveBeenCalledTimes(1);
    expect(scopes[0]).toBe(secrets);
    expect(oldDelete).toHaveBeenCalled();
  });

  // go-to-k/cdkd#7632: a refusal create() makes after an AWS read is awaited
  // through `refuseCreateAfterReads` before the delete, in the same scope,
  // muted, with the copy about to be deleted handed over.
  it.each(Object.keys(ARMS))(
    '%s: a read-side refusal (refuseCreateAfterReads) is awaited before the delete',
    async (arm) => {
      const order: string[] = [];
      const refusal = new Error('another owner holds the name (#7632)');
      const provider = {
        refuseCreate: vi.fn(() => {
          order.push('refuseCreate');
        }),
        refuseCreateAfterReads: vi.fn(async () => {
          // Rejects only after a turn, as a real read does.
          await Promise.resolve();
          order.push('refuseCreateAfterReads');
          throw refusal;
        }),
        create: vi.fn(),
        update: vi.fn(),
        delete: oldDelete,
      } as unknown as ResourceProvider;
      const record = {
        physicalId: 'old-id',
        resourceType: 'AWS::IAM::Policy',
        properties: { PolicyName: 'pol', Roles: ['r1'] },
        attributes: {},
      } as unknown as ResourceState;
      const error = await ARMS[arm]!({
        provider,
        oldDeleteProvider: provider,
        resourceType: 'AWS::IAM::Policy',
        record,
        props: { PolicyName: 'pol', Roles: ['r1'] },
      }).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBe(refusal);
      expect(order).toEqual(['refuseCreate', 'refuseCreateAfterReads']);
      expect(oldDelete).not.toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
    }
  );

  it.each(Object.keys(ARMS))(
    '%s: a read-side pre-flight that passes runs muted in the scope, then the delete',
    async (arm) => {
      const seen: Array<{ scope: unknown; muted: boolean; context: unknown }> = [];
      const refuseCreateAfterReads = vi.fn(async (...args: unknown[]) => {
        await Promise.resolve();
        seen.push({ scope: getCurrentResourceSecrets(), muted: isLogMuted(), context: args[3] });
      });
      const provider = {
        refuseCreate: vi.fn(),
        refuseCreateAfterReads,
        create: vi.fn().mockRejectedValue(new Error('stop after the delete')),
        update: vi.fn(),
        delete: oldDelete,
      } as unknown as ResourceProvider;
      const record = {
        physicalId: 'old-id',
        resourceType: 'AWS::IAM::Policy',
        properties: { PolicyName: 'pol', Roles: ['r1'] },
        attributes: {},
      } as unknown as ResourceState;
      const secrets = new Map<string, string>([[`marker-${arm}`, 'ref']]);
      await ARMS[arm]!({
        provider,
        oldDeleteProvider: provider,
        resourceType: 'AWS::IAM::Policy',
        record,
        props: { PolicyName: 'pol', Roles: ['r2'] },
        secrets,
      }).catch(() => undefined);
      expect(refuseCreateAfterReads).toHaveBeenCalledTimes(1);
      expect(seen[0]!.scope).toBe(secrets);
      expect(seen[0]!.muted).toBe(true);
      expect(seen[0]!.context).toMatchObject({
        replacedPhysicalId: 'old-id',
        replacedResourceType: 'AWS::IAM::Policy',
        replacedProperties: { PolicyName: 'pol', Roles: ['r1'] },
      });
      expect(oldDelete).toHaveBeenCalled();
      // The mute ends with the hook: the arm's own lines print.
      expect(isLogMuted()).toBe(false);
    }
  );

  // The read-side pre-flight precedes the final snapshot too
  // (`UpdateReplacePolicy: Snapshot`): a refused replacement takes none.
  it.each(Object.keys(ARMS))(
    '%s: a read-side refusal takes no final snapshot; one that passes does',
    async (arm) => {
      for (const refuses of [true, false]) {
        snapshotTaken.mockClear();
        const provider = {
          refuseCreate: vi.fn(),
          refuseCreateAfterReads: vi.fn(async () => {
            await Promise.resolve();
            if (refuses) throw new Error('another owner holds the name (#7632)');
          }),
          create: vi.fn().mockRejectedValue(new Error('stop after the delete')),
          update: vi.fn(),
          delete: oldDelete,
        } as unknown as ResourceProvider;
        const record = {
          physicalId: 'old-id',
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'pol', Roles: ['r1'] },
          attributes: {},
        } as unknown as ResourceState;
        await ARMS[arm]!({
          provider,
          oldDeleteProvider: provider,
          resourceType: 'AWS::IAM::Policy',
          record,
          props: { PolicyName: 'pol', Roles: ['r1'] },
        }).catch(() => undefined);
        if (refuses) expect(snapshotTaken).not.toHaveBeenCalled();
        else expect(snapshotTaken).toHaveBeenCalledWith(LOGICAL_ID);
      }
    }
  );

  // A transient failure on one of the pre-flight's reads is retried by the
  // engine's own retry, as the create's would be, before the delete; the
  // retry is not the create's user-only-interrupt one (the old copy is still
  // in place).
  it.each(Object.keys(ARMS))(
    '%s: the read-side pre-flight runs in the engine retry, before the delete',
    async (arm) => {
      engineRetry.mockImplementation(async (operation) => {
        try {
          return await operation();
        } catch {
          return await operation();
        }
      });
      const order: string[] = [];
      let attempts = 0;
      const provider = {
        refuseCreate: vi.fn(),
        refuseCreateAfterReads: vi.fn(async () => {
          await Promise.resolve();
          attempts += 1;
          order.push(`preR ${attempts}`);
          if (attempts === 1) throw new Error('Rate exceeded');
        }),
        create: vi.fn().mockRejectedValue(new Error('stop after the delete')),
        update: vi.fn(),
        delete: vi.fn(async () => {
          order.push('delete');
        }),
      } as unknown as ResourceProvider;
      const record = {
        physicalId: 'old-id',
        resourceType: 'AWS::IAM::Policy',
        properties: { PolicyName: 'pol', Roles: ['r1'] },
        attributes: {},
      } as unknown as ResourceState;
      await ARMS[arm]!({
        provider,
        oldDeleteProvider: provider,
        resourceType: 'AWS::IAM::Policy',
        record,
        props: { PolicyName: 'pol', Roles: ['r1'] },
      }).catch(() => undefined);
      expect(order).toEqual(['preR 1', 'preR 2', 'delete']);
      expect(engineRetry.mock.calls[0]!.slice(1)).toEqual([
        LOGICAL_ID,
        undefined,
        undefined,
        provider,
      ]);
    }
  );

  // `replacedCopy`: a replacement that changes the resource's Type hands the
  // hook the old copy's id, its OLD type and its properties in that type's
  // shape, so an inline policy moving from AWS::IAM::RolePolicy to
  // AWS::IAM::Policy under the same name is still recognised as this stack's.
  it.each(['--recreate-via-sdk-provider', 'the delete-first arm'])(
    '%s: a Type change hands the hook the replaced copy with its own type',
    async (arm) => {
      const refuseCreateAfterReads = vi.fn(async () => undefined);
      const provider = {
        refuseCreate: vi.fn(),
        refuseCreateAfterReads,
        create: vi.fn().mockRejectedValue(new Error('stop after the delete')),
        update: vi.fn(),
        delete: oldDelete,
      } as unknown as ResourceProvider;
      const record = {
        physicalId: 'old-id',
        resourceType: 'AWS::IAM::RolePolicy',
        properties: { PolicyName: 'pol', RoleName: 'r1' },
        attributes: {},
      } as unknown as ResourceState;
      await ARMS[arm]!({
        provider,
        oldDeleteProvider: provider,
        resourceType: 'AWS::IAM::Policy',
        oldResourceType: 'AWS::IAM::RolePolicy',
        record,
        props: { PolicyName: 'pol', Roles: ['r1'] },
      }).catch(() => undefined);
      expect(refuseCreateAfterReads).toHaveBeenCalledTimes(1);
      const context = (refuseCreateAfterReads.mock.calls[0] as unknown[])[3] as Record<
        string,
        unknown
      >;
      expect(context).toMatchObject({
        replacedPhysicalId: 'old-id',
        replacedResourceType: 'AWS::IAM::RolePolicy',
        replacedProperties: { PolicyName: 'pol', RoleName: 'r1' },
      });
    }
  );

  it('names each case once', () => {
    const names = REFUSE_CREATE_CASES.map((c) => `${c.resourceType} ${c.why}`);
    expect(new Set(names).size).toBe(names.length);
  });
});
