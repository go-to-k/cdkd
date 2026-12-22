/**
 * go-to-k/cdkd#8184, the rollback direction of #8171: a revert through Cloud
 * Control toward a record WITHOUT a top-level property the type's read model
 * omits sends a `remove` patch that changes nothing, so AWS keeps the value.
 *
 * - A completed op's revert keeps the forward record's value when #8171's
 *   provenance PROVES the omission on that record, and carries that record's
 *   proof for the key, so the next deploy without it is refused.
 * - An `'unproven'` omission is never kept: warned, as the deploy warns.
 * - A failed op's revert cannot read such a key back: warned, never sent.
 * - Driven over #8171's generated population through each entry point.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
  withCarriedReadbackProof,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import {
  CC_READBACK_OMITTED_REMOVALS,
  decideCcReadbackOmittedRemoval,
} from '../../../src/provisioning/cc-readback-omitted-removals.js';
import { findCcWriteOnlyRemovalRefusals } from '../../../src/provisioning/cc-write-only-removals.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const MFA = 'AWS::IAM::VirtualMFADevice';
/** No measured outcome, so only the record's own proof refuses (a measured failure needs none, #8874). */
const UNMEASURED = 'AWS::Unmeasured::Type';
const BASE = { Users: ['u'] };
const TAGS = [{ Key: 'k1', Value: 'v1' }];
/** The forward record's proof: cdkd sent Tags, the read right after lacked it. */
const PROVEN = { ccReadModelOmittedKeys: ['Tags'], observedProperties: { Users: ['u'] } };
/** No proof: only the observed bag lacks Tags. */
const UNPROVEN = { observedProperties: { Users: ['u'] } };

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

async function runArm(
  arm: 'revert' | 'revert-failed',
  opts: {
    type?: string;
    restored: Record<string, unknown>;
    current: Record<string, unknown>;
    currentExtra?: Partial<ResourceState>;
    attempted?: Record<string, unknown>;
    route?: 'cc-api' | 'sdk';
  }
) {
  const type = opts.type ?? MFA;
  const update = vi.fn().mockResolvedValue({ physicalId: 'p' });
  const readCurrentState = vi.fn(async () => ({ ...BASE }));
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
    logger,
    providerRegistry: {
      getProviderFor: () => ({
        provider: { update, readCurrentState },
        provisionedBy: opts.route ?? 'cc-api',
      }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const op = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    physicalId: 'p',
    provisionedBy: opts.route ?? 'cc-api',
    previousState: res(type, opts.restored),
    ...(opts.attempted !== undefined && { attemptedProperties: opts.attempted }),
  };
  const state: Record<string, ResourceState> = {
    R: res(type, opts.current, opts.currentExtra),
  };
  const outcome =
    arm === 'revert'
      ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
      : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx);
  expect(outcome.failures).toBe(0);
  return {
    update,
    readCurrentState,
    record: state['R'],
    warned: warn.mock.calls.map((c) => String(c[0])).join('\n'),
  };
}

/** The next deploy's plan check, removing `property` from `record`. */
function nextDeploy(record: ResourceState, property: string) {
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: record.resourceType,
    propertyChanges: [
      {
        path: property,
        oldValue: record.properties?.[property],
        newValue: undefined,
        requiresReplacement: false,
      },
    ],
  };
  const warned: string[] = [];
  const refused = findCcWriteOnlyRemovalRefusals({
    changes: new Map([['R', change]]),
    stateResources: { R: record },
    routesToCloudControl: () => true,
    onUnprovenReadbackOmission: (row) => warned.push(row.property),
  });
  return { refused: refused.map((r) => r.property), warned };
}

describe('completed op revert through Cloud Control (#8184)', () => {
  it('keeps a proven read-model omission: sent, recorded with its proof, warned in #8171 words', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, Tags: TAGS },
      currentExtra: PROVEN,
    });
    expect(run.update).toHaveBeenCalledTimes(1);
    expect(run.update.mock.calls[0]![3]['Tags']).toEqual(TAGS);
    expect(run.record?.properties?.['Tags']).toEqual(TAGS);
    expect(run.record?.ccReadModelOmittedKeys).toEqual(['Tags']);
    expect(run.warned).toContain('Tags is kept, not removed');
    expect(run.warned).toContain('Cloud Control never reads Tags back');
    expect(run.warned).toContain('which AWS may hold and Cloud Control cannot read back');
    expect(run.warned).toContain('a deploy of a template without Tags is refused');
    expect(run.warned).not.toContain('v1');
    expect(run.readCurrentState).not.toHaveBeenCalled();
  });

  it('the carried proof makes the next deploy without the key REFUSE, not warn', async () => {
    const run = await runArm('revert', {
      type: UNMEASURED,
      restored: { ...BASE },
      current: { ...BASE, Tags: TAGS },
      currentExtra: PROVEN,
    });
    // The post-revert record, as the next deploy reads it (its observed bag
    // re-read from Cloud Control, which still lacks Tags).
    const record = { ...run.record!, observedProperties: { ...BASE } };
    expect(nextDeploy(record, 'Tags')).toEqual({ refused: ['Tags'], warned: [] });
    // Without the carried proof the same record only warns: the carry is what refuses.
    const { ccReadModelOmittedKeys: _proof, ...uncarried } = record;
    expect(nextDeploy(uncarried, 'Tags')).toEqual({ refused: [], warned: ['Tags'] });
  });

  it('an unproven omission is not kept: reverted as recorded, warned', async () => {
    const run = await runArm('revert', {
      type: UNMEASURED,
      restored: { ...BASE },
      current: { ...BASE, Tags: TAGS },
      currentExtra: UNPROVEN,
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'Tags')).toBe(false);
    expect(Object.hasOwn(run.record?.properties ?? {}, 'Tags')).toBe(false);
    expect(run.record?.ccReadModelOmittedKeys).toBeUndefined();
    expect(run.warned).toContain('the revert removes Tags');
    expect(run.warned).toContain('AWS may keep the value (go-to-k/cdkd#8171)');
    expect(run.warned).not.toContain('kept, not removed');
  });

  it('an SDK route is handed the previous properties: reverted as recorded, nothing warned', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, Tags: TAGS },
      currentExtra: PROVEN,
      route: 'sdk',
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'Tags')).toBe(false);
    expect(run.warned).not.toContain('Tags');
  });

  it('a restored record holding the key is reverted to ITS value', async () => {
    const old = [{ Key: 'k0', Value: 'v0' }];
    const run = await runArm('revert', {
      restored: { ...BASE, Tags: old },
      current: { ...BASE, Tags: TAGS },
      currentExtra: PROVEN,
    });
    expect(run.record?.properties?.['Tags']).toEqual(old);
    expect(run.record?.ccReadModelOmittedKeys).toBeUndefined();
    expect(run.warned).not.toContain('Tags');
  });

  it.each([
    ['a NoEcho leaf', { noEchoLeaves: [['Tags', 0, 'Value']] }],
    ['a secret-derived leaf', { derivedSecretLeaves: [['Tags', 0, 'Value']] }],
    ['a masked-observed leaf', { observedMaskedLeaves: [['Tags', 0, 'Value']] }],
  ])('a plaintext proven value under %s is never copied and carries no proof', async (_l, marker) => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, Tags: TAGS },
      currentExtra: { ...PROVEN, ...(marker as Partial<ResourceState>) },
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'Tags')).toBe(false);
    expect(run.record?.ccReadModelOmittedKeys).toBeUndefined();
    expect(run.warned).toContain('AWS may keep the Tags');
    expect(run.warned).toContain('which cdkd does not copy');
    expect(run.warned).not.toContain('kept, not removed');
    expect(run.warned).not.toContain('v1');
  });

  it('a masked proven value is never copied and carries no proof', async () => {
    const run = await runArm('revert', {
      restored: { ...BASE },
      current: { ...BASE, Tags: [{ Key: 'k1', Value: '***' }] },
      currentExtra: PROVEN,
    });
    expect(Object.hasOwn(run.record?.properties ?? {}, 'Tags')).toBe(false);
    expect(run.record?.ccReadModelOmittedKeys).toBeUndefined();
    expect(run.warned).toContain('AWS may keep the Tags');
    expect(run.warned).not.toContain('kept, not removed');
  });
});

describe('a restored record the next deploy would not refuse on keeps nothing (#8184 review)', () => {
  it.each([[undefined], ['sdk' as const]])(
    'restored provisionedBy %s: not kept, no proof, warned as unproven',
    (provisionedBy) => {
      const warned: string[] = [];
      const out = keepRecordedCcRemovals({
        logicalId: 'R',
        resourceType: MFA,
        restored: res(MFA, { ...BASE }, { provisionedBy }),
        current: res(MFA, { ...BASE, Tags: TAGS }, PROVEN),
        warn: (m) => warned.push(m),
        viaCloudControl: true,
      });
      expect(Object.hasOwn(out.properties ?? {}, 'Tags')).toBe(false);
      expect(out.ccReadModelOmittedKeys).toBeUndefined();
      expect(warned.join('\n')).toContain('the revert removes Tags');
      expect(warned.join('\n')).not.toContain('kept, not removed');
    }
  );
});

describe('the carried proof is never minted (#8184)', () => {
  const forward = { properties: { Tags: TAGS }, ccReadModelOmittedKeys: ['Tags'] };
  it('a kept value differing from the proven record carries nothing', () => {
    const restored = res(MFA, { ...BASE, Tags: [{ Key: 'k1', Value: 'other' }] });
    expect(withCarriedReadbackProof(restored, forward, ['Tags'])).toBe(restored);
  });

  it('a key the forward record does not prove carries nothing', () => {
    const restored = res(MFA, { ...BASE, Tags: TAGS });
    const unproven = { properties: { Tags: TAGS } };
    expect(withCarriedReadbackProof(restored, unproven, ['Tags'])).toBe(restored);
    expect(withCarriedReadbackProof(restored, { ...forward, ccReadModelOmittedKeys: [] }, ['Tags'])).toBe(
      restored
    );
  });

  it('merges with the restored record’s own proof, sorted and unique', () => {
    const restored = res(MFA, { ...BASE, Tags: TAGS }, { ccReadModelOmittedKeys: ['Path', 'Tags'] });
    expect(withCarriedReadbackProof(restored, forward, ['Tags']).ccReadModelOmittedKeys).toEqual([
      'Path',
      'Tags',
    ]);
  });
});

describe('failed op revert through Cloud Control (#8184)', () => {
  // The shape a proof reaches on a failed op: the record itself holds the key
  // (a late-completed call rewrote it), and the revert removes from the record
  // (no attempted bag), as the automatic rollback's `lateSuccess` arm does.
  it('warns that AWS may keep a proven omission, never sends it, reads nothing', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE, Tags: TAGS },
      currentExtra: PROVEN,
    });
    expect(Object.hasOwn(run.update.mock.calls[0]![3], 'Tags')).toBe(false);
    expect(Object.hasOwn(run.record?.properties ?? {}, 'Tags')).toBe(false);
    // Nothing kept, so no proof carried onto the restored record.
    expect(run.record?.ccReadModelOmittedKeys?.includes('Tags') ?? false).toBe(false);
    expect(run.warned).toContain('AWS may keep the Tags');
    expect(run.warned).toContain("Cloud Control's read model of this resource never returns it");
    expect(run.readCurrentState).not.toHaveBeenCalled();
  });

  it('an SDK route warns nothing', async () => {
    const run = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE, Tags: TAGS },
      currentExtra: PROVEN,
      route: 'sdk',
    });
    expect(run.warned).not.toContain('Tags');
  });

  it('keys only the attempted bag holds are never judged: zero warnings (#8191 review)', async () => {
    const run = await runArm('revert-failed', {
      type: 'AWS::Logs::LogGroup',
      restored: { LogGroupName: 'g' },
      current: { LogGroupName: 'g' },
      currentExtra: { observedProperties: { LogGroupName: 'g' } },
      attempted: { LogGroupName: 'g', RetentionInDays: 7, KmsKeyId: 'arn:aws:kms:us-east-1:1:key/k' },
    });
    expect(run.warned).toBe('');
    // A proof on the record for a key it does not hold speaks for nothing either.
    const mfa = await runArm('revert-failed', {
      restored: { ...BASE },
      current: { ...BASE },
      currentExtra: PROVEN,
      attempted: { ...BASE, Tags: TAGS },
    });
    expect(mfa.warned).not.toContain('Tags');
  });
});

// ---------------------------------------------------------------------------
// The population: #8171's (cc-readback-omitted-removals-population-8171.test.ts).

const ROOT = resolve(__dirname, '../../..');
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;
type Paths = Record<string, ReadonlyArray<readonly string[]>>;
const tier2 = (readJson('docs/_generated/provider-coverage.json')['tier2'] as unknown[]).map((t) =>
  typeof t === 'string' ? t : (t as { type: string }).type
);
const pathSets = (file: string): Paths => readJson(`tests/fixtures/${file}`)['types'] as Paths;
const createOnly = pathSets('cfn-registry-create-only-paths.json');
const readOnly = pathSets('cfn-registry-read-only-paths.json');
const topLevelOnly = (paths: ReadonlyArray<readonly string[]> | undefined): Set<string> =>
  new Set((paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
const population: Array<{ type: string; property: string }> = [];
for (const type of tier2) {
  const fixed = new Set([...topLevelOnly(createOnly[type]), ...topLevelOnly(readOnly[type])]);
  for (const property of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
    if (!fixed.has(property)) population.push({ type, property });
  }
}

// #8040 transfers rows from the provenance arm to the measured ledger.
const measured = population.filter(({ type, property }) =>
  CC_TOP_LEVEL_REMOVALS.get(type)?.[property] !== undefined
).length;

/** A recorded value no schema default spells. */
const VALUE = 'cdkd-8184-not-a-default';
const OBSERVED = { SomethingElse: 1 };

describe('a removal CloudFormation completes unread (#8874)', () => {
  it('says in the rollback what is unknown and which AWS read to check', () => {
    const type = 'AWS::Cognito::UserPool';
    const warned: string[] = [];
    keepRecordedCcRemovals({
      logicalId: 'R',
      resourceType: type,
      restored: res(type, {}),
      current: res(type, { EmailAuthenticationMessage: 'm {####}' }, { observedProperties: OBSERVED }),
      warn: (m) => warned.push(m),
      viaCloudControl: true,
    });
    expect(warned.join()).toContain('the revert removes EmailAuthenticationMessage.');
    expect(warned.join()).toContain('To check, look for it in `aws cognito-idp get-user-pool-mfa-config`');
    expect(warned.join()).not.toContain('m {####}');
  });
});

describe("the rollback keep covers #8171's whole population (#8184)", () => {
  it('reads a population of the size the snapshots carry (a floor, so a dead parser fails)', () => {
    expect(population.length).toBeGreaterThanOrEqual(6500);
  });

  it('a completed revert keeps (with its proof) exactly what the deploy refuses, warns exactly what it warns', () => {
    const wrong: string[] = [];
    let proven = 0;
    let unprovenCount = 0;
    // #8874: CloudFormation completes these, so a proven omission warns too.
    let completes = 0;
    const inPopulation = new Set(population.map(({ type, property }) => `${type} ${property}`));
    const measuredRows = (cfn: string): number =>
      [...CC_READBACK_OMITTED_REMOVALS].flatMap(([type, rows]) =>
      Object.entries(rows).filter(
        ([property, row]) => row.cfn === cfn && inPopulation.has(`${type} ${property}`)
      )
    ).length;
    for (const { type, property } of population) {
      for (const proof of [[property], undefined]) {
        const extra = { observedProperties: OBSERVED, ...(proof && { ccReadModelOmittedKeys: proof }) };
        const current = res(type, { [property]: VALUE }, extra);
        const decision = decideCcReadbackOmittedRemoval(type, property, current);
        // The arms before this one (#8039 / #8100 / #8081) own a row the decision skips.
        const earlier = classifyCcRemovals(type, {}, { [property]: VALUE }, undefined, [], true);
        const warned: string[] = [];
        const out = keepRecordedCcRemovals({
          logicalId: 'R',
          resourceType: type,
          restored: res(type, {}),
          current,
          warn: (m) => warned.push(m),
          viaCloudControl: true,
        });
        const kept = out.properties?.[property] === VALUE;
        const carried = out.ccReadModelOmittedKeys?.includes(property) === true;
        const unprovenWarned = warned.some((m) => m.includes('the revert removes'));
        if (decision.refused) {
          proven++;
          if (!kept || carried !== (proof !== undefined) || unprovenWarned) wrong.push(`${type}.${property} proven`);
          // The round trip: the next deploy without the key refuses it.
          const next = nextDeploy(out, property);
          if (next.refused.join() !== property || next.warned.length > 0) {
            wrong.push(`${type}.${property} next deploy ${JSON.stringify(next)}`);
          }
          // A restored record the next deploy would not refuse on keeps nothing.
          for (const provisionedBy of [undefined, 'sdk' as const]) {
            const other = keepRecordedCcRemovals({
              logicalId: 'R',
              resourceType: type,
              restored: res(type, {}, { provisionedBy }),
              current,
              warn: () => undefined,
              viaCloudControl: true,
            });
            if (Object.hasOwn(other.properties ?? {}, property) || other.ccReadModelOmittedKeys) {
              wrong.push(`${type}.${property} kept over restored provisionedBy ${provisionedBy}`);
            }
          }
        } else if (earlier.keep.length > 0) {
          if (carried) wrong.push(`${type}.${property} carried for another arm`);
        } else {
          if (kept || carried) wrong.push(`${type}.${property} kept unrefused`);
          if (decision.warned) unprovenCount++;
          if (decision.warned && proof !== undefined) completes++;
          if (unprovenWarned !== decision.warned) wrong.push(`${type}.${property} warn mismatch`);
        }
        // Through an SDK provider nothing of this arm happens.
        const sdk = keepRecordedCcRemovals({
          logicalId: 'R',
          resourceType: type,
          restored: res(type, {}),
          current,
          warn: () => undefined,
          viaCloudControl: false,
        });
        if (sdk.ccReadModelOmittedKeys !== undefined) wrong.push(`${type}.${property} sdk carried`);
      }
    }
    expect(proven + measured).toBeGreaterThanOrEqual(4900);
    expect(completes).toBe(measuredRows('completes'));
    // A measured failure is refused under both proofs, a measured completion warned under both.
    expect(unprovenCount).toBe(proven - 2 * measuredRows('fails') + 2 * completes);
    expect(wrong).toEqual([]);
  });

  it('a failed revert warns on every proven row, never reads it back nor sends it', async () => {
    const wrong: string[] = [];
    let proven = 0;
    let attemptedOnly = 0;
    // A model holding none of the judged keys (an empty one is unanswered, #8811).
    const readCurrentState = vi.fn(async () => ({ Id: "p" }));
    const provider = { readCurrentState } as unknown as ResourceProvider;
    for (const { type, property } of population) {
      // A key only the attempted bag holds (the record never had it) is never
      // judged, with or without a proof naming it: zero warnings.
      for (const proof of [undefined, [property]]) {
        const bare = res(type, {}, {
          observedProperties: OBSERVED,
          ...(proof && { ccReadModelOmittedKeys: proof }),
        });
        const noise: string[] = [];
        await keepLiveCcRemovals(
          provider,
          { logicalId: 'R', resourceType: type, revertVia: 'cc-api' },
          'p',
          res(type, {}),
          { removedFrom: { [property]: VALUE }, current: bare, warn: (m) => noise.push(m) }
        );
        if (noise.some((m) => m.includes('the revert removes') || m.includes('never returns it'))) {
          wrong.push(`${type}.${property} attempted-only warned (proof ${JSON.stringify(proof)})`);
        }
        attemptedOnly++;
      }
      // The real proven shape: the record holds the key and its proof, and the
      // revert removes from the record (no attempted bag).
      const current = res(
        type,
        { [property]: VALUE },
        { observedProperties: OBSERVED, ccReadModelOmittedKeys: [property] }
      );
      const removedFrom = current.properties;
      const decision = decideCcReadbackOmittedRemoval(type, property, current);
      if (!decision.refused) continue;
      proven++;
      readCurrentState.mockClear();
      const warned: string[] = [];
      const out = await keepLiveCcRemovals(
        provider,
        { logicalId: 'R', resourceType: type, revertVia: 'cc-api' },
        'p',
        res(type, {}),
        { removedFrom, current, warn: (m) => warned.push(m) }
      );
      if (Object.hasOwn(out.properties ?? {}, property)) wrong.push(`${type}.${property} sent`);
      if (readCurrentState.mock.calls.length > 0) wrong.push(`${type}.${property} read`);
      if (!warned.some((m) => m.includes(`AWS may keep the ${property}`))) {
        wrong.push(`${type}.${property} unwarned`);
      }
    }
    expect(proven + measured).toBeGreaterThanOrEqual(4900);
    expect(attemptedOnly).toBeGreaterThanOrEqual(13000);
    expect(wrong).toEqual([]);
  });
});
