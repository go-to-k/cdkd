/**
 * go-to-k/cdkd#9550 (recurrence of #8687): a plan refusal that a replacement lifts must also be
 * lifted by a replacement that propagates from a renamed resource, whenever the plan proves it.
 *
 * Generated over every such refusal and each entry point that reaches it, every producer type
 * whose reads embed its name, every read shape and every kind of producer change. The last block
 * fails when a new caller judges certainty without the shared helper.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { findCreateOnlyCredentialReads } from '../../../src/deployment/create-only-credential-reads.js';
import {
  NAME_DERIVED_READS,
  planReplacesForCertain,
} from '../../../src/deployment/propagated-name-replacement.js';
import { SENT_NAME_REWRITTEN } from '../../../src/deployment/replacement-name-holder/name-keys.js';
import {
  generateResourceNameWithFallback,
  PATTERN_B_NAME_OPTIONS,
  withSkipPrefix,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';
import { findCcTopLevelRemovalRefusals } from '../../../src/provisioning/cc-top-level-removals.js';
import { findCcWriteOnlyRemovalRefusals } from '../../../src/provisioning/cc-write-only-removals.js';
import {
  deployRefusalWarnings,
  previewLiveHeldRemovals,
  previewTypeAndServiceTokenRefusals,
} from '../../../src/cli/commands/diff-recursive/refusals.js';
import { previewNodeRefusals } from '../../../src/cli/commands/diff-recursive/node-refusals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const REGION = 'us-east-1';
const STACK = 'S';
const OLD = 'old-name';
const NEW = 'new-name';

interface Plan {
  changes: Map<string, ResourceChange>;
  resources: Record<string, ResourceState>;
  template: CloudFormationTemplate;
}

/** A resource whose refusal a replacement lifts, and the change that raises the refusal. */
interface Reader {
  type: string;
  /** Create-only: reads the producer. */
  link: string;
  removed?: { property: string; value: unknown };
}

const KEY: Reader = { type: 'AWS::IAM::AccessKey', link: 'UserName' };
const TOP_LEVEL: Reader = {
  type: 'AWS::IAM::RolePolicy',
  link: 'RoleName',
  removed: { property: 'PolicyDocument', value: { Statement: [] } },
};
const WRITE_ONLY: Reader = {
  type: 'AWS::EKS::Addon',
  link: 'ClusterName',
  removed: { property: 'PodIdentityAssociations', value: [{ ServiceAccount: 'a' }] },
};

interface Producer {
  type: string;
  /** Undefined where the producer's name row is absent. */
  nameRow: Partial<PropertyChange> | undefined;
  templateName?: unknown;
  over?: Partial<ResourceChange>;
}

function planOf(reader: Reader, producer: Producer, read: unknown): Plan {
  const name = NAME_DERIVED_READS[producer.type]?.name ?? 'Name';
  const nameRow = producer.nameRow && {
    path: name,
    oldValue: OLD,
    newValue: NEW,
    requiresReplacement: true,
    ...producer.nameRow,
  };
  const recorded: Record<string, unknown> = {
    [reader.link]: OLD,
    ...(reader.removed && { [reader.removed.property]: reader.removed.value }),
  };
  const row = (resourceType: string, properties: Record<string, unknown>, extra = {}) =>
    ({
      physicalId: 'id',
      resourceType,
      properties,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
      ...extra,
    }) as ResourceState;
  return {
    changes: new Map<string, ResourceChange>([
      [
        'P',
        {
          logicalId: 'P',
          changeType: 'UPDATE',
          resourceType: producer.type,
          propertyChanges: [
            nameRow ?? { path: 'Other', oldValue: 'a', newValue: 'b', requiresReplacement: true },
          ],
          ...producer.over,
        },
      ],
      [
        'R',
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: reader.type,
          currentProperties: recorded,
          desiredProperties: { [reader.link]: read },
          propertyChanges: [
            {
              path: reader.link,
              oldValue: OLD,
              newValue: read,
              requiresReplacement: true,
              replacementPropagated: true,
            },
            ...(reader.removed
              ? [
                  {
                    path: reader.removed.property,
                    oldValue: reader.removed.value,
                    newValue: undefined,
                    requiresReplacement: false,
                  },
                ]
              : []),
          ],
        },
      ],
      ...(reader === KEY
        ? [
            [
              'Secret',
              {
                logicalId: 'Secret',
                changeType: 'CREATE',
                resourceType: 'AWS::SSM::Parameter',
                desiredProperties: { Value: { 'Fn::GetAtt': ['R', 'SecretAccessKey'] } },
              },
            ] as [string, ResourceChange],
          ]
        : []),
    ]),
    resources: {
      P: row(producer.type, { [name]: OLD }),
      R: row(
        reader.type,
        recorded,
        reader === KEY ? { attributes: { SecretAccessKey: '***' }, provisionedBy: 'sdk' } : {}
      ),
    },
    template: {
      Resources: {
        P: {
          Type: producer.type,
          Properties: {
            [name]: 'templateName' in producer ? producer.templateName : (nameRow?.newValue ?? OLD),
          },
        },
        R: { Type: reader.type, Properties: { [reader.link]: read } },
        ...(reader === KEY && {
          Secret: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Value: { 'Fn::GetAtt': ['R', 'SecretAccessKey'] } },
          },
        }),
      },
    },
  };
}

/** The readers go through Cloud Control; `userRoute` is the route of a user's next create. */
let userRoute: 'sdk' | 'cc-api' = 'sdk';
const CC_ROUTE = (input: { resourceType: string }): { provisionedBy: 'sdk' | 'cc-api' } => ({
  provisionedBy: input.resourceType === 'AWS::IAM::User' ? userRoute : 'cc-api',
});

async function planCodeOf(plan: Plan): Promise<unknown[]> {
  const provider = { create: vi.fn(), update: vi.fn(), delete: vi.fn(), getAttribute: vi.fn() };
  const engine = new DeployEngine(
    {
      getState: vi.fn().mockResolvedValue({
        state: {
          version: STATE_SCHEMA_VERSION_CURRENT,
          region: REGION,
          stackName: STACK,
          resources: plan.resources,
          outputs: {},
          lastModified: 0,
        },
        etag: 'e',
      }),
      saveState: vi.fn().mockResolvedValue('e2'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    {
      calculateDiff: vi.fn().mockResolvedValue(plan.changes),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: (changes: Map<string, ResourceChange>, type: string) =>
        [...changes.values()].filter((c) => c.changeType === type),
    } as never,
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: (input: { resourceType: string }) => ({ provider, ...CC_ROUTE(input) }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: true, forceStatefulRecreation: true } as never,
    REGION
  );
  const codes: unknown[] = [];
  try {
    await engine.deploy(STACK, plan.template);
  } catch (error) {
    for (let e: unknown = error; e instanceof Error; e = e.cause) {
      codes.push((e as { code?: unknown }).code);
    }
  }
  return codes;
}

const nodeRefusals = async ({ changes, resources, template }: Plan): Promise<string> =>
  (
    await previewNodeRefusals({
      changes,
      stateResources: resources,
      stackHasInstanceId: false,
      knownConditions: {},
      maskForLog: (text: string) => text,
      scope: { stackName: STACK, template, conditions: {}, stillUnknown: [] },
      options: { createRouteOf: CC_ROUTE as never },
    })
  ).blocking.join('\n');

/** Whether each entry point refuses `R`. */
const REFUSALS: Record<string, { reader: Reader; refuses: (plan: Plan) => Promise<boolean> }> = {
  'credential read': {
    reader: KEY,
    refuses: async (plan) => (await findCreateOnlyCredentialReads({ ...plan, stackName: STACK })).unavailable.length > 0,
  },
  'credential read, cdkd diff': {
    reader: KEY,
    refuses: async ({ changes, resources, template }) =>
      (
        await deployRefusalWarnings(changes, resources, {
          template,
          stackName: STACK,
          ccRouteUnavailableReason: undefined,
          conditionSettled: () => true,
          stackRegion: REGION,
        })
      )
        .join('\n')
        .includes('needs a credential AWS returns only when it is created'),
  },
  'top-level removal': {
    reader: TOP_LEVEL,
    refuses: async ({ changes, resources, template }) =>
      findCcTopLevelRemovalRefusals({
        changes,
        stateResources: resources,
        template,
        stackName: STACK,
        routesToCloudControl: () => true,
      }).length > 0,
  },
  'write-only removal': {
    reader: WRITE_ONLY,
    refuses: async ({ changes, resources, template }) =>
      findCcWriteOnlyRemovalRefusals({
        changes,
        stateResources: resources,
        template,
        stackName: STACK,
        routesToCloudControl: () => true,
      }).length > 0,
  },
  'top-level removal, cdkd diff': {
    reader: TOP_LEVEL,
    refuses: async (plan) => (await nodeRefusals(plan)).includes('PolicyDocument'),
  },
  'write-only removal, cdkd diff': {
    reader: WRITE_ONLY,
    refuses: async (plan) => (await nodeRefusals(plan)).includes('PodIdentityAssociations'),
  },
};

const RENAME: Partial<PropertyChange> = {};
const producersOf = (type: string): Array<[string, Producer, boolean]> => [
  ['renamed', { type, nameRow: RENAME }, true],
  ['replaced, name kept', { type, nameRow: undefined }, false],
  ['name removed', { type, nameRow: { newValue: undefined } }, false],
  ['name added', { type, nameRow: { oldValue: undefined } }, false],
  ['renamed in case only', { type, nameRow: { newValue: 'OLD-NAME' } }, false],
  ['renamed to a rewritten name', { type, nameRow: { newValue: 'new_name' } }, false],
  ['name from a parameter', { type, nameRow: RENAME, templateName: { Ref: 'N' } }, false],
  ['masked name', { type, nameRow: { newValue: '***' } }, false],
  ['name row a ceiling', { type, nameRow: { replacementPropagated: true } }, false],
  ['name row provisional', { type, nameRow: { provisionalReplacement: true } }, false],
  ['given a leading prefix', { type, nameRow: { newValue: `prod-${OLD}` } }, true],
  ['given the stack prefix', { type, nameRow: { newValue: `${STACK}-${OLD}` } }, true],
  ['stripped of a leading prefix', { type, nameRow: { newValue: 'name' } }, true],
  ['created', { type, nameRow: RENAME, over: { changeType: 'CREATE' } }, false],
  ['not changed', { type, nameRow: RENAME, over: { changeType: 'NO_CHANGE' } }, false],
  ['re-typed', { type, nameRow: RENAME, over: { resourceType: 'AWS::SNS::Subscription' } }, false],
];
const readsOf = (type: string): Array<[string, unknown, boolean]> => [
  ['Ref', { Ref: 'P' }, NAME_DERIVED_READS[type]!.ref],
  ...NAME_DERIVED_READS[type]!.attributes.flatMap((attribute): Array<[string, unknown, boolean]> => [
    [`GetAtt [${attribute}]`, { 'Fn::GetAtt': ['P', attribute] }, true],
    [`GetAtt "${attribute}"`, { 'Fn::GetAtt': `P.${attribute}` }, true],
  ]),
  ['another attribute', { 'Fn::GetAtt': ['P', 'NotNameDerived'] }, false],
  ['Fn::Sub', { 'Fn::Sub': '${P}' }, false],
  ['Fn::Join', { 'Fn::Join': ['', [{ Ref: 'P' }]] }, false],
  ['Fn::If', { 'Fn::If': ['C', { Ref: 'P' }, 'x'] }, false],
];

const TYPES = Object.keys(NAME_DERIVED_READS);

describe('a proven replacement lifts every plan refusal a replacement lifts (go-to-k/cdkd#9550)', () => {
  it('covers a real population', () => {
    expect(TYPES.length).toBeGreaterThanOrEqual(12);
    expect(TYPES).toContain('AWS::IAM::User');
  });

  for (const [name, { reader, refuses }] of Object.entries(REFUSALS)) {
    it.each(TYPES)(`${name}: reads of a renamed %s`, async (type) => {
      const wrong: string[] = [];
      let lifted = 0;
      for (const [producerLabel, producer, renames] of producersOf(type)) {
        for (const [readLabel, read, listed] of readsOf(type)) {
          const expected = !(renames && listed);
          if (!expected) lifted++;
          if ((await refuses(planOf(reader, producer, read))) !== expected) {
            wrong.push(`${producerLabel}, ${readLabel}: expected ${expected ? 'refused' : 'lifted'}`);
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(lifted).toBeGreaterThanOrEqual(3);
    });
  }

  it.each<[string, Reader, string]>([
    ['credential read', KEY, 'CREATE_ONLY_CREDENTIAL_UNAVAILABLE'],
    ['top-level removal', TOP_LEVEL, 'CC_TOP_LEVEL_REMOVAL_REFUSED'],
    ['write-only removal', WRITE_ONLY, 'CC_WRITE_ONLY_REMOVAL_REFUSED'],
  ])('%s: the deploy plan refuses a kept name and lets a rename through', async (_l, reader, code) => {
    const type = 'AWS::IAM::User';
    const of = (producer: Producer) => planCodeOf(planOf(reader, producer, { Ref: 'P' }));
    expect(await of({ type, nameRow: undefined })).toContain(code);
    expect(await of({ type, nameRow: RENAME })).toEqual([]);
  });

  /** Made as `S-old-name` in the prefix mode, and now declared `S-old-name`. */
  it.each(['sdk', 'cc-api'] as const)(
    'asks for the route of the next create in the prefix mode (%s)',
    async (route) => {
      userRoute = route;
      try {
        const prefixed = `${STACK}-${OLD}`;
        const of = (reader: Reader): Plan => {
          const plan = planOf(
            reader,
            { type: 'AWS::IAM::User', nameRow: { newValue: prefixed } },
            { Ref: 'P' }
          );
          plan.changes.get('R')!.propertyChanges![0]!.oldValue = prefixed;
          return plan;
        };
        await withSkipPrefix(false, async () => {
          for (const [reader, code, property] of [
            [KEY, 'CREATE_ONLY_CREDENTIAL_UNAVAILABLE', undefined],
            [TOP_LEVEL, 'CC_TOP_LEVEL_REMOVAL_REFUSED', 'PolicyDocument'],
            [WRITE_ONLY, 'CC_WRITE_ONLY_REMOVAL_REFUSED', 'PodIdentityAssociations'],
          ] as const) {
            const refused = route === 'cc-api';
            expect((await planCodeOf(of(reader))).includes(code), code).toBe(refused);
            if (property === undefined) continue;
            expect((await nodeRefusals(of(reader))).includes(property), property).toBe(refused);
          }
        });
      } finally {
        userRoute = 'sdk';
      }
    }
  );

  it('reads no live model for a removal the rename lifts', async () => {
    const readModel = vi.fn().mockResolvedValue(undefined);
    const of = ({ changes, resources, template }: Plan) =>
      previewLiveHeldRemovals(changes, resources, CC_ROUTE as never, readModel, {
        template,
        stackName: STACK,
      });
    const unread: Reader = {
      type: 'AWS::Athena::DataCatalog',
      link: 'Name',
      removed: { property: 'ConnectionType', value: 'MYSQL' },
    };
    const planned = (nameRow: Producer['nameRow']): Plan => {
      const plan = planOf(unread, { type: 'AWS::IAM::User', nameRow }, { Ref: 'P' });
      plan.resources['R']!.ccReadModelOmittedKeys = ['ConnectionType'];
      return plan;
    };
    await of(planned(undefined));
    expect(readModel).toHaveBeenCalledTimes(1);
    readModel.mockClear();
    await of(planned(RENAME));
    expect(readModel).not.toHaveBeenCalled();
  });

  it('keeps the refusal where the caller has no template to prove from', () => {
    const { changes, resources } = planOf(
      TOP_LEVEL,
      { type: 'AWS::IAM::User', nameRow: RENAME },
      { Ref: 'P' }
    );
    const { blocking } = previewTypeAndServiceTokenRefusals(
      changes,
      resources,
      (text: string) => text,
      CC_ROUTE as never
    );
    expect(blocking.join('\n')).toContain('PolicyDocument');
  });
});

const PREFIXED_TYPES = TYPES.filter((type) => Object.hasOwn(PATTERN_B_NAME_OPTIONS, type));

/**
 * Old name x new name x prefix off/on when the resource was made x prefix mode and route of the
 * next create x producer type. The expected answer comes from the names the provider sends, not from
 * the helper: the read moves in every mode the next create may run in, or it is not proven.
 */
describe('a rename is proven exactly where the physical name moves (go-to-k/cdkd#9550)', () => {
  // The hyphen sits where the cut falls, so the cut name is 63 characters, within the proven length.
  const LONG = `${'x'.repeat(48)}-${'y'.repeat(12)}`;
  const NAMES = [
    'ci-user', 'prod-ci-user', 'ci', 'myci', 'user', 'CI-USER',
    'Stack-ci-user', 'stack-ci-user', 'Stack-Stack-ci-user', 'Other-ci-user', LONG,
    // What the prefix makes of LONG once it is cut to the length limit.
    ...PREFIXED_TYPES.map((type) => sentName(type, LONG, 'Stack', false)),
  ].filter((name, i, all) => all.indexOf(name) === i);

  function sentName(type: string, declared: string, stackName: string, skip: boolean): string {
    const options = PATTERN_B_NAME_OPTIONS[type];
    if (options === undefined) return declared;
    return withStackScope({ stackName, stackInstanceId: undefined, nameGenerations: undefined }, () =>
      withSkipPrefix(skip, () => generateResourceNameWithFallback(declared, 'P', options))
    );
  }

  /** The prefix mode of the running command, and the route of the next create. */
  const RUNS: Array<{ skip: boolean | undefined; route: 'sdk' | 'cc-api' | undefined }> = [
    undefined,
    true,
    false,
  ].flatMap((skip) => [undefined, 'sdk' as const, 'cc-api' as const].map((route) => ({ skip, route })));

  const proves = (
    type: string,
    oldName: string,
    newName: string,
    recorded: string,
    stackName?: string,
    { skip, route }: (typeof RUNS)[number] = { skip: undefined, route: undefined }
  ) => {
    const plan = planOf(KEY, { type, nameRow: { oldValue: oldName, newValue: newName } }, { Ref: 'P' });
    const row = plan.changes.get('R')!.propertyChanges![0]!;
    row.oldValue = recorded;
    const ask = () =>
      planReplacesForCertain('R', {
        ...plan,
        stackName,
        ...(route !== undefined && { createsWithSdk: (id: string) => id === 'P' && route === 'sdk' }),
      });
    return skip === undefined ? ask() : withSkipPrefix(skip, ask);
  };

  it('covers both kinds of type', () => {
    expect(PREFIXED_TYPES).toEqual(['AWS::IAM::Role', 'AWS::IAM::User']);
    expect(PREFIXED_TYPES).toEqual(TYPES.filter((type) => Object.hasOwn(SENT_NAME_REWRITTEN, type)));
  });

  it.each(TYPES)('%s', (type) => {
    const wrong: string[] = [];
    const seen = { proven: 0, unproven: 0 };
    for (const stackName of ['Stack', 'Parent~Child']) {
      for (const oldName of NAMES) {
        for (const newName of NAMES) {
          if (oldName === newName) continue;
          for (const madeWithout of [true, false]) {
            const recorded = sentName(type, oldName, stackName, madeWithout);
            for (const ran of RUNS) {
              const bare = sentName(type, newName, stackName, true);
              const prefixed = sentName(type, newName, stackName, false);
              const next =
                ran.skip === true
                  ? [bare]
                  : ran.skip === false && ran.route === 'sdk'
                    ? [prefixed]
                    : [bare, prefixed];
              const expected = next.every((name) => name.toLowerCase() !== recorded.toLowerCase());
              seen[expected ? 'proven' : 'unproven']++;
              if (proves(type, oldName, newName, recorded, stackName, ran) !== expected) {
                wrong.push(
                  `${stackName}: ${oldName} -> ${newName}, recorded ${recorded}, ${JSON.stringify(ran)}`
                );
              }
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(seen.proven).toBeGreaterThan(100);
    expect(seen.unproven).toBeGreaterThanOrEqual(4);
  });

  it.each([
    ['a prefix added', 'ci-user', 'prod-ci-user', true],
    ['a prefix with no hyphen added', 'ci', 'myci', true],
    ['a prefix dropped', 'prod-ci-user', 'ci-user', true],
    ['the stack prefix added', 'ci-user', 'Stack-ci-user', true],
    ['the stack prefix dropped', 'Stack-ci-user', 'ci-user', false],
  ])('AWS::IAM::User, %s', (_label, oldName, newName, expected) => {
    expect(proves('AWS::IAM::User', oldName, newName, oldName, 'Stack')).toBe(expected);
  });

  it('does not prove a type that takes the prefix when the stack name is not given', () => {
    for (const type of TYPES) {
      expect(proves(type, 'ci', 'other', 'ci'), type).toBe(!PREFIXED_TYPES.includes(type));
    }
  });

  it('does not prove a rename when the recorded read holds neither form of the old name', () => {
    for (const type of TYPES) {
      expect(proves(type, 'ci', 'other', 'someone-else', 'Stack'), type).toBe(false);
    }
  });
});

/** These only label a row, so a missed proof costs wording, never a refusal. */
const LABELS_ONLY = [
  'src/cli/commands/diff-recursive/routes.ts',
  'src/deployment/deploy-engine/provision.ts',
];

it('no other caller judges a certain replacement without the propagated proof', () => {
  const root = join(__dirname, '../../..');
  const users = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => `src/${file}`)
    .filter((file) => /\bupdateReplacesForCertain\(/.test(readFileSync(join(root, file), 'utf8')));
  expect(users.sort()).toEqual(
    [
      ...LABELS_ONLY,
      'src/analyzer/replacement-certainty.ts',
      'src/deployment/propagated-name-replacement.ts',
    ].sort()
  );
});
