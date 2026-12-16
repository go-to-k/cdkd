/**
 * go-to-k/cdkd#8427 / #8428: the arms of `write-only-gaps.ts` the population
 * test (`drift-write-only-gaps-population.test.ts`) does not reach: values a
 * read DOES return, lists that do not pair, unsendable template values.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  sdkRevertWriteOnlyNames,
  withWriteOnlyGapsFilled,
  withoutUnreadWriteOnlyLeaves,
} from '../../../src/cli/commands/drift/write-only-gaps.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { scalarTypeTreeFor } from '../../../src/provisioning/schema-scalar-coerce.js';

/** The listener's schema scalars: a template's string `SessionTimeout` pairs by text (#8430). */
const LISTENER_TREE = await scalarTypeTreeFor('AWS::ElasticLoadBalancingV2::Listener');
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

const ACTIONS = ['DefaultActions', '*', 'AuthenticateOidcConfig', 'ClientSecret'];
const oidc = (extra: Record<string, unknown> = {}) => ({
  Type: 'authenticate-oidc',
  AuthenticateOidcConfig: { ClientId: 'c', SessionTimeout: 604800, ...extra },
});
const fixed = { Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } };

describe('withoutUnreadWriteOnlyLeaves', () => {
  it('drops a leaf only where the read holds nothing, element by element', () => {
    const baseline = { DefaultActions: [oidc({ ClientSecret: 's1' }), oidc({ ClientSecret: 's2' })] };
    const read = { DefaultActions: [oidc(), oidc({ ClientSecret: 'read' })] };
    expect(withoutUnreadWriteOnlyLeaves(baseline, read, [ACTIONS])).toEqual({
      DefaultActions: [oidc(), oidc({ ClientSecret: 's2' })],
    });
  });

  it('drops a leaf of an element the read lacks altogether, and a top-level key', () => {
    const baseline = { Password: 'p', DefaultActions: [fixed, oidc({ ClientSecret: 's' })] };
    expect(
      withoutUnreadWriteOnlyLeaves(baseline, { DefaultActions: [fixed] }, [['Password'], ACTIONS])
    ).toEqual({ DefaultActions: [fixed, oidc()] });
  });

  it('keeps a value the read returns, and is identity when nothing applies', () => {
    const baseline = { Description: 'declared', Port: 1 };
    expect(withoutUnreadWriteOnlyLeaves(baseline, { Description: 'live' }, [['Description']])).toBe(
      baseline
    );
    expect(withoutUnreadWriteOnlyLeaves(baseline, {}, [['Absent', 'X'], ACTIONS])).toBe(baseline);
  });
});

describe('sdkRevertWriteOnlyNames', () => {
  const read = { DefaultActions: [oidc(), fixed] };
  it('names a key the template declares a sendable value at, the read holding none', () => {
    expect(
      sdkRevertWriteOnlyNames({ DefaultActions: [oidc({ ClientSecret: '{{resolve:ssm-secure:p}}' }), fixed] }, read, [
        ACTIONS,
      ])
    ).toEqual(['DefaultActions']);
  });

  it('never names a position whose container the read lacks: nothing would be filled there', () => {
    expect(
      sdkRevertWriteOnlyNames(
        { LoginProfile: { Password: 'p' } },
        {},
        [['LoginProfile', 'Password']]
      )
    ).toEqual([]);
    expect(
      sdkRevertWriteOnlyNames(
        { LoginProfile: { Password: 'p' } },
        { LoginProfile: { PasswordResetRequired: false } },
        [['LoginProfile', 'Password']]
      )
    ).toEqual(['LoginProfile']);
    // A whole object the read lacks is never named from the baseline: the
    // fill would CREATE it around the credential (a deleted login profile).
    expect(
      sdkRevertWriteOnlyNames(
        { LoginProfile: { Password: 'p' } },
        {},
        [['LoginProfile', 'Password']],
        { LoginProfile: { PasswordResetRequired: false } }
      )
    ).toEqual([]);
    // A list item the read lost is: the list goes out whole.
    expect(
      sdkRevertWriteOnlyNames(
        { DefaultActions: [oidc({ ClientSecret: 's' })] },
        { DefaultActions: [fixed] },
        [ACTIONS],
        { DefaultActions: [oidc(), fixed] }
      )
    ).toEqual(['DefaultActions']);
  });

  it('never names a mask, an intrinsic, a value the read holds, or no declaration', () => {
    const paths = [ACTIONS];
    expect(sdkRevertWriteOnlyNames({ DefaultActions: [oidc({ ClientSecret: '***' })] }, read, paths)).toEqual([]);
    expect(
      sdkRevertWriteOnlyNames({ DefaultActions: [oidc({ ClientSecret: { Ref: 'P' } })] }, read, paths)
    ).toEqual([]);
    expect(
      sdkRevertWriteOnlyNames(
        { DefaultActions: [oidc({ ClientSecret: 's' })] },
        { DefaultActions: [oidc({ ClientSecret: 'x' })] },
        paths
      )
    ).toEqual([]);
    expect(sdkRevertWriteOnlyNames({ DefaultActions: [oidc()] }, read, paths)).toEqual([]);
    expect(sdkRevertWriteOnlyNames(undefined, read, paths)).toEqual([]);
  });
});

describe('withWriteOnlyGapsFilled', () => {
  const template = { DefaultActions: [oidc({ SessionTimeout: '604800', ClientSecret: 's' }), fixed] };

  it("pairs a scalar by its text only where the type's schema types it (#8430)", () => {
    const readBag = { DefaultActions: [fixed, oidc()] };
    // No schema: the template's string and the read's number are no match.
    const untyped = withWriteOnlyGapsFilled(readBag, structuredClone(readBag), template, ['DefaultActions'], [ACTIONS]);
    expect(untyped.skipped).toEqual(['DefaultActions']);
  });

  it("fills both sides, pairing list items by the template's other leaves, scalars by text", () => {
    const readBag = { Port: 443, DefaultActions: [fixed, oidc()] };
    const out = withWriteOnlyGapsFilled(readBag, structuredClone(readBag), template, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE);
    expect(out.skipped).toEqual([]);
    const expected = { Port: 443, DefaultActions: [fixed, oidc({ ClientSecret: 's' })] };
    expect(out.desired).toEqual(expected);
    expect(out.previous).toEqual(expected);
    // Never mutates its inputs.
    expect(readBag).toEqual({ Port: 443, DefaultActions: [fixed, oidc()] });
  });

  it('fills the desired side alone where the previous list does not pair (it drifted)', () => {
    const desired = { DefaultActions: [oidc(), fixed] };
    const previous = { DefaultActions: [oidc({ ClientId: 'oob' }), fixed] };
    const out = withWriteOnlyGapsFilled(desired, previous, template, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE);
    expect(out.desired).toEqual({ DefaultActions: [oidc({ ClientSecret: 's' }), fixed] });
    expect(out.previous).toBe(previous);
  });

  it('skips an item with no unique partner, leaving it as it is', () => {
    for (const desired of [
      { DefaultActions: [oidc({ ClientId: 'other' }), fixed] },
      { DefaultActions: [oidc(), oidc()] },
    ]) {
      const out = withWriteOnlyGapsFilled(desired, desired, template, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE);
      expect(out.skipped).toEqual(['DefaultActions']);
      expect(out.desired).toBe(desired);
    }
  });

  it('pairs item by item: an --accepted sibling item, or a missing one, unpairs nothing else', () => {
    const acceptedFixed = { ...fixed, FixedResponseConfig: { StatusCode: '404' } };
    for (const desired of [
      { DefaultActions: [oidc(), acceptedFixed] },
      { DefaultActions: [oidc()] },
    ]) {
      const out = withWriteOnlyGapsFilled(desired, desired, template, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE);
      expect(out.skipped).toEqual([]);
      expect((out.desired['DefaultActions'] as unknown[])[0]).toEqual(oidc({ ClientSecret: 's' }));
    }
  });

  it("never fills a credential into an object that is not the template's (an --accepted destination)", () => {
    const path = ['HttpEndpointDestinationConfiguration', 'EndpointConfiguration', 'AccessKey'];
    const t = {
      HttpEndpointDestinationConfiguration: {
        EndpointConfiguration: { Url: 'https://a.example.com', AccessKey: 'k' },
      },
    };
    const at = (url: string) => ({
      HttpEndpointDestinationConfiguration: { EndpointConfiguration: { Url: url, Name: 'n' } },
    });
    const accepted = withWriteOnlyGapsFilled(
      at('https://b.example.com'),
      at('https://b.example.com'),
      t,
      ['HttpEndpointDestinationConfiguration'],
      [path]
    );
    expect(accepted.skipped).toEqual(['HttpEndpointDestinationConfiguration']);
    expect(JSON.stringify(accepted)).not.toContain('"k"');
    // The template's destination on the desired side, drifted on the previous:
    // only the desired side takes it.
    const restored = withWriteOnlyGapsFilled(
      at('https://a.example.com'),
      at('https://oob.example.com'),
      t,
      ['HttpEndpointDestinationConfiguration'],
      [path]
    );
    expect(JSON.stringify(restored.desired)).toContain('"AccessKey":"k"');
    expect(JSON.stringify(restored.previous)).not.toContain('AccessKey');
  });

  it('does not warn for a template item no desired item could stand for', () => {
    // The OIDC action removed and `--accept`ed away: nothing is sent there.
    const desired = { DefaultActions: [fixed] };
    const out = withWriteOnlyGapsFilled(desired, desired, template, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE);
    expect(out.skipped).toEqual([]);
    expect(out.desired).toBe(desired);
  });

  it('restores scalar and scalar-list members (Glue validation flags)', () => {
    const paths = [
      ['ConnectionInput', 'ValidateCredentials'],
      ['ConnectionInput', 'ValidateForComputeEnvironments'],
    ];
    const t = {
      ConnectionInput: {
        Name: 'c',
        ValidateCredentials: true,
        ValidateForComputeEnvironments: ['SPARK', 'ATHENA'],
      },
    };
    const read = { ConnectionInput: { Name: 'c' } };
    expect(sdkRevertWriteOnlyNames(t, read, paths)).toEqual(['ConnectionInput']);
    const out = withWriteOnlyGapsFilled(read, structuredClone(read), t, ['ConnectionInput'], paths);
    const expected = {
      ConnectionInput: { Name: 'c', ValidateCredentials: true, ValidateForComputeEnvironments: ['SPARK', 'ATHENA'] },
    };
    expect(out.desired).toEqual(expected);
    expect(out.previous).toEqual(expected);
    // Each flag alone too.
    for (const [key, value] of [
      ['ValidateCredentials', true],
      ['ValidateForComputeEnvironments', ['SPARK']],
    ] as const) {
      const one = { ConnectionInput: { Name: 'c', [key]: value } };
      const filled = withWriteOnlyGapsFilled(read, read, one, ['ConnectionInput'], paths);
      expect(filled.desired).toEqual(one);
    }
  });

  it("fills the previous side's item by its template partner, not by index", () => {
    const desired = { DefaultActions: [oidc(), fixed] };
    const previous = { DefaultActions: [fixed, oidc()] };
    const out = withWriteOnlyGapsFilled(desired, previous, template, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE);
    expect(out.desired).toEqual({ DefaultActions: [oidc({ ClientSecret: 's' }), fixed] });
    expect(out.previous).toEqual({ DefaultActions: [fixed, oidc({ ClientSecret: 's' })] });
  });

  it('never fills a mask, a surviving reference or an intrinsic', () => {
    for (const secret of ['***', '{{resolve:secretsmanager:s}}', { 'Fn::GetAtt': ['A', 'B'] }]) {
      const t = { DefaultActions: [oidc({ ClientSecret: secret })] };
      const desired = { DefaultActions: [oidc()] };
      const out = withWriteOnlyGapsFilled(desired, desired, t, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE);
      expect(out.skipped).toEqual(['DefaultActions']);
      expect(out.desired).toBe(desired);
    }
  });

  it('leaves a position either side holds a value at (the read returned it, or the baseline restores one)', () => {
    const t = { Description: 'template' };
    const removedOutOfBand = withWriteOnlyGapsFilled({ Description: 'baseline' }, {}, t, ['Description'], [
      ['Description'],
    ]);
    expect(removedOutOfBand.desired).toEqual({ Description: 'baseline' });
    expect(removedOutOfBand.previous).toEqual({});
    const readable = withWriteOnlyGapsFilled({}, { Description: 'live' }, t, ['Description'], [['Description']]);
    expect(readable.desired).toEqual({});
    expect(readable.previous).toEqual({ Description: 'live' });
  });

  it('fills a missing top-level key on both sides, never a missing nested container', () => {
    const t = { Password: 'p', LoginProfile: { Password: 'lp' } };
    const paths = [['Password'], ['LoginProfile', 'Password']];
    const absent = withWriteOnlyGapsFilled({}, {}, t, ['Password', 'LoginProfile'], paths);
    expect(absent.desired).toEqual({ Password: 'p' });
    expect(absent.previous).toEqual({ Password: 'p' });
    // A profile the read lacks (deleted out of band) is created with its password.
    const recreated = withWriteOnlyGapsFilled(
      { LoginProfile: { PasswordResetRequired: true } },
      {},
      t,
      ['LoginProfile'],
      paths
    );
    expect(recreated.desired).toEqual({ LoginProfile: { PasswordResetRequired: true, Password: 'lp' } });
    expect(recreated.previous).toEqual({});
  });

  it('fills only the named keys, and is identity with none', () => {
    const desired = { DefaultActions: [oidc(), fixed] };
    expect(withWriteOnlyGapsFilled(desired, desired, template, [], [ACTIONS]).desired).toBe(desired);
    expect(withWriteOnlyGapsFilled(desired, desired, template, ['Other'], [ACTIONS]).desired).toBe(desired);
    expect(withWriteOnlyGapsFilled(desired, desired, undefined, ['DefaultActions'], [ACTIONS], [], LISTENER_TREE).desired).toBe(
      desired
    );
  });
});

describe('sentDiffPaths with an unknown list path (go-to-k/cdkd#8428)', () => {
  it('reads a sent action holding the secret as applied against a read without it', () => {
    const provider = {
      getDriftUnknownPaths: () => ['DefaultActions.*.AuthenticateOidcConfig.ClientSecret'],
    };
    const sent = { DefaultActions: [oidc({ ClientSecret: 's' }), fixed] };
    const live = { DefaultActions: [oidc(), fixed] };
    expect(
      sentDiffPaths(sent, live, ['DefaultActions'], provider, 'AWS::ElasticLoadBalancingV2::Listener', {})
    ).toEqual([]);
    // The rest of the action is still compared.
    expect(
      sentDiffPaths(
        sent,
        { DefaultActions: [oidc({ ClientId: 'other' }), fixed] },
        ['DefaultActions'],
        provider,
        'AWS::ElasticLoadBalancingV2::Listener',
        {}
      )
    ).not.toEqual([]);
  });
});

describe('an SDK provider declaring a write-only member its read never returns (go-to-k/cdkd#8428)', () => {
  const TYPE = 'AWS::DynamoDB::GlobalTable';
  const scaling = (extra: Record<string, unknown> = {}) => ({
    BillingMode: 'PROVISIONED',
    WriteProvisionedThroughputSettings: {
      WriteCapacityAutoScalingSettings: {
        MinCapacity: 1,
        MaxCapacity: 5,
        TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
        ...extra,
      },
    },
  });
  const drift = (baseline: Record<string, unknown>, aws: Record<string, unknown>) =>
    computeDriftChanges({
      resource: {
        resourceType: TYPE,
        physicalId: 't',
        properties: baseline,
        attributes: {},
      } as unknown as ResourceState,
      logicalId: 'T',
      // The provider's own declaration; its other hooks build AWS clients.
      provider: {
        getDriftUnknownPaths: (t: string, p?: Record<string, unknown>) =>
          new DynamoDBGlobalTableProvider().getDriftUnknownPaths(t, p),
      } as never,
      comparisonBaseline: baseline,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });

  it('a declared SeedCapacity is no drift against a read without it', async () => {
    await expect(drift(scaling({ SeedCapacity: 3 }), scaling())).resolves.toEqual([]);
  });

  it("the block's readable capacity stays compared", async () => {
    const changes = await drift(scaling({ SeedCapacity: 3 }), scaling({ MinCapacity: 2 }));
    expect(changes.map((c) => c.path)).toEqual([
      'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.MinCapacity',
    ]);
  });
});

describe('an object whose write-only members are filled together (go-to-k/cdkd#8454)', () => {
  const paths = [
    ['Code', 'S3Bucket'],
    ['Code', 'S3Key'],
    ['Code', 'S3ObjectVersion'],
  ];
  const read = { Code: { SourceKMSKeyArn: 'k' } };
  const template = (version: string) => ({
    Code: { S3Bucket: 'b', S3Key: 'z.zip', S3ObjectVersion: version, SourceKMSKeyArn: 'k' },
  });

  it('fills every member when each is sendable', () => {
    const names = sdkRevertWriteOnlyNames(template('v1'), read, paths);
    expect(names).toEqual(['Code']);
    const filled = withWriteOnlyGapsFilled(read, structuredClone(read), template('v1'), names, paths);
    expect(filled.desired['Code']).toEqual(template('v1').Code);
    expect(filled.skipped).toEqual([]);
  });

  for (const [label, version] of [
    ['a masked sibling', '***'],
    ['an unresolved reference sibling', '{{resolve:ssm:/v}}'],
  ] as const) {
    it(`${label}: fills none of the object, and says so`, () => {
      const filled = withWriteOnlyGapsFilled(read, structuredClone(read), template(version), ['Code'], paths);
      expect(filled.desired).toBe(read);
      expect(filled.skipped).toEqual(['Code']);
    });
  }

  it('a masked sibling: the plan names no fill', () => {
    expect(sdkRevertWriteOnlyNames(template('***'), read, paths)).toEqual([]);
  });
});

describe('the together-or-not rule is per holding object (go-to-k/cdkd#8454)', () => {
  const paths = [
    ['Instances', 'Master', 'Secret'],
    ['Instances', 'Core', 'Secret'],
  ];
  const read = { Instances: { Master: { Size: 1 }, Core: { Size: 2 } } };
  const template = {
    Instances: { Master: { Size: 1, Secret: '***' }, Core: { Size: 2, Secret: 'core-secret' } },
  };

  it('a masked member blocks only its own object; a sibling object still fills', () => {
    expect(sdkRevertWriteOnlyNames(template, read, paths)).toEqual(['Instances']);
    const filled = withWriteOnlyGapsFilled(read, structuredClone(read), template, ['Instances'], paths);
    expect(filled.desired).toEqual({
      Instances: { Master: { Size: 1 }, Core: { Size: 2, Secret: 'core-secret' } },
    });
    expect(filled.skipped).toEqual(['Instances']);
  });
});

describe('top-level write-only keys are not grouped together (go-to-k/cdkd#8454)', () => {
  it('a masked top-level key blocks only itself; a sibling top-level key still fills', () => {
    const paths = [['Password'], ['ApiKey']];
    const template = { Password: '***', ApiKey: 'key-value' };
    const filled = withWriteOnlyGapsFilled({}, {}, template, ['Password', 'ApiKey'], paths);
    expect(filled.desired).toEqual({ ApiKey: 'key-value' });
    expect(filled.previous).toEqual({ ApiKey: 'key-value' });
    expect(filled.skipped).toEqual(['Password']);
  });
});
