/**
 * Every `retained.json` writer replaces, skips or drops an entry only when it names the very copy
 * written (#9594). Generated over the writers, the kinds of earlier entry and every type whose equal
 * ids can name two copies; the oracle is written from the entry kinds, not from the code under test.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  COPY_IDENTITY_PATHS,
  copyIdentity,
  retainedRow,
  sameRetainedCopy,
} from '../../../src/deployment/retained-copy-identity.js';
import {
  EQUAL_ID_HOOK_TYPES,
  equalIdNamesDifferentResources,
} from '../../../src/deployment/type-change-guard.js';
import {
  clearReadoptedRetained,
  keptAccessKeyWriter,
  keptCopiesWriter,
  moveRetainedEntries,
  recordRetainedForReadoption,
} from '../../../src/deployment/retained-readoption.js';
import {
  parseRetainedResources,
  type RetainedResource,
} from '../../../src/state/s3-state-backend/shared.js';

const ACCOUNT = '123456789012';

/** Two parents and an absent one per identity path, plus a property no identity may carry. */
const PARENTS: Readonly<Record<string, readonly [unknown, unknown]>> = {
  CatalogId: [ACCOUNT, '210987654321'],
  'ConnectionInput.Name': ['conn-a', `${ACCOUNT}|conn-a`],
  DatabaseName: ['db', 'db|x'],
  FunctionName: ['fn-a', `arn:aws:lambda:us-east-1:${ACCOUNT}:function:fn-b`],
  CidrIp: ['10.0.0.0/16', '10.1.0.0/16'],
  CidrIpv6: ['2001:db8::/32', '2001:db9::/32'],
  SourcePrefixListId: ['pl-a', 'pl-b'],
  SourceSecurityGroupId: ['sg-a', 'sg-b'],
  SourceSecurityGroupName: ['group-a', 'group-b'],
  RestApiId: ['api-a', 'api-b'],
  ApiId: ['api-a', 'api-b'],
  GroupName: ['default', 'group-b'],
};

const ID_OF: Readonly<Record<string, string>> = {
  'AWS::Glue::Connection': `${ACCOUNT}|conn-a`,
  'AWS::Glue::Table': 'db|x|t',
};

/**
 * Written from `equalIdNamesDifferentResources` and the Glue catalog, not read from the code under
 * test: a path the projection dropped fails the lossless check below.
 */
const READ_PATHS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Glue::Connection': ['CatalogId', 'ConnectionInput.Name'],
  'AWS::Glue::Database': ['CatalogId'],
  'AWS::Glue::Table': ['CatalogId', 'DatabaseName'],
  'AWS::Lambda::Permission': ['FunctionName'],
  'AWS::EC2::SecurityGroupIngress': [
    'CidrIp',
    'CidrIpv6',
    'SourcePrefixListId',
    'SourceSecurityGroupId',
    'SourceSecurityGroupName',
  ],
  'AWS::ApiGateway::Stage': ['RestApiId'],
  'AWS::ApiGatewayV2::Stage': ['ApiId'],
  'AWS::Scheduler::Schedule': ['GroupName'],
};

/** Groups of which a bag must hold one member for an identity, from the CFn required parents. */
const NEEDS_PARENT: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  'AWS::Glue::Connection': [['CatalogId'], ['ConnectionInput.Name']],
  'AWS::Glue::Table': [['DatabaseName']],
  'AWS::Lambda::Permission': [['FunctionName']],
  'AWS::EC2::SecurityGroupIngress': [READ_PATHS['AWS::EC2::SecurityGroupIngress']!],
  'AWS::ApiGateway::Stage': [['RestApiId']],
  'AWS::ApiGatewayV2::Stage': [['ApiId']],
};
const holds = (bag: Record<string, unknown>, path: string): boolean =>
  path.split('.').reduce<unknown>((at, k) => (at as Record<string, unknown> | undefined)?.[k], bag) !== undefined;
const expectsIdentity = (type: string, bag: Record<string, unknown>): boolean =>
  (NEEDS_PARENT[type] ?? []).every((group) => group.some((p) => holds(bag, p)));

function setPath(bag: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let at = bag;
  for (const key of path.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>;
  at[path[path.length - 1]!] = value;
}

/** Every bag over the type's read paths, each path absent or one of two parents. */
function* bags(type: string): Generator<Record<string, unknown>> {
  const paths = READ_PATHS[type]!;
  const choices = paths.map((p) => [undefined, ...PARENTS[p]!]);
  const total = choices.reduce((n, c) => n * c.length, 1);
  for (let i = 0; i < total; i++) {
    let rest = i;
    const bag: Record<string, unknown> = { Description: 'not-identity', Secret: 'hunter2' };
    paths.forEach((path, k) => {
      const value = choices[k]![rest % choices[k]!.length];
      rest = Math.floor(rest / choices[k]!.length);
      if (value !== undefined) setPath(bag, path.split('.'), value);
    });
    yield bag;
  }
}

describe('the copy identity a retained.json entry carries (#9594)', () => {
  it('covers every type whose equal ids can name two copies', () => {
    for (const type of EQUAL_ID_HOOK_TYPES) expect(READ_PATHS).toHaveProperty([type]);
    expect(Object.keys(COPY_IDENTITY_PATHS).sort()).toEqual(Object.keys(READ_PATHS).sort());
  });

  it('loses nothing the comparator reads, carries nothing else, and proves one copy only when equal', () => {
    let pairs = 0;
    let same = 0;
    let different = 0;
    let unproven = 0;
    const sameTypes = new Set<string>();
    const differentTypes = new Set<string>();
    for (const type of Object.keys(READ_PATHS)) {
      const layers = type.startsWith('AWS::Glue::') ? (['sdk', 'cc-api', undefined] as const) : [undefined];
      const physicalId = ID_OF[type] ?? 'id';
      const all = [...bags(type)];
      for (const a of all)
        for (const b of all)
          for (const la of layers)
            for (const lb of layers) {
              pairs++;
              const ia = copyIdentity(type, a, la);
              const ib = copyIdentity(type, b, lb);
              expect(ia !== undefined, `${type} ${JSON.stringify(a)}`).toBe(expectsIdentity(type, a));
              expect(JSON.stringify([ia, ib]) ?? '').not.toMatch(/hunter2|not-identity/);
              const layer = (l: 'sdk' | 'cc-api' | undefined) => l ?? 'sdk';
              const full = equalIdNamesDifferentResources({
                resourceType: type,
                physicalId,
                oldProperties: a,
                newProperties: b,
                oldLayer: layer(la),
                newLayer: layer(lb),
              });
              if (full) (different++, differentTypes.add(type));
              const proven = sameRetainedCopy(
                { resourceType: type, physicalId, ...(ia && { identity: ia }) },
                { resourceType: type, physicalId, ...(ib && { identity: ib }) }
              );
              if (full) expect(proven).toBe(false);
              if (ia === undefined || ib === undefined) {
                expect(proven).toBe(false);
                unproven++;
                continue;
              }
              const projected = equalIdNamesDifferentResources({
                resourceType: type,
                physicalId,
                oldProperties: ia.properties,
                newProperties: ib.properties,
                oldLayer: ia.provisionedBy ?? layer(la),
                newLayer: ib.provisionedBy ?? layer(lb),
              });
              expect(projected).toBe(full);
              if (la === lb && JSON.stringify(a) === JSON.stringify(b)) expect(proven).toBe(true);
              if (proven) (same++, sameTypes.add(type));
            }
    }
    expect(pairs).toBeGreaterThan(50_000);
    expect(same).toBeGreaterThan(300);
    expect(different).toBeGreaterThan(90);
    expect(unproven).toBeGreaterThan(1000);
    expect([...sameTypes].sort()).toEqual(Object.keys(READ_PATHS).sort());
    // A Glue database's catalog is no parent the comparator reads: only the identity keeps it.
    expect([...differentTypes].sort()).toEqual(
      Object.keys(READ_PATHS).filter((t) => t !== 'AWS::Glue::Database').sort()
    );
  });

  it('a copy without its parent proves nothing; one in another Glue catalog is another copy', () => {
    expect(copyIdentity('AWS::ApiGateway::Stage', { Description: 'x' }, 'sdk')).toBeUndefined();
    expect(copyIdentity('AWS::EC2::SecurityGroupIngress', { IpProtocol: 'tcp' }, 'sdk')).toBeUndefined();
    expect(copyIdentity('AWS::Scheduler::Schedule', {}, 'sdk')).toEqual({ properties: { GroupName: 'default' } });
    for (const type of ['AWS::Glue::Table', 'AWS::Glue::Database']) {
      const row = (catalog: string) =>
        retainedRow('R', { resourceType: type, physicalId: 'db|t', properties: { CatalogId: catalog, DatabaseName: 'db' } });
      expect(sameRetainedCopy(row(ACCOUNT), row('210987654321')), type).toBe(false);
      expect(sameRetainedCopy(row(ACCOUNT), row(ACCOUNT)), type).toBe(true);
    }
  });

  it('two spellings the comparator reads as one parent prove one copy', () => {
    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['AWS::Scheduler::Schedule', {}, { GroupName: 'default' }],
      ['AWS::Lambda::Permission', { FunctionName: 'fn-a' }, { FunctionName: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:fn-a` }],
    ];
    for (const [type, a, b] of pairs) {
      expect(equalIdNamesDifferentResources({ resourceType: type, physicalId: 'id', oldProperties: a, newProperties: b })).toBe(false);
      const row = (p: Record<string, unknown>) => retainedRow('R', { resourceType: type, physicalId: 'id', properties: p });
      expect(sameRetainedCopy(row(a), row(b)), type).toBe(true);
    }
  });

  it('a masked, secret-derived or non-string parent gives no identity, so it proves nothing', () => {
    const unusable = ['***', 'a-***', '{{resolve:secretsmanager:s:SecretString}}', { Ref: 'X' }, 7, ''];
    for (const value of unusable) {
      expect(copyIdentity('AWS::ApiGateway::Stage', { RestApiId: value }, 'sdk')).toBeUndefined();
      expect(
        copyIdentity('AWS::Glue::Connection', { CatalogId: ACCOUNT, ConnectionInput: { Name: value } }, 'sdk')
      ).toBeUndefined();
    }
    expect(copyIdentity('AWS::ApiGateway::Stage', undefined, 'sdk')).toBeUndefined();
    expect(copyIdentity('AWS::S3::Bucket', { BucketName: 'b' }, 'sdk')).toBeUndefined();
    const plain = { resourceType: 'AWS::ApiGateway::Stage', physicalId: 'prod' };
    expect(sameRetainedCopy(plain, plain)).toBe(false);
  });

  it('round-trips through the parser; an old entry without one, or a malformed one, still parses', () => {
    const row = retainedRow('S', {
      resourceType: 'AWS::Scheduler::Schedule',
      physicalId: 'n',
      properties: { GroupName: 'g' },
    });
    const body = JSON.stringify({
      retainedVersion: 1,
      resources: [
        row,
        { logicalId: 'B', resourceType: 'AWS::S3::Bucket', physicalId: 'b', keptAt: 1 },
        { logicalId: 'C', resourceType: 'AWS::S3::Bucket', physicalId: 'c', identity: 'x' },
        { ...row, identity: { properties: {}, provisionedBy: 'other' } },
      ],
    });
    expect(parseRetainedResources(body)).toEqual([
      { logicalId: 'S', resourceType: 'AWS::Scheduler::Schedule', physicalId: 'n', identity: { properties: { GroupName: 'g' } } },
      { logicalId: 'B', resourceType: 'AWS::S3::Bucket', physicalId: 'b', keptAt: 1 },
      { logicalId: 'C', resourceType: 'AWS::S3::Bucket', physicalId: 'c' },
      { logicalId: 'S', resourceType: 'AWS::Scheduler::Schedule', physicalId: 'n', identity: { properties: {} } },
    ]);
  });
});

/** The earlier entry a writer finds for logical id R, against the copy it writes. */
const KINDS = [
  'same-copy',
  'other-spelling',
  'other-id',
  'other-parent',
  'no-identity',
  'other-type',
  'other-logical-id',
] as const;
type Kind = (typeof KINDS)[number];
/** Whether the entry names the copy written: what each writer may replace, skip or drop. */
const NAMES_WRITTEN: Readonly<Record<Kind, boolean>> = {
  'same-copy': true,
  'other-spelling': true,
  'other-id': false,
  'other-parent': false,
  'no-identity': false,
  'other-type': false,
  'other-logical-id': true,
};

const QUEUE = 'AWS::SQS::Queue';
const url = (host: string, name: string) => `https://${host}/${ACCOUNT}/${name}`;
const TYPES = [
  'AWS::S3::Bucket',
  QUEUE,
  'AWS::IAM::AccessKey',
  ...Object.keys(COPY_IDENTITY_PATHS),
] as const;

interface Copy {
  resourceType: string;
  physicalId: string;
  properties?: Record<string, unknown>;
  provisionedBy?: 'sdk' | 'cc-api';
}

function written(type: string): Copy {
  const physicalId =
    type === QUEUE ? url('sqs.us-east-1.amazonaws.com', 'q') : (ID_OF[type] ?? 'id-1');
  const own = COPY_IDENTITY_PATHS[type] === undefined ? {} : [...bags(type)].at(-1)!;
  return { resourceType: type, physicalId, properties: own };
}

function earlier(kind: Kind, copy: Copy): RetainedResource | undefined {
  const type = copy.resourceType;
  const equalId = COPY_IDENTITY_PATHS[type] !== undefined;
  switch (kind) {
    case 'same-copy':
      return retainedRow('R', copy, 1);
    case 'other-spelling':
      return type === QUEUE
        ? retainedRow('R', { ...copy, physicalId: url('queue.amazonaws.com', 'q') }, 1)
        : undefined;
    case 'other-id':
      return retainedRow('R', { ...copy, physicalId: `${copy.physicalId}-old` }, 1);
    case 'other-parent':
      return equalId
        ? retainedRow('R', { ...copy, properties: [...bags(type)][1]! }, 1)
        : undefined;
    case 'no-identity':
      return equalId
        ? { logicalId: 'R', resourceType: type, physicalId: copy.physicalId, keptAt: 1 }
        : undefined;
    case 'other-type':
      return retainedRow('R', { ...copy, resourceType: 'AWS::SNS::Topic' }, 1);
    case 'other-logical-id':
      return retainedRow('Other', copy, 1);
  }
}

function store(initial: RetainedResource[]) {
  const files = new Map<string, RetainedResource[]>([['S', initial]]);
  return {
    files,
    loadRetainedRecord: async (stack: string) => files.get(stack) ?? null,
    loadRetainedResources: async (stack: string) => files.get(stack) ?? [],
    saveRetainedResources: async (stack: string, _r: string, entries: readonly RetainedResource[]) =>
      void files.set(stack, [...entries]),
    ensureRetainedTombstone: async () => undefined,
  };
}

const WRITERS = ['record', 'keep-copy', 'keep-key', 'readopt', 'move'] as const;
type Writer = (typeof WRITERS)[number];

async function write(writer: Writer, s: ReturnType<typeof store>, row: RetainedResource) {
  const quiet = { warn: () => undefined };
  switch (writer) {
    case 'record':
      return recordRetainedForReadoption(s, 'S', 'r', [row], quiet);
    case 'keep-copy':
      return keptCopiesWriter(s, 'S', 'r')([row]);
    case 'keep-key':
      return keptAccessKeyWriter(s, 'S', 'r')(row);
    case 'readopt':
      return clearReadoptedRetained(s, 'S', 'r', [row]);
    case 'move':
      s.files.set('Child', [row]);
      return moveRetainedEntries(s, 'Child', 'S', 'r');
  }
}

describe('every retained.json writer acts on the copy it writes, never on another copy of its id (#9594)', () => {
  it('generated: writer x earlier entry x type', async () => {
    const hits = new Map<string, number>();
    for (const writer of WRITERS)
      for (const type of TYPES) {
        if (writer === 'keep-key' && type !== 'AWS::IAM::AccessKey') continue;
        for (const kind of KINDS) {
          const copy = written(type);
          const before = earlier(kind, copy);
          if (before === undefined) continue;
          const row = retainedRow('R', copy);
          const s = store([before]);
          await write(writer, s, row);
          const after = s.files.get('S')!;
          const named = NAMES_WRITTEN[kind];
          const stays = !named || writer === 'keep-copy' || writer === 'keep-key' || writer === 'move';
          const added =
            writer === 'record' ||
            ((writer === 'keep-copy' || writer === 'keep-key') && !named) ||
            (writer === 'move' && !(named && before.logicalId === 'R'));
          const label = `${writer} ${type} ${kind}`;
          expect(after.includes(before), label).toBe(stays);
          expect(after.includes(row), label).toBe(added);
          expect(after, label).toHaveLength(Number(stays) + Number(added));
          hits.set(`${writer} ${kind}`, (hits.get(`${writer} ${kind}`) ?? 0) + 1);
        }
      }
    for (const writer of WRITERS)
      for (const kind of KINDS) {
        if (writer === 'keep-key' && (kind === 'other-parent' || kind === 'no-identity' || kind === 'other-spelling')) continue;
        expect(hits.get(`${writer} ${kind}`), `${writer} ${kind}`).toBeGreaterThan(0);
      }
  });

  it('the issue path: a rollback lists the old copy, a destroy keeps the current one, both stay listed', async () => {
    const old = { resourceType: 'AWS::Scheduler::Schedule', physicalId: 'nightly', properties: { GroupName: 'a' } };
    const current = { ...old, properties: { GroupName: 'b' } };
    const s = store([]);
    await keptCopiesWriter(s, 'S', 'r')([retainedRow('R', old, 1)]);
    await recordRetainedForReadoption(s, 'S', 'r', [retainedRow('R', current)], { warn: () => undefined });
    await recordRetainedForReadoption(s, 'S', 'r', [retainedRow('R', current)], { warn: () => undefined });
    expect(s.files.get('S')!.map((e) => e.identity?.properties['GroupName'])).toEqual(['a', 'b']);
  });
});
