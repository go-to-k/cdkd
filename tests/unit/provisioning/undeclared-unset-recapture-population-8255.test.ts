/**
 * go-to-k/cdkd#8255: the re-capture rule held over every undeclared top-level
 * key a parent update can capture, not the three pairs the issue measured.
 *
 * The population is the whole committed registry snapshot
 * (`TOP_LEVEL_PROPERTIES`: every resource type, every top-level property, the
 * Cloud Control route with the #8224 listed-unset comparison live) and every
 * key every SDK provider declares its read reports (`getDriftReadbackKeys`,
 * through that provider's own drift hooks), so every parent of every child ->
 * parent pair (`SIBLING_WRITE_PAIRS`, the #8241 candidates, and a service
 * writing on a resource's behalf) is in it. For each key, each spelling the
 * earlier capture can record it unset in (`[]`, `{}`, `null`, absent) and a
 * value another writer gave it, through the real `computeDriftChanges`:
 *
 * - recorded empty (any key), or absent on a key another resource type
 *   writes: the re-capture names it, drift reports nothing while the writer
 *   exists and nothing once it is gone;
 * - recorded absent on any other key: adopted as read (not named), so a
 *   default AWS applies because of the update itself stays compared;
 * - the keys drift compares on purpose whoever wrote them (#6651's table, an
 *   IAM principal's grants, #6627) are named but still compared.
 *
 * The last describe holds every writer that installs a full read to a decision.
 */
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import {
  siblingWrittenKeys,
  stampCcUnsetKeysAtCapture,
} from '../../../src/provisioning/cc-unset-at-capture.js';
import {
  stampUndeclaredWrittenKeys,
  undeclaredWrittenKeysOf,
} from '../../../src/provisioning/undeclared-unset-recapture.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { undeclaredEmptyComparedDriftKeys } from '../../../src/cli/commands/drift/baseline-keys.js';
import { undeclaredGrantDriftKeys } from '../../../src/analyzer/drift-undeclared-grants.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

/** Types whose drift comparison reads AWS (`sdk-readback-keys-population-8234.test.ts`). */
const AWS_READING: readonly string[] = ['AWS::DynamoDB::GlobalTable'];

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

interface Form {
  name: string;
  /** The earlier capture's spelling of the unset key (`undefined`: absent). */
  unset: unknown;
  /** A value another writer gives the key after it. */
  written: unknown;
}

const FORMS: Form[] = [
  { name: '[]', unset: [], written: [{ Member: 'written-by-another' }] },
  { name: '{}', unset: {}, written: { Member: 'written-by-another' } },
  { name: 'null', unset: null, written: 'written-by-another' },
  { name: 'absent', unset: undefined, written: 'written-by-another' },
];

/** A route: the Cloud Control read (no provider), or an SDK provider's. */
type Route = { provider?: ResourceProvider };

const record = (
  type: string,
  observed: Record<string, unknown>,
  declared: Record<string, unknown>,
  route: Route = {}
): ResourceState => {
  const via = route.provider === undefined ? 'cc-api' : 'sdk';
  const r: ResourceState = {
    physicalId: 'parent-1',
    resourceType: type,
    provisionedBy: via,
    properties: declared,
    observedProperties: observed,
    attributes: {},
    dependencies: [],
  };
  stampCcUnsetKeysAtCapture(r, route.provider, via);
  return r;
};

/** The in-place re-capture of `before` reading `read`, as the drain installs it. */
const recapture = (
  before: ResourceState,
  read: Record<string, unknown>,
  declared: Record<string, unknown>,
  route: Route = {}
): ResourceState => {
  const after = record(before.resourceType, read, declared, route);
  stampUndeclaredWrittenKeys(after, undeclaredWrittenKeysOf(read, after, before));
  return after;
};

const driftOf = async (
  r: ResourceState,
  aws: Record<string, unknown>,
  route: Route = {}
): Promise<string[]> =>
  (
    await computeDriftChanges({
      resource: r,
      logicalId: 'Parent',
      provider: route.provider ?? ({} as never),
      comparisonBaseline: r.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
      ...(route.provider === undefined && { readOnlyPathsLookup: Promise.resolve([]) }),
    })
  ).map((c) => c.path);

/** Every failure of the invariant for one key of one type on one route. */
async function checkKey(
  type: string,
  key: string,
  anchor: string | undefined,
  route: Route
): Promise<string[]> {
  const failures: string[] = [];
  const declared: Record<string, unknown> = anchor === undefined ? {} : { [anchor]: 'd' };
  const siblingWritten = siblingWrittenKeys().get(type)?.has(key) === true;
  // Compared on purpose whoever wrote them: keys nothing but the resource
  // itself writes (#6651) and an IAM principal's grants (#6627).
  const alwaysCompared =
    undeclaredEmptyComparedDriftKeys(type).includes(key) ||
    undeclaredGrantDriftKeys(type, declared).includes(key);
  for (const form of FORMS) {
    const unsetBag = form.unset === undefined ? {} : { [key]: form.unset };
    const before = record(type, { ...declared, ...unsetBag }, declared, route);
    const writerLive = { ...declared, [key]: form.written };
    const writerGone = { ...declared, ...unsetBag };
    const after = recapture(before, structuredClone(writerLive), declared, route);
    // The baseline keeps the value as read (the rollback's restore source).
    if (JSON.stringify(after.observedProperties![key]) !== JSON.stringify(form.written)) {
      failures.push(`${type} ${key} (${form.name}): the baseline does not hold the read`);
    }
    const covered = form.unset !== undefined || siblingWritten;
    const named = (after.undeclaredWrittenKeys ?? []).includes(key);
    if (named !== covered) {
      failures.push(`${type} ${key} (${form.name}): named ${named}, want ${covered}`);
      continue;
    }
    if (!covered) continue;
    const [afterLive, afterGone] = await Promise.all([
      driftOf(after, writerLive, route),
      driftOf(after, writerGone, route),
    ]);
    if (alwaysCompared) {
      // Named, yet compared exactly as without the name (#6651 / #6627).
      const { undeclaredWrittenKeys: _named, ...unnamed } = after;
      const [plainLive, plainGone] = await Promise.all([
        driftOf(unnamed, writerLive, route),
        driftOf(unnamed, writerGone, route),
      ]);
      if (
        JSON.stringify(plainLive) !== JSON.stringify(afterLive) ||
        JSON.stringify(plainGone) !== JSON.stringify(afterGone)
      ) {
        failures.push(`${type} ${key} (${form.name}): the name changed how it is compared`);
      }
      continue;
    }
    if (afterLive.includes(key)) failures.push(`${type} ${key} (${form.name}): drift while the writer exists`);
    if (afterGone.includes(key)) failures.push(`${type} ${key} (${form.name}): drift after the writer left`);
    // A second re-capture keeps it named while the writer is there.
    const again = recapture(after, structuredClone(writerLive), declared, route);
    if (!(again.undeclaredWrittenKeys ?? []).includes(key)) {
      failures.push(`${type} ${key} (${form.name}): a second re-capture dropped it`);
    }
  }
  return failures;
}

describe('no in-place re-capture makes another writer\'s value compared (#8255)', () => {
  it('holds over every top-level key of every registry type (Cloud Control route)', async () => {
    const failures: string[] = [];
    let keys = 0;
    for (const [type, all] of TOP_LEVEL_PROPERTIES) {
      for (const key of new Set(all)) {
        keys++;
        failures.push(...(await checkKey(type, key, all.find((k) => k !== key), {})));
      }
    }
    // Floor: the snapshot is walked, not an empty map (a literal, not read from it).
    expect(keys).toBeGreaterThan(15_000);
    expect(failures).toEqual([]);
  }, CONTENDED_CASE_TIMEOUT_MS);

  it('holds over every key every SDK provider declares its read reports (SDK route)', async () => {
    const failures: string[] = [];
    let keys = 0;
    for (const type of registry.getRegisteredTypes()) {
      if (registry.getProviderType(type) !== 'sdk' || AWS_READING.includes(type)) continue;
      const provider = registry.getProvider(type);
      if (typeof provider.readCurrentState !== 'function') continue;
      const declaredKeys = provider.getDriftReadbackKeys?.(type) ?? [];
      for (const key of declaredKeys) {
        keys++;
        const anchor = declaredKeys.find((k) => k !== key);
        failures.push(...(await checkKey(type, key, anchor, { provider })));
      }
    }
    expect(keys).toBeGreaterThan(500);
    expect(failures).toEqual([]);
  });

  it('a declared key, or one captured with a value, is not named', () => {
    for (const [type, keys] of TOP_LEVEL_PROPERTIES) {
      const key = keys[0]!;
      const previous = record(type, { [key]: [] }, {});
      const read = { [key]: ['live'] };
      expect(undeclaredWrittenKeysOf(read, { ...previous, properties: { [key]: ['x'] } }, previous)).toEqual([]);
      const valued = record(type, { [key]: ['old'] }, {});
      expect(undeclaredWrittenKeysOf(read, valued, valued)).toEqual([]);
    }
  });

  it('applies only to the same resource read the same way', () => {
    const previous = record('AWS::ECS::Cluster', { CapacityProviders: [] }, {});
    const read = { CapacityProviders: ['cp'] };
    for (const other of [
      { ...previous, physicalId: 'parent-2' },
      { ...previous, provisionedBy: 'sdk' as const },
      { ...previous, resourceType: 'AWS::ECS::Service' },
    ]) {
      expect(undeclaredWrittenKeysOf(read, other, previous)).toEqual([]);
    }
    expect(undeclaredWrittenKeysOf(read, previous, undefined)).toEqual([]);
    expect(undeclaredWrittenKeysOf(read, previous, previous)).toEqual(['CapacityProviders']);
  });

  it('names a key another resource type writes on a record captured before the unset list', () => {
    // A subnet record an older cdkd wrote: no `ccUnsetKeysAtCapture`.
    const previous: ResourceState = {
      physicalId: 'subnet-1',
      resourceType: 'AWS::EC2::Subnet',
      provisionedBy: 'sdk',
      properties: { VpcId: 'vpc-1' },
      observedProperties: { VpcId: 'vpc-1' },
      attributes: {},
      dependencies: [],
    };
    expect(
      undeclaredWrittenKeysOf(
        { VpcId: 'vpc-1', Ipv6CidrBlock: '2600::/64', Ipv6Native: true },
        previous,
        previous
      )
    ).toEqual(['Ipv6CidrBlock']);
  });

  it("a default the parent's own update brings to an absent key stays compared", async () => {
    // SQS fills KmsDataKeyReusePeriodSeconds (300) once KmsMasterKeyId is declared.
    const type = 'AWS::SQS::Queue';
    const v1 = record(type, { QueueName: 'q' }, { QueueName: 'q' });
    const v2Declared = { QueueName: 'q', KmsMasterKeyId: 'alias/aws/sqs' };
    const read = { ...v2Declared, KmsDataKeyReusePeriodSeconds: 300 };
    const v2 = recapture(v1, read, v2Declared);
    expect(v2.undeclaredWrittenKeys).toBeUndefined();
    expect(await driftOf(v2, read)).toEqual([]);
    // A later out-of-band change of it is drift, as before #8255.
    expect(await driftOf(v2, { ...read, KmsDataKeyReusePeriodSeconds: 600 })).toEqual([
      'KmsDataKeyReusePeriodSeconds',
    ]);
  });
});

const ROOT = resolve(__dirname, '../../..');

/**
 * Every writer that installs a full read over a record's baseline (it stamps
 * the #8224 unset-key list beside it) and whether it applies the #8255 rule. A
 * new full-read writer fails here until someone decides.
 */
const KEEPS = [
  'src/deployment/deploy-engine/observed-capture.ts',
  'src/deployment/rollback-executor/replay-observed-refresh.ts',
];
const ADOPTS: Readonly<Record<string, string>> = {
  'src/cli/commands/import/observed-capture.ts':
    'the first capture of an imported resource: no earlier capture to compare with',
  'src/cli/commands/state/refresh-observed-stack.ts':
    'the user asked to re-read the live resource; the record keeps its list as it is',
};

describe('every full-read writer decides whether it applies the rule (#8255)', () => {
  it('applies it at the deploy and rollback re-captures, not at a first or explicit read', () => {
    const files = execFileSync('git', ['ls-files', 'src'], { cwd: ROOT, encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter((f) => f.endsWith('.ts'));
    const code = (f: string): string =>
      readFileSync(join(ROOT, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
    const stampers = files
      .filter((f) => f !== 'src/provisioning/cc-unset-at-capture.ts')
      .filter((f) => /\bstampCcUnsetKeysAtCapture\(/.test(code(f)))
      .sort();
    expect(stampers).toEqual([...KEEPS, ...Object.keys(ADOPTS)].sort());
    for (const f of KEEPS) {
      expect(code(f)).toMatch(/\bundeclaredWrittenKeysOf\(/);
      expect(code(f)).toMatch(/\bstampUndeclaredWrittenKeys\(/);
    }
    for (const f of Object.keys(ADOPTS)) {
      expect(code(f)).not.toMatch(/\bundeclaredWrittenKeysOf\(/);
    }
    // The deploy hands the drain the LOADED records, not the ones it built.
    expect(code('src/deployment/deploy-engine/deploy-flow.ts')).toMatch(
      /drainObservedCaptures\(\s*newState\.resources,\s*currentState\.resources\s*[,)]/
    );
    // Only the helper writes the list.
    const writers = files.filter((f) => /\bundeclaredWrittenKeys\s*=(?!=)|[{,(\s]undeclaredWrittenKeys:\s*[^\s?_]/.test(code(f)));
    expect(writers).toEqual(['src/provisioning/undeclared-unset-recapture.ts']);
  });
});
