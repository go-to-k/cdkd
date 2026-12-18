// go-to-k/cdkd#8474: AWS::DLM::LifecyclePolicy `PolicyClass` and
// `CrossRegionCopyConfiguration` on the SDK route. Every path is driven:
// CreateLifecyclePolicy (both), UpdateLifecyclePolicy (the copy setting from
// next; a removal kept and named), the `PolicyClass` in-place refusal on each
// direction, the refusal of `PolicyDetails` beside the top-level form, the
// readback (lifted out of `PolicyDetails` for a MultiAvailabilityZone policy)
// and the drift comparison (declared only).
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-dlm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dlm')>();
  return {
    ...actual,
    DLMClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { DLMLifecyclePolicyProvider } from '../../../../src/provisioning/providers/dlm-lifecycle-policy-provider.js';
import { ResourceUpdateNotSupportedError } from '../../../../src/utils/error-handler.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../../src/provisioning/property-coverage.js';
import { calculateResourceDrift } from '../../../../src/analyzer/drift-calculator.js';

type Bag = Record<string, unknown>;

const TYPE = 'AWS::DLM::LifecyclePolicy';
const ID = 'policy-0123456789abcdef0';
const ARN = `arn:aws:dlm:us-east-1:123456789012:policy/${ID}`;
const ROLE = 'arn:aws:iam::123456789012:role/dlm';
const CLASS = 'MULTI_AVAILABILITY_ZONE_POLICY';
const COPY = {
  CopyInterval: { Interval: 6, IntervalUnit: 'HOURS' },
  Destinations: [{ TargetRegion: 'us-west-2' }],
};
const BAG: Bag = {
  Description: 'multi-az',
  ExecutionRoleArn: ROLE,
  State: 'ENABLED',
  PolicyClass: CLASS,
  CrossRegionCopyConfiguration: COPY,
};

/** GetLifecyclePolicy answers `policy`; the create answers the id; the rest `{}`. */
function arm(policy: Bag = {}): void {
  mockSend.mockImplementation((command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'CreateLifecyclePolicyCommand':
        return Promise.resolve({ PolicyId: ID });
      case 'GetLifecyclePolicyCommand':
        return Promise.resolve({ Policy: { PolicyId: ID, PolicyArn: ARN, ...policy } });
      default:
        return Promise.resolve({});
    }
  });
}

function sent(name: string): Bag[] {
  return mockSend.mock.calls
    .map(([command]) => command as { constructor: { name: string }; input: Bag })
    .filter((command) => command.constructor.name === name)
    .map((command) => command.input);
}

describe('DLMLifecyclePolicyProvider MultiAvailabilityZone policy (go-to-k/cdkd#8474)', () => {
  let provider: DLMLifecyclePolicyProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    provider = new DLMLifecyclePolicyProvider();
  });

  it.each(['PolicyClass', 'CrossRegionCopyConfiguration'])(
    '%s is handled, so a template declaring it keeps the SDK route',
    (key) => {
      expect(provider.handledProperties.get(TYPE)?.has(key)).toBe(true);
      expect(provider.removalHandledInUpdate.get(TYPE)?.has(key)).toBe(true);
      expect(PROPERTY_COVERAGE_BY_TYPE.get(TYPE)?.sdkUnwired.has(key)).toBe(false);
    }
  );

  it('create sends the class and the copy setting', async () => {
    arm();
    await provider.create('P', TYPE, { ...BAG });
    expect(sent('CreateLifecyclePolicyCommand')[0]).toMatchObject({
      PolicyClass: CLASS,
      CrossRegionCopyConfiguration: COPY,
    });
  });

  it('create sends neither when the template declares neither', async () => {
    arm();
    await provider.create('P', TYPE, { Description: 'd', ExecutionRoleArn: ROLE, State: 'ENABLED' });
    const input = sent('CreateLifecyclePolicyCommand')[0]!;
    expect(input).not.toHaveProperty('PolicyClass');
    expect(input).not.toHaveProperty('CrossRegionCopyConfiguration');
  });

  describe('update', () => {
    it('sends the declared copy setting whole, and never the class', async () => {
      arm();
      const next = { ...BAG, CrossRegionCopyConfiguration: { Destinations: [{ TargetRegion: 'eu-west-1' }] } };
      await provider.update('P', ID, TYPE, next, { ...BAG });
      const input = sent('UpdateLifecyclePolicyCommand')[0]!;
      expect(input['CrossRegionCopyConfiguration']).toEqual({
        Destinations: [{ TargetRegion: 'eu-west-1' }],
      });
      expect(input).not.toHaveProperty('PolicyClass');
    });

    it('a declared {} is sent, which clears the copy setting as CloudFormation does', async () => {
      arm();
      await provider.update('P', ID, TYPE, { ...BAG, CrossRegionCopyConfiguration: {} }, { ...BAG });
      expect(sent('UpdateLifecyclePolicyCommand')[0]!['CrossRegionCopyConfiguration']).toEqual({});
    });

    it('a removed copy setting is kept and named in the warning', async () => {
      arm();
      const { CrossRegionCopyConfiguration: _removed, ...next } = BAG;
      await provider.update('P', ID, TYPE, next, { ...BAG });
      expect(sent('UpdateLifecyclePolicyCommand')[0]).not.toHaveProperty(
        'CrossRegionCopyConfiguration'
      );
      expect(warn.mock.calls.flat().join('\n')).toContain('CrossRegionCopyConfiguration');
    });

    const { PolicyClass: _class, ...UNCLASSED } = BAG;
    it.each([
      ['a removal', { ...BAG }, UNCLASSED],
      ['an addition', UNCLASSED, { ...BAG }],
    ])('refuses %s of PolicyClass toward --replace before any call', async (_name, prev, next) => {
      arm();
      const error = await provider.update('P', ID, TYPE, next, prev).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect(String((error as Error).message)).toContain('PolicyClass cannot be changed in place');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses PolicyDetails beside the top-level copy setting before any call', async () => {
      arm();
      await expect(
        provider.update('P', ID, TYPE, { ...BAG, PolicyDetails: { PolicyType: 'EBS_SNAPSHOT_MANAGEMENT' } }, { ...BAG })
      ).rejects.toThrow(/PolicyDetails and CrossRegionCopyConfiguration are both set/);
      expect(sent('UpdateLifecyclePolicyCommand')).toHaveLength(0);
    });
  });

  describe('readback and drift', () => {
    const LIVE = {
      Description: 'multi-az',
      State: 'ENABLED',
      ExecutionRoleArn: ROLE,
      DefaultPolicy: false,
      PolicyClass: CLASS,
      PolicyDetails: { PolicyLanguage: 'SIMPLIFIED', CrossRegionCopyConfiguration: COPY },
    };

    it('lifts the copy setting out of PolicyDetails and reads the class', async () => {
      arm(LIVE);
      const state = (await provider.readCurrentState(ID, 'P', TYPE, { ...BAG })) as Bag;
      expect(state['PolicyClass']).toBe(CLASS);
      expect(state['CrossRegionCopyConfiguration']).toEqual(COPY);
      expect(state).not.toHaveProperty('PolicyDetails');
    });

    it('keeps PolicyDetails whole when the record declares it', async () => {
      arm(LIVE);
      const state = (await provider.readCurrentState(ID, 'P', TYPE, {
        PolicyClass: CLASS,
        PolicyDetails: {},
      })) as Bag;
      expect(state['PolicyDetails']).toEqual(LIVE.PolicyDetails);
      expect(state).not.toHaveProperty('CrossRegionCopyConfiguration');
    });

    it('compares PolicyClass, which cannot change in place, without counting it as an always-read key', () => {
      expect(provider.getDriftReadbackKeys()).not.toContain('PolicyClass');
      expect(provider.getDriftUnknownPaths(TYPE, { ...BAG })).not.toContain('PolicyClass');
    });

    it('compares the copy destinations as an unordered set, in both forms (AWS reorders them)', () => {
      expect(provider.getDriftUnorderedPaths(TYPE)).toEqual(
        expect.arrayContaining([
          'CrossRegionCopyConfiguration.Destinations',
          'PolicyDetails.CrossRegionCopyConfiguration.Destinations',
        ])
      );
    });

    it.each([
      ['top-level', (d: unknown[]) => ({ CrossRegionCopyConfiguration: { ...COPY, Destinations: d } })],
      [
        'PolicyDetails',
        (d: unknown[]) => ({
          PolicyDetails: { CrossRegionCopyConfiguration: { ...COPY, Destinations: d } },
        }),
      ],
    ])('a %s destination list read back reordered is no drift; a changed one is', (_form, shape) => {
      const west = { TargetRegion: 'us-west-2' };
      const east = { TargetRegion: 'us-east-2' };
      const unorderedPaths = provider.getDriftUnorderedPaths(TYPE);
      const drift = (live: unknown[]) =>
        calculateResourceDrift(shape([west, east]), shape(live), { unorderedPaths });
      expect(drift([east, west])).toEqual([]);
      expect(drift([west, { TargetRegion: 'eu-west-1' }])).not.toEqual([]);
    });

    it('a baseline captured before the readback emitted PolicyClass takes the declared class', async () => {
      const { PolicyClass: _c, ...older } = BAG;
      const pair = await provider.canonicalizeDriftPair(
        TYPE,
        older,
        { ...older, PolicyClass: CLASS },
        { ...BAG }
      );
      expect(pair.baseline['PolicyClass']).toBe(CLASS);
      expect(calculateResourceDrift(pair.baseline, pair.aws)).toEqual([]);
    });

    it('compares a default policy\'s CrossRegionCopyTargets as a set too', () => {
      const unorderedPaths = provider.getDriftUnorderedPaths(TYPE);
      const a = { TargetRegion: 'us-west-2' };
      const b = { TargetRegion: 'us-east-2' };
      expect(
        calculateResourceDrift(
          { CrossRegionCopyTargets: [a, b] },
          { CrossRegionCopyTargets: [b, a] },
          { unorderedPaths }
        )
      ).toEqual([]);
      expect(
        calculateResourceDrift(
          { PolicyDetails: { CrossRegionCopyTargets: [a, b] } },
          { PolicyDetails: { CrossRegionCopyTargets: [b, a] } },
          { unorderedPaths }
        )
      ).toEqual([]);
    });

    it.each([
      [
        'a schedule\'s CrossRegionCopyRules',
        (rules: unknown[]) => ({ PolicyDetails: { Schedules: [{ Name: 's', CrossRegionCopyRules: rules }] } }),
      ],
      [
        'an event action\'s CrossRegionCopy',
        (rules: unknown[]) => ({ PolicyDetails: { Actions: [{ Name: 'a', CrossRegionCopy: rules }] } }),
      ],
    ])('compares %s as a set: a reorder is no drift, a changed rule is', (_name, shape) => {
      const unorderedPaths = provider.getDriftUnorderedPaths(TYPE);
      const west = { TargetRegion: 'us-west-2', Target: 'us-west-2', Encrypted: false };
      const east = { TargetRegion: 'us-east-2', Target: 'us-east-2', Encrypted: false };
      const drift = (live: unknown[]) =>
        calculateResourceDrift(shape([west, east]), shape(live), { unorderedPaths });
      expect(drift([east, west])).toEqual([]);
      expect(drift([west, { ...east, Encrypted: true }])).not.toEqual([]);
    });

    it('compares the copy setting only where the template declares it', () => {
      expect(provider.getDriftUnknownPaths(TYPE, { PolicyClass: CLASS })).toContain(
        'CrossRegionCopyConfiguration'
      );
      expect(provider.getDriftUnknownPaths(TYPE, { ...BAG })).not.toContain(
        'CrossRegionCopyConfiguration'
      );
    });
  });
});
