import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sentUnshownDriftKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import {
  markUnappliedSentKeys,
  unappliedMarkKeys,
} from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  POSITIONAL_LIST_CLASSIFICATION,
  UNMARKED_UNORDERED_LISTS,
} from '../../../src/provisioning/positional-list-classification.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9857 (after #8144 and #9607): every list measured to come back in AWS's own order is
 * compared as a set by each reader of the order: drift, the check after a revert, the read after a
 * deploy, and the two refusals of a marked key. Generated from the two tables, so a new row is
 * covered.
 */
const measured = [POSITIONAL_LIST_CLASSIFICATION, UNMARKED_UNORDERED_LISTS].flatMap((table) =>
  Object.entries(table).flatMap(([type, rows]) =>
    Object.entries(rows)
      .filter(([, row]) => row.verdict === 'measured-unordered')
      .map(([path]) => ({ type, path }))
  )
);

type Bag = Record<string, unknown>;
const provider = new CloudControlProvider();

/** A Classic ELB listener is matched by its port, so a listener without one is never "shown". */
const ELB = 'AWS::ElasticLoadBalancing::LoadBalancer';
const listener = (port: string) => ({
  LoadBalancerPort: port,
  InstancePort: port,
  Protocol: 'TCP',
  InstanceProtocol: 'TCP',
});

/** A bag with `list` at the drift path `A.B[]`, every list on the way holding one element. */
function bagWith(type: string, path: string, list: unknown[]): Bag {
  const beside = type === ELB ? listener('80') : {};
  return path
    .slice(0, -2)
    .split('.')
    .reduceRight<unknown>(
      (value, segment, index, all) => ({
        ...(index > 0 && beside),
        [segment]: index === all.length - 1 ? value : [value],
      }),
      list
    ) as Bag;
}

type Shape = { name: string; items: readonly [unknown, unknown, unknown, unknown] };
const NAMES = ['bravo', 'charlie', 'alpha', 'zulu'] as const;
const STRINGS: Shape = { name: 'strings', items: NAMES };
const OBJECTS: Shape = {
  name: 'objects',
  items: NAMES.map((name) => ({ Id: name, Setting: `${name}-setting` })) as unknown as Shape['items'],
};
const LISTENERS: Shape = {
  name: 'listeners',
  items: ['443', '80', '8000', '9000'].map(listener) as unknown as Shape['items'],
};

const shapesOf = (type: string, path: string): Shape[] =>
  type !== ELB ? [STRINGS, OBJECTS] : [path === 'Listeners[]' ? LISTENERS : STRINGS];
const cases = measured.flatMap((row) =>
  shapesOf(row.type, row.path).map((shape) => ({ ...row, ...shape }))
);

const record = (type: string, properties: Bag, observedProperties: Bag): ResourceState => ({
  physicalId: 'physical-id',
  resourceType: type,
  provisionedBy: 'cc-api',
  properties,
  observedProperties,
});

describe('every measured-unordered list is a set to each reader of its order', () => {
  // Under --no-wait a late apply is not marked.
  beforeEach(() => vi.stubEnv('CDKD_NO_WAIT', ''));
  afterEach(() => vi.unstubAllEnvs());

  it('generates the known instances', () => {
    expect(measured.length).toBeGreaterThanOrEqual(10);
    for (const type of ['AWS::EC2::PrefixList', 'AWS::GlobalAccelerator::EndpointGroup']) {
      expect(measured.map((row) => row.type)).toContain(type);
    }
  });

  it.each(cases)('$type $path of $name', async ({ type, path, items }) => {
    const [b, c, a, z] = items;
    const key = path.slice(0, -2).split('.')[0]!;
    const sent = bagWith(type, path, [b, c, a]);
    const reordered = bagWith(type, path, [a, b, c]);
    const changed = bagWith(type, path, [a, b, z]);

    const drift = (live: Bag) => calculateResourceDrift(sent, live, { resourceType: type });
    const revertCheck = (live: Bag) => sentDiffPaths(sent, live, [key], provider, type, sent);
    const afterDeploy = async (live: Bag) => {
      const after = record(type, sent, live);
      const before = record(type, bagWith(type, path, [b]), bagWith(type, path, [b]));
      await markUnappliedSentKeys({ warn: () => {} }, { provider }, 'R', after, before, live);
      return [...(after.sentUnshownKeys ?? []), ...(after.unsettledProperties ?? [])];
    };
    // AWS still answers the two elements the update replaced, in its own order.
    const lateApply = async () => {
      const late = bagWith(type, path, [c, b]);
      const after = record(type, sent, late);
      const before = record(type, bagWith(type, path, [b, c]), bagWith(type, path, [b, c]));
      await markUnappliedSentKeys({ warn: () => {} }, { provider }, 'R', after, before, late);
      return after.unsettledProperties;
    };
    /** A record an earlier version marked, whose list was changed by hand since. */
    const unshown = (live: Bag) =>
      sentUnshownDriftKeys(
        { ...record(type, sent, live), sentUnshownKeys: [key] },
        {
          kind: 'drifted',
          logicalId: 'R',
          resourceType: type,
          changes: [{ path: key, stateValue: live[key], awsValue: [] }],
          awsProperties: { [key]: [] },
          secrets: new Map(),
          maskedPaths: new Set<string>(),
          uncertifiedPaths: [],
          secretsIncomplete: false,
          notComparedCause: undefined,
        }
      );
    const marked = (live: Bag) =>
      unappliedMarkKeys({ ...record(type, sent, live), unsettledProperties: [key] }, provider);

    expect(drift(reordered)).toEqual([]);
    expect(revertCheck(reordered)).toEqual([]);
    expect(await afterDeploy(reordered)).toEqual([]);
    expect(await marked(reordered)).toEqual([]);
    expect(unshown(reordered)).toEqual([]);
    expect(await lateApply()).toEqual([key]);

    expect(drift(changed)).not.toEqual([]);
    expect(revertCheck(changed)).not.toEqual([]);
    expect(await afterDeploy(changed)).toEqual([key]);
    expect(await marked(changed)).toEqual([key]);
    expect(unshown(changed)).toEqual([key]);
  });
});
