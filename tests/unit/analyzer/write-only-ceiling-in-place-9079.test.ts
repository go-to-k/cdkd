/**
 * go-to-k/cdkd#9079, generated over every create-only path the schema also
 * lists write-only: a reader of an attribute that an IN-PLACE update moves, or
 * that a SIBLING resource moves, shows the replacement ceiling the deploy will
 * settle, exactly as a reader of a replaced resource does. A value the deploy
 * can only compare masked raises none, on any deploy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

// Every type answers from the committed create-only and write-only snapshots.
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { DiffScalarConversion } from '../../../src/deployment/scalar-coerce.js';
import { getAttRefsForPromotion } from '../../../src/analyzer/diff-calculator/in-place-promotion.js';
import { secretEchoOracle } from '../../../src/analyzer/diff-calculator/secret-echo.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, StackState } from '../../../src/types/state.js';

type Resources = CloudFormationTemplate['Resources'];
const calc = new DiffCalculator();

// A Snowflake destination without its required members reads as one the deploy never wrote, so its
// row is an own change instead of a propagated one.
const NOT_WRITABLE_ALONE = 'AWS::KinesisFirehose::DeliveryStream#SnowflakeDestinationConfiguration';

const population: Array<{ type: string; path: readonly string[] }> = [];
for (const [type, paths] of CREATE_ONLY_PATHS_SNAPSHOT) {
  const writeOnly = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p[0]!));
  for (const path of paths) {
    if (!writeOnly.has(path[0]!) || calc.replacementRules.isClassified(type, path[0]!)) continue;
    if (path.includes('*') || `${type}#${path[0]}` === NOT_WRITABLE_ALONE) continue;
    population.push({ type, path });
  }
}

const place = (path: readonly string[], leaf: unknown): Record<string, unknown> =>
  path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), leaf) as Record<string, unknown>;

const resolver =
  (state: StackState, conditions: Record<string, boolean> = {}) =>
  async (value: unknown): Promise<unknown> => {
    const used = (v: unknown): unknown => {
      const arms = (v as Record<string, [string, unknown, unknown]>)['Fn::If'];
      return arms ? (conditions[arms[0]] ? arms[1] : arms[2]) : v;
    };
    const walk = (v: unknown): unknown => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return v.map(walk);
      const obj = v as Record<string, unknown>;
      if (typeof obj['Ref'] === 'string') return state.resources[obj['Ref']]?.physicalId ?? '***';
      const read = obj['Fn::GetAtt'] as [string, string] | undefined;
      if (read) return state.resources[read[0]]?.attributes?.[read[1]];
      const fnIf = obj['Fn::If'] as [string, unknown, unknown] | undefined;
      if (fnIf) return walk(conditions[fnIf[0]] ? fnIf[1] : fnIf[2]);
      const select = obj['Fn::Select'] as [number | string, unknown[]] | undefined;
      if (select) {
        const items = select[1].filter((v) => (used(v) as { Ref?: string }).Ref !== 'AWS::NoValue');
        return walk(items[typeof select[0] === 'object' ? 0 : Number(select[0])]);
      }
      const sub = obj['Fn::Sub'] as [string, Record<string, unknown>] | undefined;
      if (sub) return sub[0].replace(/\$\{(\w+)\}/g, (_m, name: string) => String(walk(sub[1][name])));
      const join = obj['Fn::Join'] as [string, unknown[]] | undefined;
      if (join) return join[1].map(walk).join(join[0]);
      return Object.fromEntries(Object.entries(obj).map(([k, item]) => [k, walk(item)]));
    };
    return walk(value);
  };

async function diff(
  recorded: Record<string, Partial<StackState['resources'][string]>>,
  resources: Resources,
  parameters?: Record<string, unknown>,
  freshParameters?: ReadonlySet<string>,
  conditions?: Record<string, boolean>
): Promise<Map<string, ResourceChange>> {
  const state = {
    version: 1,
    stackName: 'S',
    resources: recorded,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Resources: resources,
    ...(parameters && { Parameters: parameters }),
  } as CloudFormationTemplate;
  return calc.calculateDiff(
    state,
    template,
    resolver(state, conditions),
    undefined,
    undefined,
    freshParameters,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { conditions } as DiffScalarConversion
  );
}

const LT = 'AWS::EC2::LaunchTemplate';
const recordOf = (
  resourceType: string,
  properties: Record<string, unknown>,
  attributes: Record<string, unknown> = {}
) => ({ physicalId: `${resourceType}-id`, resourceType, properties, attributes });

/** Each mover updates (or creates) without replacing `Up`, and moves `Up.<attribute>`. */
const MOVERS = {
  'in-place update': {
    attribute: 'LatestVersionNumber',
    recorded: { Up: recordOf(LT, { LaunchTemplateData: { E: 1 } }, { LatestVersionNumber: '1' }) },
    desired: { Up: { Type: LT, Properties: { LaunchTemplateData: { E: 2 } } } },
  },
  'sibling resource': {
    attribute: 'PublicIp',
    recorded: {
      Up: recordOf('AWS::EC2::Instance', { ImageId: 'ami-1' }, { PublicIp: '1' }),
    },
    desired: {
      Up: { Type: 'AWS::EC2::Instance', Properties: { ImageId: 'ami-1' } },
      Eip: { Type: 'AWS::EC2::EIP', Properties: { InstanceId: { Ref: 'Up' } } },
    },
  },
} as const;

const rowOf = (changes: Map<string, ResourceChange>, path: string): PropertyChange | undefined =>
  changes.get('R')?.propertyChanges?.find((pc) => pc.path === path);

describe('a write-only create-only reader of an attribute that moves in place (go-to-k/cdkd#9079)', () => {
  it('covers whole and nested paths, the instance launch template among them', () => {
    expect(population.length).toBeGreaterThan(100);
    expect(population.some((r) => r.path.length > 1)).toBe(true);
    expect(population).toContainEqual({ type: 'AWS::EC2::Instance', path: ['LaunchTemplate'] });
  });

  for (const [name, mover] of Object.entries(MOVERS)) {
    it(`shows the ceiling for every path (${name})`, async () => {
      const missed: unknown[] = [];
      for (const { type, path } of population) {
        const changes = await diff(
          { ...mover.recorded, R: recordOf(type, place(path, '1')) },
          {
            ...mover.desired,
            R: { Type: type, Properties: place(path, { 'Fn::GetAtt': ['Up', mover.attribute] }) },
          } as Resources
        );
        const row = rowOf(changes, path[0]!);
        if (row?.requiresReplacement !== true || row.inPlacePropagated !== true) {
          missed.push([type, path.join('.'), row]);
        }
      }
      expect(missed).toEqual([]);
    }, 120_000);
  }

  it('carries the ceiling on to the readers of the instance itself', async () => {
    const mover = MOVERS['in-place update'];
    const changes = await diff(
      {
        ...mover.recorded,
        R: recordOf('AWS::EC2::Instance', {
          LaunchTemplate: { LaunchTemplateId: `${LT}-id`, Version: '1' },
        }),
        Assoc: recordOf('AWS::EC2::EIPAssociation', {
          AllocationId: 'a',
          InstanceId: 'AWS::EC2::Instance-id',
        }),
      },
      {
        ...mover.desired,
        R: {
          Type: 'AWS::EC2::Instance',
          Properties: {
            LaunchTemplate: {
              LaunchTemplateId: { Ref: 'Up' },
              Version: { 'Fn::GetAtt': ['Up', 'LatestVersionNumber'] },
            },
          },
        },
        Assoc: {
          Type: 'AWS::EC2::EIPAssociation',
          Properties: { AllocationId: 'a', InstanceId: { Ref: 'R' } },
        },
      } as Resources
    );
    expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(true);
    expect(
      changes.get('Assoc')?.propertyChanges?.find((pc) => pc.path === 'InstanceId')
    ).toMatchObject({ replacementPropagated: true, requiresReplacement: true });
  });

  it('raises none where the attribute repeats a secret, and does where it repeats a public value', async () => {
    const PARAMETER = 'AWS::SSM::Parameter';
    const secrets: Array<[unknown, boolean]> = [
      [{ Ref: 'Hidden' }, false],
      [{ 'Fn::Join': ['', ['x', { Ref: 'Hidden' }]] }, false],
      ['{{resolve:secretsmanager:s}}', false],
      [{ Ref: 'Public' }, true],
      ['new', true],
    ];
    const wrong: unknown[] = [];
    for (const { type, path } of population) {
      for (const [value, expected] of secrets) {
        const changes = await diff(
          {
            Up: recordOf(PARAMETER, { Type: 'String', Value: 'old' }, { Value: 'old' }),
            R: recordOf(type, place(path, 'old')),
          },
          {
            Up: { Type: PARAMETER, Properties: { Type: 'String', Value: value } },
            R: { Type: type, Properties: place(path, { 'Fn::GetAtt': ['Up', 'Value'] }) },
          } as Resources,
          { Hidden: { Type: 'String', NoEcho: true }, Public: { Type: 'String' } }
        );
        const row = rowOf(changes, path[0]!);
        if (row?.inPlacePropagated !== true || row.requiresReplacement !== expected) {
          wrong.push([type, path.join('.'), value, row]);
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  describe('an instance reading its launch template beside other values', () => {
    const INSTANCE = 'AWS::EC2::Instance';
    const PARAMETERS = {
      Hidden: { Type: 'String', NoEcho: true },
      Public: { Type: 'String' },
    };
    const version = { 'Fn::GetAtt': ['Up', 'LatestVersionNumber'] };
    const ceilingFor = async (
      launchTemplate: unknown,
      up: { recorded: Record<string, unknown>; desired: Record<string, unknown> },
      fresh?: ReadonlySet<string>
    ): Promise<PropertyChange | undefined> =>
      rowOf(
        await diff(
          {
            Up: recordOf(LT, up.recorded, { LatestVersionNumber: '1' }),
            R: recordOf(INSTANCE, { LaunchTemplate: { LaunchTemplateName: '***', Version: '1' } }),
          },
          {
            Up: { Type: LT, Properties: up.desired },
            R: { Type: INSTANCE, Properties: { LaunchTemplate: launchTemplate } },
          } as Resources,
          PARAMETERS,
          fresh
        ),
        'LaunchTemplate'
      );
    const MOVED = {
      recorded: { LaunchTemplateData: { KeyName: 'a' } },
      desired: { LaunchTemplateData: { KeyName: 'b' } },
    };

    it.each([
      ['a public parameter', { LaunchTemplateName: { Ref: 'Public' }, Version: version }],
      ['a hidden parameter', { LaunchTemplateName: { Ref: 'Hidden' }, Version: version }],
      ['a selected value', { LaunchTemplateName: '***', Version: { 'Fn::Select': [0, [version]] } }],
    ])('shows the ceiling beside %s', async (_name, launchTemplate) => {
      expect((await ceilingFor(launchTemplate, MOVED))?.requiresReplacement).toBe(true);
    });

    it('raises none when only a hidden parameter is re-checked, as on every deploy', async () => {
      const unchanged = {
        recorded: { LaunchTemplateData: { KeyName: '***' } },
        desired: { LaunchTemplateData: { KeyName: { Ref: 'Hidden' } } },
      };
      const launchTemplate = { LaunchTemplateName: '***', Version: version };
      const row = await ceilingFor(launchTemplate, unchanged, new Set(['Hidden']));
      expect(row).toMatchObject({ inPlacePropagated: true, requiresReplacement: false });
    });

    it('raises it when the template also changes for real', async () => {
      const both = {
        recorded: { LaunchTemplateData: { KeyName: '***' }, VersionDescription: 'a' },
        desired: { LaunchTemplateData: { KeyName: { Ref: 'Hidden' } }, VersionDescription: 'b' },
      };
      const launchTemplate = { LaunchTemplateName: '***', Version: version };
      const row = await ceilingFor(launchTemplate, both, new Set(['Hidden']));
      expect(row?.requiresReplacement).toBe(true);
    });
  });

  describe('a row an earlier round added for a hidden value', () => {
    const PARAMETER = 'AWS::SSM::Parameter';
    const INSTANCE = 'AWS::EC2::Instance';
    const HIDDEN = { Hidden: { Type: 'String', NoEcho: true } };
    const version = { 'Fn::GetAtt': ['Up', 'LatestVersionNumber'] };
    /** `P` changes, so `Up` updates one round later, and `R` one round after that. */
    const chain = {
      recorded: {
        P: recordOf(PARAMETER, { Value: 'a' }, { Value: 'a' }),
        Up: recordOf(LT, { LaunchTemplateData: { KeyName: 'a' } }, { LatestVersionNumber: '1' }),
      },
      desired: {
        P: { Type: PARAMETER, Properties: { Value: 'b' } },
        Up: {
          Type: LT,
          Properties: { LaunchTemplateData: { KeyName: { 'Fn::GetAtt': ['P', 'Value'] } } },
        },
      },
    };

    it('takes the ceiling of a mover a later round finds', async () => {
      const changes = await diff(
        {
          ...chain.recorded,
          R: recordOf(INSTANCE, { LaunchTemplate: { LaunchTemplateName: '***', Version: '1' } }),
        },
        {
          ...chain.desired,
          R: {
            Type: INSTANCE,
            Properties: {
              LaunchTemplate: { LaunchTemplateName: { Ref: 'Hidden' }, Version: version },
            },
          },
        } as Resources,
        HIDDEN,
        new Set(['Hidden'])
      );
      const row = rowOf(changes, 'LaunchTemplate');
      expect(row?.requiresReplacement).toBe(true);
      expect(row?.noEchoPromoted).toBeUndefined();
    });

    it('takes it too after an attribute that repeats a hidden value', async () => {
      const changes = await diff(
        {
          ...chain.recorded,
          Holder: recordOf(PARAMETER, { Value: 'open' }, { Value: 'open' }),
          R: recordOf(INSTANCE, { LaunchTemplate: { LaunchTemplateName: 'open', Version: '1' } }),
        },
        {
          ...chain.desired,
          Holder: { Type: PARAMETER, Properties: { Value: { Ref: 'Hidden' } } },
          R: {
            Type: INSTANCE,
            Properties: {
              LaunchTemplate: {
                LaunchTemplateName: { 'Fn::GetAtt': ['Holder', 'Value'] },
                Version: version,
              },
            },
          },
        } as Resources,
        HIDDEN
      );
      expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(true);
    });

    it.each([
      ['only the masked leaf reads the mover', '1', false],
      ['a plain leaf reads one too', version, true],
    ])('judges a mask per leaf: %s', async (_name, desiredVersion, expected) => {
      const name = {
        'Fn::Join': [
          '-',
          [{ 'Fn::GetAtt': ['Holder', 'Value'] }, { 'Fn::GetAtt': ['P', 'Value'] }],
        ],
      };
      const changes = await diff(
        {
          ...chain.recorded,
          Holder: recordOf(PARAMETER, { Value: '***' }, { Value: '***' }),
          R: recordOf(INSTANCE, { LaunchTemplate: { LaunchTemplateName: '***-a', Version: '1' } }),
        },
        {
          ...chain.desired,
          Holder: { Type: PARAMETER, Properties: { Value: { Ref: 'Hidden' } } },
          R: {
            Type: INSTANCE,
            Properties: { LaunchTemplate: { LaunchTemplateName: name, Version: desiredVersion } },
          },
        } as Resources,
        HIDDEN
      );
      expect(rowOf(changes, 'LaunchTemplate')).toMatchObject({ requiresReplacement: expected });
    });
  });

  describe('only what the deploy can compare raises the ceiling', () => {
    const PARAMETER = 'AWS::SSM::Parameter';
    const getAtt = (id: string, attr: string) => ({ 'Fn::GetAtt': [id, attr] });
    const SECRET = '{{resolve:secretsmanager:s:SecretString:name}}';
    const cases: Array<
      [
        string,
        { recorded: Record<string, unknown>; desired: unknown; holder?: string; expected: boolean },
      ]
    > = [
      [
        'a selected object with an unchanged secret beside the version',
        {
          recorded: { LaunchTemplateName: SECRET, Version: '1' },
          desired: {
            'Fn::If': [
              'Use',
              { LaunchTemplateName: SECRET, Version: getAtt('P', 'Value') },
              { LaunchTemplateName: 'x', Version: '1' },
            ],
          },
          expected: true,
        },
      ],
      [
        'a selected item beside a hidden one that is not selected',
        {
          recorded: { LaunchTemplateName: 'n', Version: '1' },
          desired: {
            LaunchTemplateName: 'n',
            Version: { 'Fn::Select': [0, [getAtt('P', 'Value'), { Ref: 'Hidden' }]] },
          },
          expected: true,
        },
      ],
      [
        'a selected hidden item beside a moving one that is not selected',
        {
          recorded: { LaunchTemplateName: 'n', Version: '***' },
          desired: {
            LaunchTemplateName: 'n',
            Version: { 'Fn::Select': ['1', [getAtt('P', 'Value'), { Ref: 'Hidden' }]] },
          },
          expected: false,
        },
      ],
      [
        'a selected item after one that has no value',
        {
          recorded: { LaunchTemplateName: 'n', Version: '1' },
          desired: { LaunchTemplateName: 'n', Version: { 'Fn::Select': [0, [{ 'Fn::If': ['Use', { Ref: 'AWS::NoValue' }, '9'] }, getAtt('P', 'Value')]] } },
          holder: 'h',
          expected: true,
        },
      ],
      [
        'an item a public parameter selects beside a hidden one',
        {
          recorded: { LaunchTemplateName: 'n', Version: '1' },
          desired: { LaunchTemplateName: 'n', Version: { 'Fn::Select': [{ Ref: 'Index' }, [getAtt('P', 'Value'), getAtt('Holder', 'Value')]] } },
          holder: 'h',
          expected: true,
        },
      ],
      [
        'a Sub with a hidden variable its text never names',
        {
          recorded: { LaunchTemplateName: 'n', Version: '1' },
          desired: { LaunchTemplateName: 'n', Version: { 'Fn::Sub': ['${X}', { X: getAtt('P', 'Value'), Y: getAtt('Holder', 'Value') }] } },
          holder: 'h',
          expected: true,
        },
      ],
      [
        'a Sub whose text names a hidden variable',
        {
          recorded: { LaunchTemplateName: 'n', Version: '1h' },
          desired: { LaunchTemplateName: 'n', Version: { 'Fn::Sub': ['${X}${Y}', { X: getAtt('P', 'Value'), Y: getAtt('Holder', 'Value') }] } },
          holder: 'h',
          expected: false,
        },
      ],
      [
        'an unchanged Ref beside a hidden leaf that reads the mover',
        {
          recorded: { LaunchTemplateName: 'p', Version: '***1' },
          desired: {
            LaunchTemplateName: { Ref: 'P' },
            Version: { 'Fn::Join': ['', [getAtt('Holder', 'Value'), getAtt('P', 'Value')]] },
          },
          holder: '***',
          expected: false,
        },
      ],
      [
        'a leaf recorded plain that becomes hidden',
        {
          recorded: { LaunchTemplateName: 'open1', Version: '1' },
          desired: {
            LaunchTemplateName: {
              'Fn::Join': ['', [getAtt('Holder', 'Value'), getAtt('P', 'Value')]],
            },
            Version: '1',
          },
          holder: 'open',
          expected: false,
        },
      ],
    ];
    it.each(cases)('%s', async (_name, { recorded, desired, holder, expected }) => {
      const changes = await diff(
        {
          P: { ...recordOf(PARAMETER, { Value: '1' }, { Value: '1' }), physicalId: 'p' },
          Holder: recordOf(PARAMETER, { Value: holder ?? 'h' }, { Value: holder ?? 'h' }),
          R: recordOf('AWS::EC2::Instance', { LaunchTemplate: recorded }),
        },
        {
          P: { Type: PARAMETER, Properties: { Value: '2' } },
          Holder: { Type: PARAMETER, Properties: { Value: holder ? { Ref: 'Hidden' } : 'h' } },
          R: { Type: 'AWS::EC2::Instance', Properties: { LaunchTemplate: desired } },
        } as Resources,
        { Hidden: { Type: 'String', NoEcho: true }, Index: { Type: 'String', Default: '0' } },
        undefined,
        { Use: true }
      );
      expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(expected);
    });

    describe('a reader of an attribute a sibling resource moves', () => {
      const ip = { 'Fn::GetAtt': ['Up', 'PublicIp'] };
      const held = { 'Fn::GetAtt': ['Holder', 'Value'] };
      it.each<[string, unknown, unknown, boolean]>([
        ['joined with a hidden value', { 'Fn::Join': ['', [held, ip]] }, 'open1', false],
        ['in the taken Fn::If arm', { 'Fn::If': ['Use', ip, held] }, '1', true],
        ['in the arm that is not taken', { 'Fn::If': ['Use', held, ip] }, 'open', false],
        ['alone', ip, '1', true],
      ])('%s', async (_name, version, recordedVersion, expected) => {
        const mover = MOVERS['sibling resource'];
        const changes = await diff(
          {
            ...mover.recorded,
            Holder: recordOf(PARAMETER, { Value: 'open' }, { Value: 'open' }),
            R: recordOf('AWS::EC2::Instance', {
              LaunchTemplate: { LaunchTemplateName: 'open', Version: recordedVersion },
            }),
          },
          {
            ...mover.desired,
            Holder: { Type: PARAMETER, Properties: { Value: { Ref: 'Hidden' } } },
            R: {
              Type: 'AWS::EC2::Instance',
              Properties: { LaunchTemplate: { LaunchTemplateName: held, Version: version } },
            },
          } as Resources,
          { Hidden: { Type: 'String', NoEcho: true } },
          undefined,
          { Use: true }
        );
        expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(expected);
      });
    });

    it('raises an existing row when a later round finds its other upstream replaced', async () => {
      const mover = MOVERS['in-place update'];
      const changes = await diff(
        {
          ...mover.recorded,
          Assoc: recordOf('AWS::EC2::EIPAssociation', {
            AllocationId: 'a',
            InstanceId: 'AWS::EC2::Instance-id',
          }),
          Holder: recordOf(PARAMETER, { Value: 'open' }, { Value: 'open' }),
          Mid: recordOf('AWS::EC2::Instance', { LaunchTemplate: { Version: '1' } }),
          R: recordOf('AWS::EC2::Instance', {
            LaunchTemplate: { LaunchTemplateName: 'open', Version: 'AWS::EC2::Instance-id' },
          }),
        },
        {
          ...mover.desired,
          Assoc: {
            Type: 'AWS::EC2::EIPAssociation',
            Properties: { AllocationId: 'a', InstanceId: { Ref: 'R' } },
          },
          Holder: { Type: PARAMETER, Properties: { Value: { Ref: 'Hidden' } } },
          Mid: {
            Type: 'AWS::EC2::Instance',
            Properties: {
              LaunchTemplate: { Version: { 'Fn::GetAtt': ['Up', 'LatestVersionNumber'] } },
            },
          },
          R: {
            Type: 'AWS::EC2::Instance',
            Properties: {
              LaunchTemplate: {
                LaunchTemplateName: { 'Fn::GetAtt': ['Holder', 'Value'] },
                Version: { Ref: 'Mid' },
              },
            },
          },
        } as Resources,
        { Hidden: { Type: 'String', NoEcho: true } }
      );
      expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(true);
      expect(changes.get('Assoc')?.propertyChanges?.[0]).toMatchObject({
        path: 'InstanceId',
        requiresReplacement: true,
      });
    });

    it('raises none for an unmoved part beside one that joins a hidden value and a replaced id', async () => {
      const other = recordOf(PARAMETER, { Name: 'o', Value: 'v' }, { Value: 'v' });
      const changes = await diff(
        {
          P: { ...recordOf(PARAMETER, { Name: 'a', Value: 'v' }), physicalId: 'p' },
          Other: other,
          R: recordOf('AWS::EC2::Instance', {
            LaunchTemplate: { LaunchTemplateName: '***p', Version: 'v' },
          }),
        },
        {
          P: { Type: PARAMETER, Properties: { Name: 'b', Value: 'v' } },
          Other: { Type: PARAMETER, Properties: other.properties },
          R: {
            Type: 'AWS::EC2::Instance',
            Properties: {
              LaunchTemplate: {
                LaunchTemplateName: { 'Fn::Join': ['', [{ Ref: 'Hidden' }, { Ref: 'P' }]] },
                Version: { 'Fn::GetAtt': ['Other', 'Value'] },
              },
            },
          },
        } as Resources,
        { Hidden: { Type: 'String', NoEcho: true } }
      );
      expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(false);
    });

    it('raises a value joining a replaced upstream and a public parameter', async () => {
      const changes = await diff(
        {
          P: { ...recordOf(PARAMETER, { Name: 'a', Value: 'v' }), physicalId: 'p' },
          R: recordOf('AWS::EC2::Instance', { LaunchTemplate: { Version: 'p-***' } }),
        },
        {
          P: { Type: PARAMETER, Properties: { Name: 'b', Value: 'v' } },
          R: {
            Type: 'AWS::EC2::Instance',
            Properties: {
              LaunchTemplate: { Version: { 'Fn::Join': ['-', [{ Ref: 'P' }, { Ref: 'Public' }]] } },
            },
          },
        } as Resources,
        { Public: { Type: 'String' } }
      );
      expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(true);
    });

    it.each([
      ['a plain Ref', { Ref: 'P' }, true],
      ['a taken Fn::If', { 'Fn::If': ['Use', { Ref: 'P' }, 'x'] }, true],
      ['an Fn::If arm that is not taken', { 'Fn::If': ['Use', 'p', { Ref: 'P' }] }, false],
      ['a selected item', { 'Fn::Select': [0, [{ Ref: 'P' }, 'x']] }, true],
    ])('judges a replaced upstream by the same rule: %s', async (_name, version, expected) => {
      const launchTemplate = { LaunchTemplateName: '***', Version: 'p' };
      const changes = await diff(
        {
          P: { ...recordOf(PARAMETER, { Name: 'a', Value: 'v' }, { Value: 'v' }), physicalId: 'p' },
          R: recordOf('AWS::EC2::Instance', { LaunchTemplate: launchTemplate }),
        },
        {
          P: { Type: PARAMETER, Properties: { Name: 'b', Value: 'v' } },
          R: {
            Type: 'AWS::EC2::Instance',
            Properties: {
              LaunchTemplate: { LaunchTemplateName: { Ref: 'Hidden' }, Version: version },
            },
          },
        } as Resources,
        { Hidden: { Type: 'String', NoEcho: true } },
        undefined,
        { Use: true }
      );
      expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(expected);
    });

    it('raises a row that a replaced, unselected upstream added first', async () => {
      const changes = await diff(
        {
          P: recordOf(PARAMETER, { Name: 'a', Value: 'v' }, { Value: 'v' }),
          Up: recordOf(LT, { LaunchTemplateData: { E: 1 } }, { LatestVersionNumber: '1' }),
          R: recordOf('AWS::EC2::Instance', {
            LaunchTemplate: { LaunchTemplateName: 'fixed', Version: '1' },
          }),
        },
        {
          P: { Type: PARAMETER, Properties: { Name: 'b', Value: 'v' } },
          Up: { Type: LT, Properties: { LaunchTemplateData: { E: 2 } } },
          R: {
            Type: 'AWS::EC2::Instance',
            Properties: {
              LaunchTemplate: {
                LaunchTemplateName: { 'Fn::If': ['Use', { Ref: 'P' }, 'fixed'] },
                Version: getAtt('Up', 'LatestVersionNumber'),
              },
            },
          },
        } as Resources,
        undefined,
        undefined,
        { Use: false }
      );
      expect(rowOf(changes, 'LaunchTemplate')?.requiresReplacement).toBe(true);
    });
  });

  it('shares one verdict per property, and ignores a Condition arm that is not taken', () => {
    const PARAMETER = 'AWS::SSM::Parameter';
    const resources: Resources = {
      P0: { Type: PARAMETER, Properties: { Value: { Ref: 'Hidden' } } },
      Arm: {
        Type: PARAMETER,
        Properties: { Value: { 'Fn::If': ['Use', { Ref: 'Hidden' }, '2'] } },
      },
    } as Resources;
    for (let n = 1; n <= 60; n++) {
      const read = (k: number) => ({ 'Fn::GetAtt': [`P${Math.max(0, k)}`, 'Value'] });
      resources[`P${n}`] = {
        Type: PARAMETER,
        Properties: { Value: { 'Fn::Join': ['', [read(n - 1), read(n - 2)]] } },
      } as Resources[string];
    }
    const template = {
      Resources: resources,
      Parameters: { Hidden: { Type: 'String', NoEcho: 'true' } },
    } as unknown as CloudFormationTemplate;
    expect(secretEchoOracle(template, getAttRefsForPromotion)('P60', 'Value')).toBe(true);
    expect(secretEchoOracle(template, getAttRefsForPromotion, { Use: false })('Arm', 'Value')).toBe(false);
    expect(secretEchoOracle(template, getAttRefsForPromotion, { Use: true })('Arm', 'Value')).toBe(true);
  });
});
