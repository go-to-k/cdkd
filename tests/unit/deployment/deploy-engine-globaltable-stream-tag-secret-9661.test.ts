/**
 * A secret in the tags of a replica and of its stream, or in a replica's key, through a deploy, a failed update and a
 * rollback: no state or journal write holds its text, and no call sends the mask or the reference.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const say = (text: unknown): void => void lines.push(String(text));
  const logger = { debug: say, info: say, warn: say, error: say, child: () => logger };
  return { getLogger: () => logger };
});
const NOW = vi.hoisted(() => 'current-secret-5f0a');
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    middlewareStack = { add: () => undefined, use: () => undefined };
    send = async (): Promise<unknown> => ({ SecretString: JSON.stringify({ pw: NOW }) });
  },
}));
const aws = vi.hoisted(() => ({
  send: undefined as unknown as (region: string, command: never) => Promise<unknown>,
}));
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DynamoDBClient: class {
    region: string;
    config: { region: () => Promise<string> };
    constructor(options: { region?: string } = {}) {
      this.region = options.region ?? 'us-east-1';
      this.config = { region: async () => this.region };
    }
    send(command: never): Promise<unknown> {
      return aws.send(this.region, command);
    }
    destroy(): void {}
  },
}));

import { redactForState, withStoredReferencePositionsMasked } from '../../../src/deployment/secret-redaction.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import {
  answer, LOCAL, newWorld, REMOTE, streamArn, tableArn, TYPE, type Bag, type Tag, type World,
} from '../cli/_globaltable-drift-world-9661.js';

const REF = '{{resolve:secretsmanager:s:SecretString:pw}}';
const [OLD, HAND] = ['old-secret-31c7', 'hand-secret-88e2'];
const tag = (Key: string, Value: unknown): Tag => ({ Key, Value: Value as string });
const FORMS: Record<string, { recorded: string; desired: unknown; live: (secret: string) => string }> = {
  'a reference': { recorded: REF, desired: REF, live: (secret) => secret },
  'text around a reference': { recorded: `a-${REF}`, desired: `a-${REF}`, live: (secret) => `a-${secret}` },
  'a NoEcho parameter': { recorded: '***', desired: { Ref: 'Pw' }, live: (secret) => secret },
};
const BASELINES = ['a baseline', 'a baseline of an older cdkd', 'no baseline'] as const;
const HELD: Record<string, string> = { 'as deployed': NOW, 'rotated since': OLD, 'edited by hand': HAND };
const OUTCOMES = ['deploy', 'failed update', 'rollback'] as const;

let world: World;
const setTags = (arn: string, region: string, tags: Tag[]): void =>
  void world.regions[region]!.tags.set(arn, tags);
/** The template lists the replicas and the tags in another order than AWS. */
const tableOf = (secret: unknown, team: string, isKey: boolean): Bag => ({
  TableName: 'gt',
  BillingMode: 'PAY_PER_REQUEST',
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
  Replicas: [
    {
      ...{ Region: REMOTE, Tags: [tag('team', team)] },
      ...(isKey && { SSESpecification: { KMSMasterKeyId: secret } }),
    },
    {
      Region: LOCAL,
      Tags: [tag('token', secret), tag('team', team)],
      ReplicaStreamSpecification: { Tags: [tag('token', secret), tag('team', team)] },
    },
  ],
});
const SECRET_LEAVES = [
  ['Replicas', 1, 'Tags', 0, 'Value'],
  ['Replicas', 1, 'ReplicaStreamSpecification', 'Tags', 0, 'Value'],
];

const KEY_LEAF = ['Replicas', 0, 'SSESpecification', 'KMSMasterKeyId'];

beforeEach(() => {
  lines.length = 0;
  world = newWorld([LOCAL, REMOTE]);
  aws.send = (region, command) => answer(world, region, command);
});

async function run(form: string, baseline: (typeof BASELINES)[number], held: string, outcome: (typeof OUTCOMES)[number], isKey = false) {
  const { recorded, desired, live } = FORMS[form]!;
  const provider = Object.assign(new DynamoDBGlobalTableProvider(), { tagsBaselineRereadDelaysMs: [0, 0] });
  const properties = tableOf(recorded, 'red', isKey);
  const setLive = (secret: string): void => {
    const tags = [tag('team', 'red'), tag('token', live(secret))];
    setTags(tableArn(LOCAL), LOCAL, tags);
    setTags(streamArn(LOCAL), LOCAL, tags);
    setTags(tableArn(REMOTE), REMOTE, [tag('team', 'red')]);
    if (isKey) {
      for (const one of Object.values(world.regions)) one.tableClass = 'STANDARD';
      world.regions[REMOTE]!.kmsKey = live(secret);
    }
  };
  setLive(NOW);
  const read = (await provider.readCurrentState('gt', 'T', TYPE, properties)) as Bag;
  const observed = JSON.parse(JSON.stringify(read).replaceAll(live(NOW), recorded)) as Bag;
  if (baseline === 'a baseline of an older cdkd') {
    for (const replica of observed['Replicas'] as Bag[]) delete replica['ReplicaStreamSpecification'];
  }
  setLive(held);
  world.calls.length = 0;
  const isNoEcho = form.startsWith('a NoEcho');
  const other = { physicalId: 'o', resourceType: 'AWS::SSM::Parameter', properties: { Value: '1' }, attributes: {}, dependencies: [] };
  const state = {
    ...{ version: 9, region: LOCAL, stackName: 'S', outputs: {}, lastModified: 1 },
    resources: {
      T: {
        ...{ physicalId: 'gt', resourceType: TYPE, provisionedBy: 'sdk', properties, attributes: {}, dependencies: [] },
        ...(baseline !== 'no baseline' && { observedProperties: observed }),
        ...(isNoEcho && { noEchoLeaves: [...SECRET_LEAVES, ...(isKey ? [KEY_LEAF] : [])] }),
      },
      Other: other,
    },
  } as unknown as StackState;
  const wanted = tableOf(desired, 'blue', isKey);
  const change = (logicalId: string, resourceType: string, from: Bag, to: Bag, path: string): ResourceChange =>
    ({
      ...{ logicalId, resourceType, changeType: 'UPDATE', currentProperties: from, desiredProperties: to },
      propertyChanges: [{ path, oldValue: from[path], newValue: to[path], requiresReplacement: false }],
    }) as ResourceChange;
  const changes = new Map([
    ['T', change('T', TYPE, properties, wanted, 'Replicas')],
    ...(outcome === 'rollback'
      ? [['Other', change('Other', other.resourceType, other.properties, { Value: '2' }, 'Value')] as const]
      : []),
  ]);
  if (outcome === 'failed update') {
    let count = 0;
    world.refuse = (_region, name, input) =>
      name === 'TagResourceCommand' && input['ResourceArn'] === streamArn(LOCAL) && count++ === 0
        ? Object.assign(new Error('no'), { name: 'ValidationException' })
        : undefined;
  }
  const failing = {
    update: async () => Promise.reject(new Error('refused')),
    readCurrentState: async () => ({ Value: '1' }),
  };
  const providerOf = (type: string) => (type === TYPE ? provider : failing);
  const stored: unknown[] = [];
  const store = async (...args: unknown[]): Promise<string> => {
    stored.push(JSON.parse(JSON.stringify(args)));
    return 'e2';
  };
  const engine = new DeployEngine(
    {
      ...{ listStacks: async () => [], getState: async () => ({ state, etag: 'e' }), saveState: store },
      ...{ loadRollbackJournal: async () => null, purgeRollbackJournalVersions: async () => undefined },
      ...{ rollbackJournalReadAbsent: () => false, warmConnections: async () => undefined },
      ...{ appendRollbackJournalSegment: store, popRollbackJournalSegment: async () => undefined },
      deleteRollbackJournal: async () => undefined,
    } as never,
    { acquireLockWithRetry: async () => true, listRetiringExports: async () => undefined, releaseLock: async () => undefined } as never,
    {
      ...{ buildGraph: () => ({}), getDirectDependencies: () => [] },
      getExecutionLevels: () => (outcome === 'rollback' ? [['T'], ['Other']] : [['T']]),
    } as never,
    {
      ...{ calculateDiff: async () => changes, hasChanges: () => true },
      filterByType: (all: Map<string, ResourceChange>, type: string) => [...all.values()].filter((one) => one.changeType === type),
    } as never,
    {
      ...{ hasProvider: () => true, getProvider: providerOf, getRegisteredTypes: () => [] },
      getProviderFor: ({ resourceType }: { resourceType: string }) => ({ provider: providerOf(resourceType), provisionedBy: 'sdk' }),
      ...{ validateResourceTypes: () => undefined, validateResourceProperties: () => undefined },
      getAllowedUnsupportedProperties: () => new Set<string>(),
    } as never,
    { dryRun: false, captureObservedState: true, ...(isNoEcho && { parameters: { Pw: NOW } }) } as never,
    LOCAL
  );
  const failure: unknown = await engine
    .deploy('S', {
      ...(isNoEcho && { Parameters: { Pw: { Type: 'String', NoEcho: true } } }),
      Resources: {
        T: { Type: TYPE, Properties: wanted },
        Other: { Type: other.resourceType, Properties: { Value: outcome === 'rollback' ? '2' : '1' } },
      },
    } as never)
    .then(() => undefined, (error: unknown) => error);
  return { failure, stored };
}

const rows = Object.keys(FORMS).flatMap((form) =>
  BASELINES.flatMap((baseline) =>
    Object.keys(HELD).flatMap((held) => OUTCOMES.map((outcome) => [form, baseline, held, outcome] as const))
  )
);
describe('a deploy of a table whose stream tags hold a secret', () => {
  it.each(rows)('%s, %s, %s: %s', async (form, baseline, held, outcome) => {
    const { failure, stored } = await run(form, baseline, HELD[held]!, outcome);
    expect(failure === undefined, String(failure)).toBe(outcome === 'deploy');
    expect(stored.length).toBeGreaterThan(0);
    const text = JSON.stringify([stored, lines]);
    expect([NOW, OLD, HAND].filter((secret) => text.includes(secret))).toEqual([]);
    const sent = world.calls.filter(({ name }) => /^(Tag|Untag|Update)/.test(name));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter(({ input }) => /resolve:|\*\*\*/.test(JSON.stringify(input)))).toEqual([]);
    const live = world.regions[LOCAL]!.tags.get(streamArn(LOCAL))!;
    expect(live.find(({ Key }) => Key === 'team')!.Value).toBe(outcome === 'deploy' ? 'blue' : 'red');
    if (outcome !== 'deploy') return;
    // The deploy records both members, so that drift compares them from now on.
    const next = (stored.at(-1) as unknown[])[2] as StackState;
    const replica = (next.resources['T']!.observedProperties!['Replicas'] as Bag[]).find(({ Region }) => Region === LOCAL)!;
    const tags = [tag('team', 'blue'), tag('token', FORMS[form]!.recorded)];
    expect([replica['Tags'], replica['ReplicaStreamSpecification']]).toEqual([tags, { Tags: tags }]);
  });

  it.each(rows)('or the key of a replica: %s, %s, %s: %s', async (form, baseline, held, outcome) => {
    const { stored } = await run(form, baseline, HELD[held]!, outcome, true);
    const text = JSON.stringify([stored, lines]);
    expect([NOW, OLD, HAND].filter((secret) => text.includes(secret))).toEqual([]);
    const sent = world.calls.filter(({ name }) => /^(Tag|Untag|Update)/.test(name));
    expect(sent.filter(({ input }) => /resolve:|\*\*\*/.test(JSON.stringify(input)))).toEqual([]);
    const records = (stored as unknown[][]).flatMap((args) => {
      const replicas = (args[2] as StackState | undefined)?.resources?.['T']?.observedProperties?.['Replicas'];
      return replicas === undefined ? [] : [replicas as Bag[]];
    });
    // Without a baseline nothing vouches for the text beside a reference that AWS holds changed.
    if (form.startsWith('text') && baseline === 'no baseline' && held !== 'as deployed' && outcome === 'deploy') {
      expect(records.at(-1)).toEqual(['***', '***']);
      return;
    }
    if (outcome === 'deploy' || baseline !== 'no baseline') expect(records.length).toBeGreaterThan(0);
    for (const replicas of records) {
      expect(replicas.map(({ TableClass }) => TableClass)).toEqual(['STANDARD', 'STANDARD']);
      expect(replicas.find(({ Region }) => Region === REMOTE)!['SSESpecification']).toEqual({ KMSMasterKeyId: FORMS[form]!.recorded });
      const local = replicas.find(({ Region }) => Region === LOCAL)!;
      if (outcome !== 'deploy' && baseline === 'a baseline') expect(local['ReplicaStreamSpecification']).toBeDefined();
    }
  });
});

describe('the replicas of a global table are paired by Region', () => {
  const source = {
    Replicas: [
      { Region: REMOTE, DeletionProtectionEnabled: false, SSESpecification: { KMSMasterKeyId: REF } },
      { Region: LOCAL, SSESpecification: { KMSMasterKeyId: 'key-of-local' } },
    ],
  };
  // AWS has the other order, and a member someone edited, so that nothing else pairs the items.
  const live = {
    Replicas: [
      { Region: LOCAL, SSESpecification: { KMSMasterKeyId: 'key-of-local' }, TableClass: 'STANDARD' },
      { Region: REMOTE, DeletionProtectionEnabled: true, SSESpecification: { KMSMasterKeyId: OLD }, TableClass: 'STANDARD' },
    ],
  };
  const paired = structuredClone(live);
  paired.Replicas[1]!.SSESpecification.KMSMasterKeyId = REF;
  const secrets = new Map([[NOW, REF]]);
  const contexts: Record<string, (resourceType: string) => unknown> = {
    ...Object.fromEntries(
      (['state-baseline', 'state-readback'] as const).map((provenance) => [
        provenance,
        (resourceType: string) => redactForState(live, { provenance, secrets: new Map(), source, resourceType }),
      ])
    ),
    ...Object.fromEntries(
      (['state-derived', 'template-sourced'] as const).map((provenance) => [
        provenance,
        (resourceType: string) =>
          redactForState(live, { provenance, secrets, source, resourceType, generation: 'unproven' }),
      ])
    ),
    'the stored references': (resourceType) =>
      withStoredReferencePositionsMasked({ resourceType, properties: source, observedProperties: live }).observedProperties,
  };
  it.each(Object.keys(contexts))('%s', (name) => {
    expect(contexts[name]!(TYPE)).toEqual(paired);
    expect(contexts[name]!('AWS::SSMIncidents::ReplicationSet')).not.toEqual(paired);
  });

  it('so a copy of the secret at another place is found', () => {
    const copied = { ...live, Echo: OLD };
    const redact = (resourceType: string) =>
      redactForState(copied, { provenance: 'state-baseline', secrets: new Map(), source, resourceType });
    expect(redact(TYPE)).toEqual({ ...paired, Echo: REF });
  });
});
