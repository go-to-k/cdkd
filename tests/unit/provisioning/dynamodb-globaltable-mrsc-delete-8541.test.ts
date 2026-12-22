/**
 * go-to-k/cdkd#8541 -- a global table in multi-Region strong consistency
 * (MRSC) refuses the removal of one replica alone, and Cloud Control's
 * handler, given the identifier only, removed them one at a time, so
 * `cdkd destroy` failed and left the table and its replicas.
 *
 * CloudFormation's stack delete (measured with CloudTrail, us-east-1,
 * 2026-12-17) sends ONE `UpdateTable` naming every other replica
 * (`ReplicaUpdates`) and every witness (`GlobalTableWitnessUpdates`), then
 * the table goes, and no scaling target is left in any region.
 *
 * The cases drive a fake DynamoDB that enforces those rules across regions
 * (a strong table refuses any drop that leaves a replica or witness behind;
 * an eventually consistent one refuses more than one replica per call;
 * `DeleteTable` refuses while a replica or witness remains) over the whole
 * input space -- every home region, three replicas or two plus a witness,
 * eventually consistent tables of one to three replicas, auto-scaling and
 * replica protection on and off -- and assert the END STATE: no table,
 * witness or scaling target anywhere, through both the SDK provider and the
 * Cloud Control route.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

interface FakeWorld {
  name: string;
  /** Region -> that copy's deletion protection. */
  tables: Map<string, boolean>;
  witnesses: Set<string>;
  strong: boolean;
  indexes: string[];
  /** Region -> `<resourceId>|<dimension>` registered there. */
  targets: Map<string, Set<string>>;
  /** Describes a dropped witness stays listed for (AWS removes it asynchronously). */
  witnessLinger: number;
  dyingWitnesses: Map<string, number>;
  /** The same for a dropped replica, still listed `DELETING` by the source table. */
  replicaLinger: number;
  dyingReplicas: Map<string, number>;
  /** Commands that answer ThrottlingException once, armed when a drop is accepted. */
  throttleAfterDrop: Set<string>;
  armed: Set<string>;
  /** Regions holding an unrelated, ACTIVE table of the same name. */
  standalone: Set<string>;
  calls: Array<{ region: string; command: string; input: Record<string, unknown> }>;
}

const h = vi.hoisted(() => ({
  world: undefined as unknown as FakeWorld,
  ambientRegion: 'us-east-1',
  ccRegion: 'us-east-1',
  ccSend: undefined as unknown as (command: unknown) => Promise<unknown>,
}));

function awsError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

async function dynamoSend(region: string, command: { input: Record<string, unknown> }) {
  const { ResourceNotFoundException } = await vi.importActual<
    typeof import('@aws-sdk/client-dynamodb')
  >('@aws-sdk/client-dynamodb');
  const w = h.world;
  const name = command.constructor.name;
  const input = command.input;
  w.calls.push({ region, command: name, input });
  const gone = () =>
    new ResourceNotFoundException({ message: `Table: ${w.name} not found`, $metadata: {} });
  if (
    input['TableName'] === w.name &&
    !w.tables.has(region) &&
    w.standalone.has(region) &&
    name === 'DescribeTableCommand'
  ) {
    return { Table: { TableName: w.name, TableId: 'other-table', TableStatus: 'ACTIVE' } };
  }
  if (input['TableName'] !== w.name || !w.tables.has(region)) throw gone();
  if (w.armed.delete(name)) throw awsError('ThrottlingException', 'Rate exceeded');
  if (name === 'DescribeTableCommand') {
    for (const dying of [w.dyingWitnesses, w.dyingReplicas]) {
      for (const [r, left] of [...dying]) {
        if (left <= 0) dying.delete(r);
        else dying.set(r, left - 1);
      }
    }
    return {
      Table: {
        TableName: w.name,
        TableId: 'table-id-1',
        TableStatus: 'ACTIVE',
        DeletionProtectionEnabled: w.tables.get(region),
        // Measured: a strong table stripped of every replica and witness
        // reports no MultiRegionConsistency at all.
        ...(w.strong &&
        (w.tables.size > 1 || w.witnesses.size > 0 || w.dyingReplicas.size + w.dyingWitnesses.size > 0)
          ? { MultiRegionConsistency: 'STRONG' }
          : w.strong
            ? {}
            : { MultiRegionConsistency: 'EVENTUAL' }),
        Replicas: [...w.tables.keys()]
          .filter((r) => r !== region)
          .map((r) => ({ RegionName: r, ReplicaStatus: 'ACTIVE' }))
          .concat([...w.dyingReplicas.keys()].map((r) => ({ RegionName: r, ReplicaStatus: 'DELETING' }))),
        GlobalTableWitnesses: [
          ...[...w.witnesses].map((r) => ({ RegionName: r, WitnessStatus: 'ACTIVE' })),
          ...[...w.dyingWitnesses.keys()].map((r) => ({ RegionName: r, WitnessStatus: 'DELETING' })),
        ],
        GlobalSecondaryIndexes: w.indexes.map((i) => ({ IndexName: i, IndexStatus: 'ACTIVE' })),
      },
    };
  }
  if (name === 'UpdateTableCommand') {
    if (typeof input['DeletionProtectionEnabled'] === 'boolean') {
      w.tables.set(region, input['DeletionProtectionEnabled']);
      return {};
    }
    const drops = ((input['ReplicaUpdates'] ?? []) as Array<{ Delete?: { RegionName: string } }>)
      .map((u) => u.Delete?.RegionName)
      .filter((r): r is string => r !== undefined);
    const witnessDrops = (
      (input['GlobalTableWitnessUpdates'] ?? []) as Array<{ Delete?: { RegionName: string } }>
    )
      .map((u) => u.Delete?.RegionName)
      .filter((r): r is string => r !== undefined);
    if (input['ReplicaUpdates'] !== undefined && drops.length === 0) {
      // The API's minimum length for ReplicaUpdates is 1.
      throw awsError('ValidationException', '1 validation error detected: ReplicaUpdates');
    }
    if (w.strong) {
      const others = [...w.tables.keys()].filter((r) => r !== region).sort();
      if (
        JSON.stringify([...drops].sort()) !== JSON.stringify(others) ||
        JSON.stringify([...witnessDrops].sort()) !== JSON.stringify([...w.witnesses].sort())
      ) {
        throw awsError(
          'ValidationException',
          'Deletion of only one table replica is not supported for global tables with MultiRegionConsistency set to STRONG.'
        );
      }
    } else if (drops.length + witnessDrops.length > 1) {
      throw awsError('ValidationException', 'Only one replica update is allowed per call');
    }
    for (const r of drops) {
      if (w.tables.get(r) === true) {
        throw awsError('ValidationException', `Replica ${r} has deletion protection enabled`);
      }
    }
    for (const r of drops) {
      w.tables.delete(r);
      if (w.replicaLinger > 0) w.dyingReplicas.set(r, w.replicaLinger);
    }
    for (const c of w.throttleAfterDrop) w.armed.add(c);
    w.throttleAfterDrop.clear();
    for (const r of witnessDrops) {
      w.witnesses.delete(r);
      if (w.witnessLinger > 0) w.dyingWitnesses.set(r, w.witnessLinger);
    }
    return {};
  }
  if (name === 'DeleteTableCommand') {
    if (w.tables.size > 1 || w.witnesses.size > 0 || w.dyingWitnesses.size > 0 || w.dyingReplicas.size > 0) {
      throw awsError('ValidationException', 'Table has replicas or witnesses');
    }
    if (w.tables.get(region) === true) {
      throw awsError('ValidationException', 'Table has deletion protection enabled');
    }
    w.tables.delete(region);
    return {};
  }
  throw new Error(`unexpected DynamoDB call ${name}`);
}

async function autoScalingSend(region: string, command: { input: Record<string, unknown> }) {
  const w = h.world;
  const name = command.constructor.name;
  const input = command.input;
  w.calls.push({ region, command: name, input });
  const held = w.targets.get(region) ?? new Set<string>();
  w.targets.set(region, held);
  if (name === 'DescribeScalableTargetsCommand') {
    return {
      ScalableTargets: [...held].map((t) => {
        const [ResourceId, ScalableDimension] = t.split('|');
        return { ResourceId, ScalableDimension };
      }),
    };
  }
  if (name === 'DescribeScalingPoliciesCommand') return { ScalingPolicies: [] };
  if (name === 'DeleteScalingPolicyCommand') return {};
  if (name === 'DeregisterScalableTargetCommand') {
    const key = `${String(input['ResourceId'])}|${String(input['ScalableDimension'])}`;
    if (!held.delete(key)) throw awsError('ObjectNotFoundException', 'No scalable target');
    return {};
  }
  throw new Error(`unexpected auto-scaling call ${name}`);
}

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: {
      send: (command: { input: Record<string, unknown> }) => dynamoSend(h.ambientRegion, command),
      config: { region: () => Promise.resolve(h.ambientRegion) },
    },
    cloudControl: {
      send: (command: unknown) => h.ccSend(command),
      config: { region: () => Promise.resolve(h.ccRegion) },
    },
  }),
}));

vi.mock('@aws-sdk/client-dynamodb', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-dynamodb')>(
    '@aws-sdk/client-dynamodb'
  );
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => {
      const region = cfg?.region ?? h.ambientRegion;
      return {
        send: (command: { input: Record<string, unknown> }) => dynamoSend(region, command),
        config: { region: () => Promise.resolve(region) },
      };
    }),
  };
});

vi.mock('@aws-sdk/client-application-auto-scaling', async () => {
  const actual = await vi.importActual<
    typeof import('@aws-sdk/client-application-auto-scaling')
  >('@aws-sdk/client-application-auto-scaling');
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn((cfg: { region?: string } | undefined) => {
      const region = cfg?.region ?? h.ambientRegion;
      return {
        send: (command: { input: Record<string, unknown> }) => autoScalingSend(region, command),
      };
    }),
  };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { replicaTeardownPlan } from '../../../src/provisioning/providers/dynamodb-globaltable/delete-replicas.js';
import { LEDGER_TOKEN_RESOURCE_TYPES } from '../../../src/provisioning/providers/create-token-ledger.js';

const TYPE = 'AWS::DynamoDB::GlobalTable';
const REGIONS = ['us-east-1', 'us-east-2', 'us-west-2'] as const;
const TABLE = 'mrsc-table';

interface Shape {
  label: string;
  home: string;
  replicas: string[];
  witnesses: string[];
  strong: boolean;
}

/** Every shape AWS accepts over three regions: MRSC (3 replicas, or 2 + a witness), and MREC. */
function shapes(): Shape[] {
  const out: Shape[] = [];
  for (const home of REGIONS) {
    out.push({ label: `strong 3 replicas, home ${home}`, home, replicas: [...REGIONS], witnesses: [], strong: true }); // prettier-ignore
    for (const witness of REGIONS.filter((r) => r !== home)) {
      const replicas = REGIONS.filter((r) => r !== witness);
      out.push({ label: `strong 2 replicas + witness ${witness}, home ${home}`, home, replicas, witnesses: [witness], strong: true }); // prettier-ignore
    }
    for (const extra of [[], ...REGIONS.filter((r) => r !== home).map((r) => [r]), REGIONS.filter((r) => r !== home)]) {
      out.push({ label: `eventual ${1 + extra.length} replica(s), home ${home}`, home, replicas: [home, ...extra], witnesses: [], strong: false }); // prettier-ignore
    }
  }
  return out;
}

interface Arm {
  shape: Shape;
  autoScaling: boolean;
  protectedReplicas: boolean;
  removeProtection: boolean;
}

function arms(): Arm[] {
  const out: Arm[] = [];
  for (const shape of shapes()) {
    for (const autoScaling of [false, true]) {
      for (const [protectedReplicas, removeProtection] of [
        [false, false],
        [true, true],
        [true, false],
      ] as const) {
        out.push({ shape, autoScaling, protectedReplicas, removeProtection });
      }
    }
  }
  return out;
}

function seed(arm: Arm): void {
  const { shape } = arm;
  const indexes = ['gsi1'];
  const targets = new Map<string, Set<string>>();
  for (const region of REGIONS) targets.set(region, new Set());
  if (arm.autoScaling) {
    for (const region of shape.replicas) {
      const held = targets.get(region)!;
      for (const dim of ['ReadCapacityUnits', 'WriteCapacityUnits']) {
        held.add(`table/${TABLE}|dynamodb:table:${dim}`);
        for (const i of indexes) held.add(`table/${TABLE}/index/${i}|dynamodb:index:${dim}`);
      }
    }
  }
  h.world = {
    name: TABLE,
    tables: new Map(shape.replicas.map((r) => [r, arm.protectedReplicas])),
    witnesses: new Set(shape.witnesses),
    strong: shape.strong,
    indexes,
    targets,
    witnessLinger: 0,
    dyingWitnesses: new Map(),
    replicaLinger: 0,
    dyingReplicas: new Map(),
    throttleAfterDrop: new Set(),
    armed: new Set(),
    standalone: new Set(),
    calls: [],
  };
}

const replicaDropCalls = () =>
  h.world.calls.filter(
    (c) =>
      c.command === 'UpdateTableCommand' &&
      (c.input['ReplicaUpdates'] !== undefined || c.input['GlobalTableWitnessUpdates'] !== undefined)
  );
const leftTargets = () => [...h.world.targets.values()].flatMap((s) => [...s]);

function expectEverythingGone(): void {
  expect([...h.world.tables.keys()]).toEqual([]);
  expect([...h.world.witnesses]).toEqual([]);
  expect(leftTargets()).toEqual([]);
}

const ALL = arms();

describe('the input space (#8541)', () => {
  it('covers every MRSC shape and home region, with literal floors', () => {
    const strong = ALL.filter((a) => a.shape.strong);
    expect(strong.length).toBe(54); // 3 homes x (1 + 2 witness choices) x 2 x 3
    expect(strong.filter((a) => a.shape.witnesses.length > 0).length).toBe(36);
    expect(ALL.filter((a) => !a.shape.strong).length).toBe(72);
  });
});

describe('DynamoDBGlobalTableProvider.delete over every shape (#8541)', () => {
  beforeEach(() => {
    h.ccRegion = 'us-east-1';
  });

  it.each(ALL.map((a) => [`${a.shape.label}, auto-scaling ${a.autoScaling}, protected ${a.protectedReplicas}, --remove-protection ${a.removeProtection}`, a] as const))(
    '%s',
    async (_label, arm) => {
      seed(arm);
      h.ambientRegion = arm.shape.home;
      const provider = new DynamoDBGlobalTableProvider();
      const run = provider.delete('Table', TABLE, TYPE, undefined, {
        expectedRegion: arm.shape.home,
        removeProtection: arm.removeProtection,
      });
      if (arm.protectedReplicas && !arm.removeProtection) {
        // Refused before any write (#6367): every copy stays.
        await expect(run).rejects.toThrow(/deletion protection/i);
        expect(h.world.tables.size).toBe(arm.shape.replicas.length);
        expect(replicaDropCalls()).toEqual([]);
        return;
      }
      await run;
      expectEverythingGone();
      if (arm.shape.strong && arm.shape.replicas.length + arm.shape.witnesses.length > 1) {
        // CloudFormation's shape: ONE call names every other replica and witness.
        expect(replicaDropCalls()).toHaveLength(1);
      }
      // Every DeleteTable went to the home region.
      expect(
        h.world.calls.filter((c) => c.command === 'DeleteTableCommand').map((c) => c.region)
      ).toEqual([arm.shape.home]);
    }
  );
});

describe('a witness AWS is still removing (#8541)', () => {
  it('is waited for before DeleteTable, which refuses while it is listed', async () => {
    const shape = shapes().find((s) => s.witnesses.length > 0)!;
    seed({ shape, autoScaling: false, protectedReplicas: false, removeProtection: false });
    h.world.witnessLinger = 3;
    h.world.replicaLinger = 2;
    h.ambientRegion = shape.home;
    await new DynamoDBGlobalTableProvider().delete('Table', TABLE, TYPE, undefined, {
      expectedRegion: shape.home,
    });
    expectEverythingGone();
    expect(h.world.dyingWitnesses.size).toBe(0);
    expect(h.world.dyingReplicas.size).toBe(0);
  });
});

describe('CloudControlProvider.delete of a GlobalTable (#8541)', () => {
  const ccCalls: string[] = [];

  beforeEach(() => {
    ccCalls.length = 0;
    h.ccSend = (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      ccCalls.push(name);
      if (name === 'DeleteResourceCommand') {
        // The handler's one-at-a-time removal, refused by a strong table.
        if (h.world.strong) {
          return Promise.resolve({
            ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' },
          });
        }
        h.world.tables.clear();
        for (const held of h.world.targets.values()) held.clear();
        return Promise.resolve({
          ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' },
        });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent: h.world.strong
            ? {
                OperationStatus: 'FAILED',
                ErrorCode: 'InvalidRequest',
                StatusMessage:
                  'Deletion of only one table replica is not supported for global tables with MultiRegionConsistency set to STRONG.',
              }
            : { OperationStatus: 'SUCCESS' },
        });
      }
      return Promise.reject(new Error(`unexpected Cloud Control call ${name}`));
    };
  });

  const strongShapes = shapes().filter((s) => s.strong);

  it.each(strongShapes.map((s) => [s.label, s] as const))(
    '%s: deleted through the SDK provider in the Cloud Control region, no DeleteResource',
    async (_label, shape) => {
      seed({ shape, autoScaling: true, protectedReplicas: false, removeProtection: false });
      // The Cloud Control client's region is the table's; the ambient one is
      // another replica's, which must not become the delegate's home.
      h.ccRegion = shape.home;
      h.ambientRegion = shape.replicas.find((r) => r !== shape.home)!;
      const provider = new CloudControlProvider();
      await provider.delete('Table', TABLE, TYPE, undefined, { expectedRegion: shape.home });
      expect(ccCalls).not.toContain('DeleteResourceCommand');
      expectEverythingGone();
      expect(
        h.world.calls.filter((c) => c.command === 'DeleteTableCommand').map((c) => c.region)
      ).toEqual([shape.home]);
    }
  );

  it('an eventually consistent table keeps the Cloud Control delete, with no DynamoDB write', async () => {
    const shape = shapes().find((s) => !s.strong && s.replicas.length === 3)!;
    seed({ shape, autoScaling: true, protectedReplicas: false, removeProtection: false });
    h.ccRegion = shape.home;
    const provider = new CloudControlProvider();
    await provider.delete('Table', TABLE, TYPE, undefined, { expectedRegion: shape.home });
    expect(ccCalls).toContain('DeleteResourceCommand');
    expect(h.world.calls.filter((c) => c.command !== 'DescribeTableCommand')).toEqual([]);
  });

  it('a table already gone keeps the Cloud Control delete (its not-found arm owns the region check)', async () => {
    const shape = shapes().find((s) => s.strong)!;
    seed({ shape, autoScaling: false, protectedReplicas: false, removeProtection: false });
    h.world.tables.clear();
    h.world.witnesses.clear();
    h.world.strong = false;
    h.ccRegion = shape.home;
    const provider = new CloudControlProvider();
    await provider.delete('Table', TABLE, TYPE, undefined, { expectedRegion: shape.home });
    expect(ccCalls).toContain('DeleteResourceCommand');
  });
});

describe('a delete re-entered after the batched drop (#8541)', () => {
  beforeEach(() => {
    h.ccSend = (command: unknown) =>
      Promise.reject(
        new Error(`unexpected Cloud Control call ${(command as object).constructor.name}`)
      );
  });

  const strong3 = () => shapes().find((s) => s.strong && s.witnesses.length === 0)!;
  const witnessed = () => shapes().find((s) => s.witnesses.length > 0)!;

  it.each([
    ['DeleteTable throttled after the drop', 'DeleteTableCommand', strong3],
    ['DeleteTable throttled after the drop, beside a witness', 'DeleteTableCommand', witnessed],
  ] as const)(
    '%s: the second attempt sends no empty drop and leaves no table or scaling target',
    async (_label, command, pick) => {
      const shape = pick();
      seed({ shape, autoScaling: true, protectedReplicas: false, removeProtection: false });
      h.world.throttleAfterDrop.add(command);
      // AWS removes a dropped copy asynchronously: the second attempt finds
      // it still listed DELETING and must wait for it, not drop it again.
      h.world.replicaLinger = 2;
      h.world.witnessLinger = 2;
      h.ccRegion = shape.home;
      h.ambientRegion = shape.home;
      // ONE provider across both attempts, as the destroy runner re-enters it:
      // the regions the first attempt dropped live on its delegate.
      const provider = new CloudControlProvider();
      const context = { expectedRegion: shape.home };
      // The state record, as a destroy passes it: once stripped, the live
      // table reports no mode, so the record's declaration routes the retry.
      const record = { MultiRegionConsistency: 'STRONG', Replicas: shape.replicas.map((Region) => ({ Region })) };
      await expect(provider.delete('Table', TABLE, TYPE, record, context)).rejects.toThrow();
      const delegate = provider.sdkDeleteDelegates.get('dynamodb-globaltable')?.provider;
      await provider.delete('Table', TABLE, TYPE, record, context);
      // The SAME delegate serves the retry: its allowance, protection flips and
      // dropped regions are keyed on it.
      expect(delegate).toBeDefined();
      expect(provider.sdkDeleteDelegates.get('dynamodb-globaltable')?.provider).toBe(delegate);
      expectEverythingGone();
      expect(replicaDropCalls()).toHaveLength(1);
    }
  );

  it('a throttled read in the wait for a dropped replica needs no second attempt', async () => {
    const shape = strong3();
    seed({ shape, autoScaling: true, protectedReplicas: false, removeProtection: false });
    h.world.throttleAfterDrop.add('DescribeTableCommand');
    h.world.replicaLinger = 2;
    h.ccRegion = shape.home;
    h.ambientRegion = shape.home;
    const record = {
      MultiRegionConsistency: 'STRONG',
      Replicas: shape.replicas.map((Region) => ({ Region })),
    };
    await new CloudControlProvider().delete('Table', TABLE, TYPE, record, {
      expectedRegion: shape.home,
    });
    expect(h.world.throttleAfterDrop.size).toBe(0);
    expectEverythingGone();
    expect(replicaDropCalls()).toHaveLength(1);
  });
});

describe('a fresh process re-running a destroy the batched drop interrupted (#8541)', () => {
  it.each(shapes().filter((s) => s.strong).map((s) => [s.label, s] as const))(
    '%s: deregisters the targets left in every region the record names',
    async (_label, shape) => {
      seed({ shape, autoScaling: true, protectedReplicas: false, removeProtection: false });
      // The earlier process's drop was accepted, then it died: the replicas
      // and witness are gone, their regions' scaling targets are not.
      for (const r of shape.replicas) if (r !== shape.home) h.world.tables.delete(r);
      h.world.witnesses.clear();
      h.ccRegion = shape.home;
      h.ambientRegion = shape.home;
      // The live table, stripped, reports no mode: the record's declaration decides.
      const record = {
        MultiRegionConsistency: 'STRONG',
        Replicas: shape.replicas.map((Region) => ({ Region })),
        ...(shape.witnesses.length > 0 && {
          GlobalTableWitnesses: shape.witnesses.map((Region) => ({ Region })),
        }),
      };
      await new CloudControlProvider().delete('Table', TABLE, TYPE, record, {
        expectedRegion: shape.home,
      });
      expectEverythingGone();
      expect(replicaDropCalls()).toEqual([]);
    }
  );
});

describe('a recorded replica region holding an unrelated ACTIVE table of the same name (#8541)', () => {
  it('keeps that table\'s scaling targets', async () => {
    const shape = shapes().find((s) => s.strong && s.witnesses.length === 0)!;
    seed({ shape, autoScaling: true, protectedReplicas: false, removeProtection: false });
    const other = shape.replicas.find((r) => r !== shape.home)!;
    for (const r of shape.replicas) if (r !== shape.home) h.world.tables.delete(r);
    h.world.standalone.add(other);
    h.ccRegion = shape.home;
    h.ambientRegion = shape.home;
    const record = {
      MultiRegionConsistency: 'STRONG',
      Replicas: shape.replicas.map((Region) => ({ Region })),
    };
    await new CloudControlProvider().delete('Table', TABLE, TYPE, record, {
      expectedRegion: shape.home,
    });
    expect([...h.world.tables.keys()]).toEqual([]);
    expect(h.world.targets.get(other)!.size).toBeGreaterThan(0);
    for (const [region, held] of h.world.targets) {
      if (region !== other) expect([...held]).toEqual([]);
    }
  });
});

describe('a protected strong table under --remove-protection on the Cloud Control route (#8541, #8549)', () => {
  it.each(shapes().filter((s) => s.strong).map((s) => [s.label, s] as const))(
    '%s: one delegate flips every replica\'s protection off, then drops them in one call',
    async (_label, shape) => {
      seed({ shape, autoScaling: true, protectedReplicas: true, removeProtection: true });
      h.ccRegion = shape.home;
      h.ambientRegion = shape.home;
      h.ccSend = (command: unknown) =>
        Promise.reject(new Error(`unexpected Cloud Control call ${(command as object).constructor.name}`));
      const provider = new CloudControlProvider();
      await provider.delete(
        'Table',
        TABLE,
        TYPE,
        { MultiRegionConsistency: 'STRONG', Replicas: shape.replicas.map((Region) => ({ Region })) },
        { expectedRegion: shape.home, removeProtection: true }
      );
      expectEverythingGone();
      expect(replicaDropCalls()).toHaveLength(1);
      const flips = h.world.calls.filter(
        (c) => c.command === 'UpdateTableCommand' && c.input['DeletionProtectionEnabled'] === false
      );
      // Every copy's guard went off: each other replica and the home table.
      expect(new Set(flips.map((c) => c.region))).toEqual(new Set(shape.replicas));
      expect(provider.sdkDeleteDelegates.get('dynamodb-globaltable')).toBeDefined();
    }
  );
});

describe('a GlobalTable whose consistency mode cannot be read (#8541)', () => {
  it('keeps the Cloud Control delete', async () => {
    const shape = shapes().find((s) => s.strong)!;
    seed({ shape, autoScaling: false, protectedReplicas: false, removeProtection: false });
    h.world.armed.add('DescribeTableCommand');
    h.ccRegion = shape.home;
    const sent: string[] = [];
    h.ccSend = (command: unknown) => {
      const name = (command as object).constructor.name;
      sent.push(name);
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } });
      }
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
    };
    await new CloudControlProvider().delete('Table', TABLE, TYPE, undefined, {
      expectedRegion: shape.home,
    });
    expect(sent).toContain('DeleteResourceCommand');
    expect(replicaDropCalls()).toEqual([]);
  });
});

describe('dropReplicasForDelete with only a witness to drop (#8541)', () => {
  it('sends no empty ReplicaUpdates, which DynamoDB refuses', async () => {
    const shape = shapes().find((s) => s.witnesses.length > 0)!;
    seed({ shape, autoScaling: false, protectedReplicas: false, removeProtection: false });
    // The replica already left; only the witness is still listed.
    for (const r of shape.replicas) if (r !== shape.home) h.world.tables.delete(r);
    h.ambientRegion = shape.home;
    const { ElapsedBudget } = await import('../../../src/utils/elapsed-budget.js');
    await new DynamoDBGlobalTableProvider().dropReplicasForDelete(
      TABLE,
      [],
      shape.witnesses,
      false,
      'Table',
      new ElapsedBudget(60_000),
      (t: string) => t
    );
    expect(replicaDropCalls()).toHaveLength(1);
    expect(replicaDropCalls()[0]!.input).not.toHaveProperty('ReplicaUpdates');
    expect([...h.world.witnesses]).toEqual([]);
  });
});

describe('deletes that pass no record (#8541)', () => {
  it('the create-token ledger never names a GlobalTable, so its record-less delete never reaches one', () => {
    // `ledger-only-creates.ts` deletes with no properties, and a stripped
    // strong table reports no mode: the hand-off would miss it and the replica
    // regions' targets would stay. Only a ledger-token type reaches that
    // delete; a GlobalTable joining the set must first pass its declared
    // properties there. (A failed create's orphan passes the journal's.)
    expect(LEDGER_TOKEN_RESOURCE_TYPES.has(TYPE)).toBe(false);
  });
});

describe('replicaTeardownPlan (#8541)', () => {
  it('batches a strong table or one holding a witness, never the local region', () => {
    expect(
      replicaTeardownPlan(
        {
          MultiRegionConsistency: 'STRONG',
          Replicas: [{ RegionName: 'us-east-1' }, { RegionName: 'us-east-2' }],
          GlobalTableWitnesses: [{ RegionName: 'us-west-2' }],
        },
        'us-east-1'
      )
    ).toEqual({
      replicaRegions: ['us-east-2'],
      witnessRegions: ['us-west-2'],
      dropRegions: ['us-east-2'],
      dropWitnessRegions: ['us-west-2'],
      batched: true,
    });
    expect(
      replicaTeardownPlan({ GlobalTableWitnesses: [{ RegionName: 'us-west-2' }] }, 'us-east-1')
        .batched
    ).toBe(true);
    expect(
      replicaTeardownPlan(
        { MultiRegionConsistency: 'EVENTUAL', Replicas: [{ RegionName: 'us-east-2' }] },
        'us-east-1'
      )
    ).toMatchObject({ replicaRegions: ['us-east-2'], witnessRegions: [], batched: false });
    // A copy already DELETING is waited for, never dropped again.
    expect(
      replicaTeardownPlan(
        {
          MultiRegionConsistency: 'STRONG',
          Replicas: [{ RegionName: 'us-east-2', ReplicaStatus: 'DELETING' }],
          GlobalTableWitnesses: [{ RegionName: 'us-west-2', WitnessStatus: 'DELETING' }],
        },
        'us-east-1'
      )
    ).toMatchObject({ replicaRegions: ['us-east-2'], dropRegions: [], dropWitnessRegions: [], batched: true });
  });
});
