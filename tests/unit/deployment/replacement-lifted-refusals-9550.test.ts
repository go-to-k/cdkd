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
import { NAME_DERIVED_READS } from '../../../src/deployment/propagated-name-replacement.js';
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

const CC_ROUTE = (): { provisionedBy: 'cc-api' } => ({ provisionedBy: 'cc-api' });

async function planCodeOf(plan: Plan): Promise<unknown[]> {
  const provider = { create: vi.fn(), update: vi.fn(), delete: vi.fn(), getAttribute: vi.fn() };
  const engine = new DeployEngine(
    {
      getState: vi.fn().mockResolvedValue({
        state: {
          version: STATE_SCHEMA_VERSION_CURRENT,
          region: REGION,
          stackName: 'S',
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
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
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
    await engine.deploy('S', plan.template);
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
      template,
      knownConditions: {},
      maskForLog: (text: string) => text,
      scope: { template, conditions: {}, stillUnknown: [] },
      options: { createRouteOf: CC_ROUTE as never },
    })
  ).blocking.join('\n');

/** Whether each entry point refuses `R`. */
const REFUSALS: Record<string, { reader: Reader; refuses: (plan: Plan) => Promise<boolean> }> = {
  'credential read': {
    reader: KEY,
    refuses: async (plan) => (await findCreateOnlyCredentialReads(plan)).unavailable.length > 0,
  },
  'credential read, cdkd diff': {
    reader: KEY,
    refuses: async ({ changes, resources, template }) =>
      (
        await deployRefusalWarnings(changes, resources, {
          template,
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
  ['stack prefix added', { type, nameRow: { newValue: `S-${OLD}` } }, false],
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

  it('reads no live model for a removal the rename lifts', async () => {
    const readModel = vi.fn().mockResolvedValue(undefined);
    const of = ({ changes, resources, template }: Plan) =>
      previewLiveHeldRemovals(changes, resources, CC_ROUTE as never, readModel, template);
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
