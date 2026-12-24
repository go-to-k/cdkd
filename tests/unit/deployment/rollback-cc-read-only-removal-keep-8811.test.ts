/**
 * go-to-k/cdkd#8811, the rollback direction of #8797: a revert through Cloud
 * Control toward a record WITHOUT a top-level block whose read-only member
 * AWS holds would send `remove /<Block>`, which Cloud Control refuses
 * (`readOnlyProperties [...] cannot be updated`), failing the rollback. An
 * unmeasured such removal the forward plan check refuses on the record's
 * observed model is kept on the replay instead, as the other refused removals
 * are, and warned in the plan check's words.
 *
 * Driven over #8797's population (every (type, top-level property) of the
 * read-only snapshot with a member outside an array): the replay keeps a
 * removal by proof exactly when the forward plan check refuses it by proof.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  classifyCcRemovals,
  keepLiveCcRemovals,
  keepRecordedCcRemovals,
  maskChanges,
  readOnlyProofReadback,
  refuseKeptPlaintextSecrets,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
  topLevelRequiredDecides,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { provenReadOnlyRemovalRefusal } from '../../../src/provisioning/cc-read-only-removal-proof.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const DOMAIN = 'AWS::OpenSearchService::Domain';
const BASE = { DomainName: 'h', EngineVersion: 'OpenSearch_2.19' };
const OPTIONS = { RolesKey: 'GroupId' };
const APPLICATION_ARN = 'arn:aws:sso::111111111111:application/i/apl-1';
const OBSERVED_OPTIONS = { RolesKey: 'GroupId', IdentityCenterApplicationARN: APPLICATION_ARN };
/** The forward record's read model, holding the read-only application ARN. */
const PROVEN = { observedProperties: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS } };
/** No proof: the read model lacks the ARN. */
const UNPROVEN = { observedProperties: { ...BASE, IdentityCenterOptions: OPTIONS } };

function res(
  type: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId: 'p',
    resourceType: type,
    provisionedBy: 'cc-api',
    properties,
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

/** Reads made before the revert was sent. One after it looks for what the failed deploy left (go-to-k/cdkd#9067). */
const readsBeforeUpdate = (run: { readCurrentState: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> }): number => {
  const sent = run.update.mock.invocationCallOrder[0] ?? Infinity;
  return run.readCurrentState.mock.invocationCallOrder.filter((order) => order < sent).length;
};

async function runArm(
  arm: 'revert' | 'revert-failed',
  opts: {
    restored: Record<string, unknown>;
    current: Record<string, unknown>;
    currentExtra?: Partial<ResourceState>;
    restoredExtra?: Partial<ResourceState>;
    attempted?: Record<string, unknown>;
    /** `'gone'`: the read answers RESOURCE_NOT_FOUND. */
    live?: Record<string, unknown> | null | 'gone';
    route?: 'cc-api' | 'sdk';
    captureObservedState?: boolean;
    /** The failed deploy's own secret bag for `R` (`logOnlyNeedlesFor`). */
    deployBag?: Map<string, string>;
    failures?: number;
    /** The read-back throws this instead of answering. */
    liveThrows?: Error;
    /** The automatic rollback's own unsettled names for `R` (`previousFromRecord`). */
    ownUnsettled?: string[];
    /** The provider is a real `CloudControlProvider` instance (its methods mocked). */
    ccInstance?: boolean;
  }
) {
  const update = vi.fn().mockResolvedValue({ physicalId: 'p' });
  const readCurrentState = vi.fn(async () => {
    if (opts.liveThrows !== undefined) throw opts.liveThrows;
    if (opts.live === 'gone') return RESOURCE_NOT_FOUND;
    return opts.live === null ? null : { ...(opts.live ?? BASE) };
  });
  const warn = vi.fn();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    ...(opts.captureObservedState !== undefined && { captureObservedState: opts.captureObservedState }),
    ...(opts.deployBag !== undefined && {
      logOnlyNeedlesFor: (id: string) => (id === 'R' ? opts.deployBag : undefined),
    }),
    logger,
    providerRegistry: {
      getProviderFor: () => ({
        provider: opts.ccInstance
          ? Object.assign(Object.create(CloudControlProvider.prototype) as object, { update, readCurrentState })
          : { update, readCurrentState },
        provisionedBy: opts.route ?? 'cc-api',
      }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const op = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: DOMAIN,
    physicalId: 'p',
    provisionedBy: opts.route ?? 'cc-api',
    previousState: res(DOMAIN, opts.restored, opts.restoredExtra),
    ...(opts.attempted !== undefined && { attemptedProperties: opts.attempted }),
  };
  const state: Record<string, ResourceState> = {
    R: res(DOMAIN, opts.current, opts.currentExtra),
  };
  const outcome =
    arm === 'revert'
      ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
      : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx, {
          ...(opts.ownUnsettled !== undefined && {
            previousFromRecord: new Map([
              ['R', { names: new Set(opts.ownUnsettled), items: new Map(), lateSuccess: false }],
            ]),
          }),
        });
  expect(outcome.failures).toBe(opts.failures ?? 0);
  return {
    update,
    errors: (logger.error as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n'),
    infos: (logger.info as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n'),
    readCurrentState,
    record: state['R'],
    warned: warn.mock.calls.map((c) => String(c[0])).join('\n'),
  };
}

describe('completed op revert through Cloud Control (#8811)', () => {
  it('keeps a proven read-only block removal: sent, recorded, warned in the plan check words', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: PROVEN,
    });
    expect(run.update).toHaveBeenCalledTimes(1);
    expect(run.update.mock.calls[0]![3]['IdentityCenterOptions']).toEqual(OPTIONS);
    expect(run.record?.properties?.['IdentityCenterOptions']).toEqual(OPTIONS);
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    expect(run.warned).toContain(
      'Cloud Control would also remove the read-only IdentityCenterOptions.IdentityCenterApplicationARN AWS holds'
    );
    expect(run.warned).toContain('a Cloud Control deploy of a template without IdentityCenterOptions is refused');
    expect(run.warned).toContain('keep IdentityCenterOptions in the template');
    // Names schema paths only, never a value.
    expect(run.warned).not.toContain(APPLICATION_ARN);
    expect(run.warned).not.toContain('RolesKey');
  });

  it('proves the block from AWS when the forward record holds no read model (a deploy captures it last)', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      restoredExtra: { observedProperties: { ...BASE } },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      captureObservedState: false,
    });
    expect(run.readCurrentState).toHaveBeenCalledTimes(1);
    expect(run.update.mock.calls[0]![3]['IdentityCenterOptions']).toEqual(OPTIONS);
    expect(run.record?.properties?.['IdentityCenterOptions']).toEqual(OPTIONS);
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    expect(run.warned).not.toContain(APPLICATION_ARN);
    expect(run.warned).toContain(
      "is refused, before any AWS call while the record holds AWS's read-back of it, else by Cloud Control"
    );
    // A read-back is never copied into the record's read model (plaintext).
    expect(Object.hasOwn(run.record?.observedProperties ?? {}, 'IdentityCenterOptions')).toBe(false);
  });

  it('the observed refresh after the revert makes the next deploy refuse at plan', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      restoredExtra: { observedProperties: { ...BASE } },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
    });
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    expect(forwardRefuses(run.record!, 'IdentityCenterOptions')).toBe(true);
  });

  it('a read-back proof supersedes the #8171 omission warning on the same key', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: { observedProperties: { ...BASE } },
      restoredExtra: { observedProperties: { ...BASE } },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      captureObservedState: false,
    });
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    expect(run.warned).not.toContain('go-to-k/cdkd#8171');
  });

  it('a secret-marked block is never read back: warned as a secret', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: {
        noEchoLeaves: [['IdentityCenterOptions', 'RolesKey']],
      },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      captureObservedState: false,
    });
    expect(run.readCurrentState).not.toHaveBeenCalled();
    expect(run.warned).toContain('Its value is a secret reference or masked');
    expect(run.warned).toContain('IdentityCenterOptions may hold read-only members');
    expect(run.warned).not.toContain('AWS cannot apply the removal');
  });

  it.each([
    ['answers nothing', { live: null }, 'the provider returned no model'],
    ['answers an empty model', { live: {} }, 'the provider returned no model'],
    ['throws', { liveThrows: new Error('Throttling: rate exceeded for kept-secret-ttl') }, 'Throttling: rate exceeded'],
  ])('a forward record without a read model and a read-back that %s: refused before the update, with the cause', async (_label, read, cause) => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      captureObservedState: false,
      deployBag: new Map([['kept-secret-ttl', '{{resolve:secretsmanager:x:SecretString:k::}}']]),
      failures: 1,
      ...read,
    });
    expect(run.update).not.toHaveBeenCalled();
    expect(`${run.errors}\n${run.warned}`).toContain('Rollback refused for R');
    expect(`${run.errors}\n${run.warned}`).toContain('the revert removes IdentityCenterOptions, which holds read-only members');
    expect(`${run.errors}\n${run.warned}`).toContain(cause);
    expect(`${run.errors}\n${run.warned}`).toContain('keep IdentityCenterOptions in the template and deploy again');
    expect(`${run.errors}\n${run.warned}\n${run.infos}`).not.toContain('kept-secret-ttl');
    expect(run.infos).not.toContain('Restoring R');
  });

  it('a proven forward record is not read back', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: PROVEN,
      captureObservedState: false,
    });
    expect(run.readCurrentState).not.toHaveBeenCalled();
  });

  it("refuses a read-back-kept block the op's full masker changes, before announcing the revert", async () => {
    const value = 'kept-secret-ttl';
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: { RolesKey: value } },
      live: { ...BASE, IdentityCenterOptions: { RolesKey: value, IdentityCenterApplicationARN: APPLICATION_ARN } },
      deployBag: new Map([[value, '{{resolve:secretsmanager:x:SecretString:k::}}']]),
      failures: 1,
    });
    expect(run.update).not.toHaveBeenCalled();
    expect(`${run.errors}\n${run.warned}`).toContain('the value kept for IdentityCenterOptions is a secret');
    expect(`${run.errors}\n${run.warned}\n${run.infos}`).not.toContain(value);
    expect(run.infos).not.toContain('Restoring R');
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('names a read-back-kept block for the full masker, which refuses a secret one', () => {
    const readbackHeld: string[] = [];
    const warned: string[] = [];
    const restored = keepRecordedCcRemovals({
      logicalId: 'R',
      resourceType: DOMAIN,
      restored: res(DOMAIN, { ...BASE }),
      current: res(DOMAIN, { ...BASE, IdentityCenterOptions: OPTIONS }),
      warn: (m) => warned.push(m),
      viaCloudControl: true,
      readOnlyProof: { candidates: ['IdentityCenterOptions'], readback: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS } },
      readbackHeld,
    });
    expect(readbackHeld).toEqual(['IdentityCenterOptions']);
    expect(restored.properties?.['IdentityCenterOptions']).toEqual(OPTIONS);
    const full = (text: string) => text.replaceAll('GroupId', '***');
    expect(() => refuseKeptPlaintextSecrets(restored.properties, readbackHeld, full, 'R')).toThrow(
      /the value kept for IdentityCenterOptions is a secret/
    );
    // A block the forward record proves is not a read-back keep.
    const fromRecord: string[] = [];
    keepRecordedCcRemovals({
      logicalId: 'R',
      resourceType: DOMAIN,
      restored: res(DOMAIN, { ...BASE }),
      current: res(DOMAIN, { ...BASE, IdentityCenterOptions: OPTIONS }, PROVEN),
      warn: () => undefined,
      viaCloudControl: true,
      readbackHeld: fromRecord,
    });
    expect(fromRecord).toEqual([]);
  });

  it('no read model is copied: without the observed refresh the warning says Cloud Control refuses', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: PROVEN,
      restoredExtra: { observedProperties: { ...BASE } },
      captureObservedState: false,
    });
    expect(run.readCurrentState).not.toHaveBeenCalled();
    expect(run.record?.observedProperties).toEqual({ ...BASE });
    expect(run.warned).toContain('else by Cloud Control');
  });

  it('a secrecy marker on the record keeps a proven block out of the record', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: {
        ...PROVEN,
        noEchoLeaves: [['IdentityCenterOptions', 'RolesKey']],
      },
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(run.warned).toContain('Its value is a secret reference or masked');
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('without the proof the removal is reverted as recorded (the forward plan check sends it too)', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: UNPROVEN,
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'IdentityCenterOptions')).toBe(false);
    expect(Object.hasOwn(run.record?.properties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('an SDK route is handed the previous properties: nothing kept', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: PROVEN,
      route: 'sdk',
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'IdentityCenterOptions')).toBe(false);
    expect(run.warned).not.toContain('kept, not removed');
  });
});

describe('failed op revert through Cloud Control (#8811)', () => {
  it('proves a block only the attempted bag holds from the readback: kept from AWS, warned', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE } },
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
    });
    expect(run.readCurrentState).toHaveBeenCalledTimes(1);
    expect(run.update.mock.calls[0]![3]['IdentityCenterOptions']).toEqual(OBSERVED_OPTIONS);
    expect(run.record?.properties?.['IdentityCenterOptions']).toEqual(OBSERVED_OPTIONS);
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    expect(run.warned).toContain('read-only IdentityCenterOptions.IdentityCenterApplicationARN');
    expect(run.warned).not.toContain(APPLICATION_ARN);
  });

  it('a block the failed update never landed is not kept: read back once, removed as sent', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE } },
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      live: { ...BASE },
    });
    expect(readsBeforeUpdate(run)).toBe(1);
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'IdentityCenterOptions')).toBe(false);
    expect(Object.hasOwn(run.record?.properties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(run.warned).not.toContain('kept, not removed');
  });

  it.each([
    ['a masked leaf', { RolesKey: '***' }],
  ])('an attempted block holding %s is never read into the record', async (_label, options) => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE } },
      attempted: { ...BASE, IdentityCenterOptions: options },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(Object.hasOwn(run.record?.observedProperties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(run.warned).toContain('Its value is a secret reference or masked');
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('an attempted block holding a dynamic reference is never read into the record', async () => {
    const readCurrentState = vi.fn(async () => ({ ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS }));
    const warned: string[] = [];
    const out = await keepLiveCcRemovals(
      { readCurrentState } as unknown as ResourceProvider,
      { logicalId: 'R', resourceType: DOMAIN, revertVia: 'cc-api' },
      'p',
      res(DOMAIN, { ...BASE }),
      {
        removedFrom: {
          ...BASE,
          IdentityCenterOptions: { RolesKey: '{{resolve:ssm:/p}}' },
        },
        current: res(DOMAIN, { ...BASE }, { observedProperties: { ...BASE } }),
        warn: (m) => warned.push(m),
      }
    );
    expect(Object.hasOwn(out.properties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(warned.join('\n')).toContain('Its value is a secret reference or masked');
    expect(warned.join('\n')).not.toContain('kept, not removed');
  });

  it('the readback proof supersedes a #8171 omission warning on the same key', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: { observedProperties: { ...BASE } },
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
    });
    expect(run.readCurrentState).toHaveBeenCalledTimes(1);
    expect(run.record?.properties?.['IdentityCenterOptions']).toEqual(OBSERVED_OPTIONS);
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    expect(run.warned).not.toContain('go-to-k/cdkd#8171');
  });

  it('an attempted block of read-only members only sends no remove: never read back', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE } },
      attempted: { ...BASE, IdentityCenterOptions: { IdentityCenterApplicationARN: APPLICATION_ARN } },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
    });
    expect(readsBeforeUpdate(run)).toBe(0);
    expect(run.warned).not.toContain('IdentityCenterOptions');
  });

  it.each([
    ['answers nothing', { live: null }, 'the provider returned no model'],
    ['answers an empty model', { live: {} }, 'the provider returned no model'],
    ['throws', { liveThrows: new Error('Throttling: rate exceeded') }, 'Throttling: rate exceeded'],
  ])('a read-back that %s refuses the revert before the update, with the cause', async (_label, read, cause) => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE } },
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      failures: 1,
      ...read,
    });
    expect(run.readCurrentState).toHaveBeenCalled();
    expect(run.update).not.toHaveBeenCalled();
    expect(`${run.errors}\n${run.warned}`).toContain('Rollback refused for R');
    expect(`${run.errors}\n${run.warned}`).toContain(cause);
    expect(`${run.errors}\n${run.warned}`).not.toContain('RolesKey');
  });

  it('the automatic rollback keeps a block its own update added and left unsettled (previousFromRecord)', async () => {
    // The record is the pre-failure bag; the attempted bag is dropped, so
    // only the unsettled name says the update added IdentityCenterOptions.
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE }, unsettledProperties: ['IdentityCenterOptions'] },
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      ownUnsettled: ['IdentityCenterOptions'],
      // A real Cloud Control provider: the converged-removal refusal runs, and
      // passes a block the keep put back on the sent side.
      ccInstance: true,
    });
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    const calls = run.update.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call[3]['IdentityCenterOptions']).toEqual(OBSERVED_OPTIONS);
    // Another unsettled name of this run is no candidate unless it holds read-only members.
    const other = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE }, unsettledProperties: ['IdentityCenterOptions'] },
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      live: { ...BASE, IdentityCenterOptions: { RolesKey: 'GroupId' } },
      ownUnsettled: ['IdentityCenterOptions'],
    });
    expect(other.warned).not.toContain('IdentityCenterOptions is kept, not removed');
  });

  it('a resource gone from AWS is not refused for its read-only block: its own not-found path decides', async () => {
    // The completed-op arm: a not-found answer proves nothing and is never refused.
    const proof = await readOnlyProofReadback(
      { readCurrentState: async () => RESOURCE_NOT_FOUND } as unknown as ResourceProvider,
      { logicalId: 'R', resourceType: DOMAIN },
      'p',
      res(DOMAIN, { ...BASE }),
      ['IdentityCenterOptions']
    );
    expect(proof).toBeUndefined();
    for (const arm of ['revert', 'revert-failed'] as const) {
      const run = await runArm(arm, {
        restored: { ...BASE },
        current: arm === 'revert' ? { ...BASE, IdentityCenterOptions: OPTIONS } : { ...BASE },
        currentExtra: arm === 'revert' ? {} : { observedProperties: { ...BASE } },
        ...(arm === 'revert' ? { captureObservedState: false } : { attempted: { ...BASE, IdentityCenterOptions: OPTIONS } }),
        live: 'gone',
        
      });
      // The update is sent, so its own not-found error surfaces.
      expect(run.update).toHaveBeenCalled();
      expect(`${run.errors}\n${run.warned}`).not.toContain('which holds read-only members');
    }
  });

  it('the automatic rollback never reads a block its attempted bag held as a secret into the record', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE }, unsettledProperties: ['IdentityCenterOptions'] },
      attempted: {
        ...BASE,
        IdentityCenterOptions: { RolesKey: '{{resolve:secretsmanager:x:SecretString:k::}}' },
      },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      ownUnsettled: ['IdentityCenterOptions'],
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(run.warned).toContain('Its value is a secret reference or masked');
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('an unsettled name the record already holds is judged once, as the record names it', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: { observedProperties: { ...BASE }, unsettledProperties: ['IdentityCenterOptions'] },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      ownUnsettled: ['IdentityCenterOptions'],
    });
    expect(run.warned.split('IdentityCenterOptions is kept, not removed').length - 1).toBe(1);
  });

  it.each([
    ['revert', {}],
    ['revert-failed', { attempted: { ...BASE } }],
  ] as const)('%s: an unsettled block only AWS holds, with a read-only member, is refused before the update', async (arm, extra) => {
    const run = await runArm(arm, {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE }, unsettledProperties: ['IdentityCenterOptions'] },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      ccInstance: true,
      failures: 1,
      ...extra,
    });
    expect(run.update).not.toHaveBeenCalled();
    const text = `${run.errors}\n${run.warned}`;
    expect(text).toContain('Rollback refused for R');
    expect(text).toContain('AWS holds IdentityCenterOptions, which the record names unsettled');
    expect(text).not.toContain('RolesKey');
  });

  it('a null the restored record declares is a removal too: refused like an absent one', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE, IdentityCenterOptions: null },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE }, unsettledProperties: ['IdentityCenterOptions'] },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      ccInstance: true,
      failures: 1,
    });
    expect(run.update).not.toHaveBeenCalled();
    expect(`${run.errors}\n${run.warned}`).toContain('AWS holds IdentityCenterOptions, which the record names unsettled');
  });

  it('the automatic rollback keeps a record-proven block out of the record when the attempted bag held it as a secret', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: { ...PROVEN, unsettledProperties: ['IdentityCenterOptions'] },
      attempted: {
        ...BASE,
        IdentityCenterOptions: { RolesKey: '{{resolve:secretsmanager:x:SecretString:k::}}' },
      },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
      ownUnsettled: ['IdentityCenterOptions'],
    });
    expect(run.record?.properties?.['IdentityCenterOptions']).not.toEqual(OBSERVED_OPTIONS);
    expect(run.warned).toContain('Its value is a secret reference or masked');
  });

  it('an empty Cloud Control model never converges an unsettled name away', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: { observedProperties: { ...BASE }, unsettledProperties: ['IdentityCenterOptions'] },
      live: {},
      ccInstance: true,
      failures: 1,
    });
    expect(run.update).not.toHaveBeenCalled();
    expect(`${run.errors}\n${run.warned}`).toContain('could not be read to converge it');
  });

  it('maskChanges sees a secret the JSON text escapes or one the mask only matches whole', () => {
    const quoted = 'p"w';
    const byText = (t: string) => t.replaceAll(quoted, '***');
    expect(maskChanges(byText, { A: { B: quoted } })).toBe(true);
    const whole = (t: string) => (t === 'ab' ? '***' : t);
    expect(maskChanges(whole, { A: ['x', 'ab'] })).toBe(true);
    expect(maskChanges(whole, { A: ['x', 'abc'] })).toBe(false);
    expect(maskChanges(whole, 7)).toBe(false);
  });

  it('a secrecy marker on the record keeps a readback-proven block out of the record', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: {
        observedProperties: { ...BASE },
        noEchoLeaves: [['IdentityCenterOptions', 'RolesKey']],
      },
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'IdentityCenterOptions')).toBe(false);
    expect(run.warned).toContain('Its value is a secret reference or masked');
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('keeps the block when the record itself holds it and its read-only member', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE, IdentityCenterOptions: OPTIONS },
      currentExtra: PROVEN,
      attempted: { ...BASE, IdentityCenterOptions: OPTIONS },
      live: { ...BASE, IdentityCenterOptions: OBSERVED_OPTIONS },
    });
    expect(run.readCurrentState).toHaveBeenCalledTimes(1);
    expect(run.record?.properties?.['IdentityCenterOptions']).toEqual(OBSERVED_OPTIONS);
    expect(run.warned).toContain('IdentityCenterOptions is kept, not removed');
    expect(run.warned).toContain('read-only IdentityCenterOptions.IdentityCenterApplicationARN');
    expect(run.warned).not.toContain(APPLICATION_ARN);
  });
});

/** #8797's population, derived from the snapshot, never from the ledger. */
function population(): Array<[type: string, property: string, members: string[][]]> {
  const out: Array<[string, string, string[][]]> = [];
  for (const [type, paths] of READ_ONLY_PATHS_SNAPSHOT) {
    const topLevel = new Set(paths.filter((p) => p.length === 1).map((p) => p[0]!));
    const byProperty = new Map<string, string[][]>();
    for (const path of paths) {
      if (path.length < 2 || path.includes('*') || topLevel.has(path[0]!)) continue;
      const members = byProperty.get(path[0]!) ?? [];
      members.push(path.slice(1));
      byProperty.set(path[0]!, members);
    }
    for (const property of [...byProperty.keys()].sort()) {
      out.push([type, property, byProperty.get(property)!]);
    }
  }
  return out;
}

function setAt(root: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let node = root;
  for (const segment of path.slice(0, -1)) {
    node[segment] ??= {};
    node = node[segment] as Record<string, unknown>;
  }
  node[path[path.length - 1]!] = value;
}

/** The members no other member lies above. */
function topmost(members: readonly string[][]): string[][] {
  const above = (outer: readonly string[], inner: readonly string[]): boolean =>
    outer.length < inner.length && outer.every((segment, i) => inner[i] === segment);
  return members.filter((member) => !members.some((other) => above(other, member)));
}

function recordFor(type: string, property: string, members: readonly string[][]): ResourceState {
  const observed: Record<string, unknown> = { Writable: 'old' };
  for (const member of topmost(members)) setAt(observed, member, 'live');
  return res(type, { [property]: { Writable: 'old' } }, {
    observedProperties: { [property]: observed },
  });
}

function forwardRefuses(record: ResourceState, property: string): boolean {
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: record.resourceType,
    propertyChanges: [
      { path: property, oldValue: { Writable: 'old' }, newValue: undefined, requiresReplacement: false },
    ],
  };
  return (
    findCcTopLevelRemovalRefusals({
      changes: new Map([['R', change]]),
      stateResources: { R: record },
      routesToCloudControl: () => true,
    }).length > 0
  );
}

describe('the replay keeps by proof exactly what the plan check refuses by proof (#8811)', () => {
  const rows = population();

  it('derives the population from the snapshot', () => {
    expect(rows.length).toBeGreaterThanOrEqual(90);
  });

  it.each(rows)('%s.%s', (type, property, members) => {
    const record = recordFor(type, property, members);
    const measured =
      Object.hasOwn(CC_TOP_LEVEL_REMOVALS.get(type) ?? {}, property) ||
      topLevelRequiredDecides(type, property);
    const proof = provenReadOnlyRemovalRefusal(type, property, record);
    const classified = classifyCcRemovals(
      type,
      {},
      record.properties,
      CC_TOP_LEVEL_REMOVALS,
      [],
      true,
      record
    );
    const keptByProof = Object.hasOwn(classified.readOnlyProven, property);
    expect(keptByProof).toBe(!measured && proof !== undefined);
    if (!keptByProof) return;
    // No secrecy marker and no secret-shaped value: copyable, never a secret.
    expect(classified.keep).toContain(property);
    expect(classified.secret).not.toContain(property);
    // The forward plan check refuses the same removal of the same record.
    expect(forwardRefuses(record, property)).toBe(true);
    // A read model without the member proves nothing on either side.
    const bare = { ...record, observedProperties: { [property]: { Writable: 'old' } } };
    expect(
      Object.hasOwn(
        classifyCcRemovals(type, {}, bare.properties, CC_TOP_LEVEL_REMOVALS, [], true, bare)
          .readOnlyProven,
        property
      )
    ).toBe(false);
    expect(forwardRefuses(bare, property)).toBe(false);
  });

  it('proves at least the unmeasured pairs of the #8797 baseline', () => {
    const proven = rows.filter(([type, property, members]) => {
      const record = recordFor(type, property, members);
      return Object.hasOwn(
        classifyCcRemovals(type, {}, record.properties, CC_TOP_LEVEL_REMOVALS, [], true, record)
          .readOnlyProven,
        property
      );
    });
    expect(proven.length).toBeGreaterThanOrEqual(30);
    expect(proven.map(([t, p]) => `${t}.${p}`)).toContain(`${DOMAIN}.IdentityCenterOptions`);
  });
});
