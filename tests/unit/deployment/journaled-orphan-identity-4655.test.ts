import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  makeForeignHolderScan,
  settleJournaledOrphansOnSuccess,
} from '../../../src/deployment/rollback-executor/journaled-orphans.js';
import {
  CDKD_NAMESPACE_ID_TYPES,
  CONTENT_COMPARED_DELETE_TYPES,
  RESOURCE_IDENTITY_TIMEOUT_MS,
  CREATE_MAY_RETURN_EXISTING,
  DECLARED_CREATE_TOKEN,
  createdIdIsProof,
  mintedRecordDiffers,
  recordHidesItsId,
  recordHoldsId,
  createdResourceStillThere,
  orphanDeleteNeedsIdentity,
  orphanNeedsIdentity,
  readResourceIdentity,
} from '../../../src/deployment/rollback-executor/orphan-identity.js';
import {
  SDK_PHYSICAL_ID_CLASSES,
  sdkMintedIdsDiffer,
} from '../../../src/deployment/physical-id-classes.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import type { RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import type { ForeignHolding } from '../../../src/deployment/rollback-executor/journaled-orphans.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

// go-to-k/cdkd#4655: a successful deploy deletes a name-keyed proven orphan
// only when the live resource under its id still carries the identity its
// failed CREATE journaled. Otherwise it may be a resource that reused the name.

const REGION = 'us-east-1';
const TYPE = 'AWS::Kinesis::Stream';
const TOKEN = 'arn:aws:kinesis:us-east-1:123456789012:stream/orphan-stream@1700000000000';

const orphan = (extra: Record<string, unknown> = {}) => ({
  logicalId: 'Orphan',
  changeType: 'CREATE',
  resourceType: TYPE,
  physicalId: 'orphan-stream',
  provisionedBy: 'sdk',
  physicalIdRecoveredFromError: true,
  deletionPolicy: 'Delete',
  createdResourceIdentity: TOKEN,
  attemptedProperties: {},
  ...extra,
});

interface RunOptions {
  ops?: unknown[];
  /** The live read: a value, a throw, or `'absent'` for a provider without the method. */
  live?: string | typeof RESOURCE_NOT_FOUND | undefined | Error | 'absent';
  holding?: ForeignHolding;
  /** The record under `Orphan` and the provider's verdict on it (the fix-forward). */
  fixForward?: 'different';
  records?: Record<string, unknown>;
  alreadyDeleted?: boolean;
  foreignHolder?: (type: string, id: string) => Promise<ForeignHolding>;
}

async function run(opts: RunOptions = {}) {
  const live = 'live' in opts ? opts.live : TOKEN;
  const provider: Record<string, unknown> = { delete: vi.fn().mockResolvedValue(undefined) };
  const identityRoutes: unknown[] = [];
  let lastRoute: unknown;
  const resourceIdentity = vi.fn(async () => {
    identityRoutes.push(lastRoute);
    if (live instanceof Error) throw live;
    return live;
  });
  if (live !== 'absent') provider['resourceIdentity'] = resourceIdentity;
  const isSameResource = vi.fn(async () => opts.fixForward);
  if (opts.fixForward !== undefined) provider['isSameResource'] = isSameResource;
  const journal = {
    journalVersion: 1,
    stackName: 'S',
    region: REGION,
    segments: [
      {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [],
        failedOperations: opts.ops ?? [orphan()],
      },
    ],
  };
  const stateBackend = {
    loadRollbackJournal: vi.fn(async () => structuredClone(journal)),
    reduceRollbackJournalToFailedOperations: vi.fn().mockResolvedValue(1),
    markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
    dropRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const getProviderFor = vi.fn((input: unknown) => {
    lastRoute = input;
    return { provider, provisionedBy: 'sdk' };
  });
  const ctx = {
    providerRegistry: { getProviderFor, getProvider: vi.fn().mockReturnValue(provider) },
    region: REGION,
    logger,
  } as unknown as RollbackExecutorContext;
  const stateResources = (
    opts.fixForward === undefined
      ? (opts.records ?? {})
      : {
          Orphan: {
            physicalId: 'orphan-stream-b',
            resourceType: TYPE,
            provisionedBy: 'sdk',
            properties: {},
            attributes: {},
          },
        }
  ) as never;
  const out = await settleJournaledOrphansOnSuccess({
    stackInstanceId: undefined,
    stateBackend: stateBackend as never,
    stackName: 'S',
    region: REGION,
    stateResources,
    rollbackOrphans: undefined,
    newerOperations: [],
    foreignHolder: opts.foreignHolder ?? vi.fn(async () => opts.holding),
    ...(opts.alreadyDeleted === true && {
      alreadyDeleted: journal.segments.map((segment) => ({ segment, op: segment.failedOperations[0] })) as never,
    }),
    ctx,
    logger: logger as never,
  });
  const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
  const info = logger.info.mock.calls.map((c) => String(c[0])).join('\n');
  return { out, provider, resourceIdentity, isSameResource, identityRoutes, warned, info };
}

const deleted = (r: Awaited<ReturnType<typeof run>>) =>
  (r.provider['delete'] as ReturnType<typeof vi.fn>).mock.calls.length;

const NOT_PROVEN = 'nothing proves the resource now under its physical id';
const MISMATCH = 'the resource now under its physical id is another one';

describe('settleJournaledOrphansOnSuccess: the created resource identity (go-to-k/cdkd#4655)', () => {
  it('deletes a name-keyed orphan whose live identity equals the journaled one', async () => {
    const r = await run();
    expect(deleted(r)).toBe(1);
    expect(r.resourceIdentity).toHaveBeenCalledWith('orphan-stream', TYPE, { expectedRegion: REGION });
    // The route the identity read itself was asked through: the orphan's.
    expect(r.identityRoutes).toEqual([{ resourceType: TYPE, provisionedBy: 'sdk' }]);
    expect(r.out).toEqual({ unaddressed: 0, keepJournal: false, stripCleared: expect.any(Function) });
    expect(r.warned).not.toContain(NOT_PROVEN);
    expect(r.warned).not.toContain(MISMATCH);
  });

  it.each([
    ['no journaled identity (a legacy journal)', { ops: [orphan({ createdResourceIdentity: undefined })] }],
    ['a provider without resourceIdentity', { live: 'absent' as const }],
    ['a live read that throws', { live: new Error('AccessDenied') }],
    ['a live read that names nothing', { live: undefined }],
    // Both absent: `undefined === undefined` must not read as a match.
    [
      'no journaled identity and a provider without resourceIdentity',
      { ops: [orphan({ createdResourceIdentity: undefined })], live: 'absent' as const },
    ],
    [
      'no journaled identity and a live read that names nothing',
      { ops: [orphan({ createdResourceIdentity: undefined })], live: undefined },
    ],
  ])('keeps and warns about it on %s: not deleted, exit 2, entry cleared', async (_label, opts) => {
    const r = await run(opts as RunOptions);
    expect(deleted(r)).toBe(0);
    expect(r.warned).toContain(NOT_PROVEN);
    // Nothing was read to compare, so it never claims the name was reused.
    expect(r.warned).not.toContain(MISMATCH);
    // Named by logical id and type; the replay names the physical id, masked.
    expect(r.warned).toContain('Orphan');
    expect(r.out.unaddressed).toBe(1);
    expect(r.out.keepJournal).toBe(false);
  });

  it('keeps and warns about it as a reused name when the live identity differs', async () => {
    const r = await run({ live: `${TOKEN.split('@')[0]}@1800000000000` });
    expect(deleted(r)).toBe(0);
    expect(r.warned).toContain(MISMATCH);
    expect(r.warned).not.toContain(NOT_PROVEN);
    expect(r.warned).toContain('Orphan');
    expect(r.out.unaddressed).toBe(1);
    expect(r.out.keepJournal).toBe(false);
  });

  // A delete sent later could reach a resource created under the name since.
  it('settles an orphan AWS reports gone without a delete, with or without a journaled identity', async () => {
    for (const ops of [[orphan()], [orphan({ createdResourceIdentity: undefined })]]) {
      const r = await run({ ops, live: RESOURCE_NOT_FOUND });
      expect(deleted(r)).toBe(0);
      expect(r.warned).not.toContain(NOT_PROVEN);
      expect(r.info).toContain('is already gone: nothing to delete');
      expect(r.out.unaddressed).toBe(0);
      expect(r.out.keepJournal).toBe(false);
    }
  });

  it('applies on the fix-forward path too: a "different" verdict still needs the identity', async () => {
    const match = await run({ fixForward: 'different' });
    expect(match.isSameResource).toHaveBeenCalledOnce();
    expect(deleted(match)).toBe(1);

    const reused = await run({ fixForward: 'different', live: 'arn:other@1' });
    expect(reused.isSameResource).toHaveBeenCalledOnce();
    expect(deleted(reused)).toBe(0);
    expect(reused.warned).toContain(MISMATCH);
    expect(reused.out.unaddressed).toBe(1);

    const gone = await run({ fixForward: 'different', live: RESOURCE_NOT_FOUND });
    expect(gone.isSameResource).toHaveBeenCalledOnce();
    expect(deleted(gone)).toBe(0);
    expect(gone.info).toContain('is already gone: nothing to delete');
    expect(gone.out.unaddressed).toBe(0);
  });

  it('asks nothing for an orphan another stack holds (already demoted)', async () => {
    const r = await run({ holding: { kind: 'held', by: 'stack Other' } });
    expect(r.resourceIdentity).not.toHaveBeenCalled();
    expect(deleted(r)).toBe(0);
    expect(r.warned).not.toContain(NOT_PROVEN);
  });

  it('reads nothing for a Retain orphan, which is left in AWS anyway', async () => {
    const r = await run({
      ops: [orphan({ deletionPolicy: 'Retain', createdResourceIdentity: undefined })],
      live: 'absent',
    });
    expect(r.resourceIdentity).not.toHaveBeenCalled();
    expect(r.warned).not.toContain(NOT_PROVEN);
    expect(deleted(r)).toBe(0);
    expect(r.out.unaddressed).toBe(0);
  });

  it.each([
    ['AWS::EC2::NatGateway', 'nat-0123456789abcdef0'],
    ['AWS::KMS::Key', '1234abcd-12ab-34cd-56ef-1234567890ab'],
    ['AWS::SQS::QueuePolicy', 'https://sqs.us-east-1.amazonaws.com/123456789012/q'],
    ['AWS::CloudFormation::Stack', 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/Child'],
  ])('deletes a %s orphan without an identity: its id is never reused, or its delete compares content', async (type, id) => {
    const r = await run({
      ops: [orphan({ resourceType: type, physicalId: id, createdResourceIdentity: undefined })],
      live: 'absent',
    });
    expect(deleted(r)).toBe(1);
    expect(r.resourceIdentity).not.toHaveBeenCalled();
    expect(r.warned).not.toContain(NOT_PROVEN);
  });

  it('needs an identity for a name-keyed type, and none for a type in either set', async () => {
    for (const type of ['AWS::SQS::Queue', 'AWS::S3::Bucket', 'AWS::ApiGateway::Stage', TYPE]) {
      expect(orphanDeleteNeedsIdentity(type, 'some-id')).toBe(true);
    }
    for (const type of [
      ...CONTENT_COMPARED_DELETE_TYPES,
      ...CDKD_NAMESPACE_ID_TYPES,
    ]) {
      expect(orphanDeleteNeedsIdentity(type, 'some-id')).toBe(false);
    }
  });
});

describe('readResourceIdentity (go-to-k/cdkd#4655)', () => {
  const registryOf = (resourceIdentity: () => Promise<unknown>) => ({
    getProviderFor: () => ({ provider: { resourceIdentity }, provisionedBy: 'sdk' }) as never,
  });
  const target = { resourceType: TYPE, physicalId: 'orphan-stream', provisionedBy: 'sdk' as const };

  it('answers undefined for a read that does not answer within its bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = readResourceIdentity(registryOf(() => new Promise<never>(() => {})), target, REGION);
      await vi.advanceTimersByTimeAsync(RESOURCE_IDENTITY_TIMEOUT_MS - 1);
      let settled = false;
      void pending.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a prompt answer and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await readResourceIdentity(registryOf(async () => TOKEN), target, REGION)).toBe(TOKEN);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// go-to-k/cdkd#3252: a Cloud Control proven orphan is judged by its own proof
// (`createdIdentifierUnique`), never by the SDK-proven type tables.
describe('orphanNeedsIdentity on the Cloud Control route (go-to-k/cdkd#3252)', () => {
  const unique = 'AWS::EC2::VPC';
  const contentCompared = [...CONTENT_COMPARED_DELETE_TYPES][0]!;

  it('a unique identifier needs no identity: deletable', () => {
    expect(
      orphanNeedsIdentity({ resourceType: 'AWS::EC2::PrefixList', provisionedBy: 'cc-api', createdIdentifierUnique: true })
    ).toBe(false);
  });

  it('a name identifier needs one: warned about, never deleted unproven', () => {
    expect(orphanNeedsIdentity({ resourceType: 'AWS::Logs::LogGroup', provisionedBy: 'cc-api' })).toBe(true);
  });

  it.each([unique, contentCompared])(
    'the SDK exemption for %s does not carry over to a Cloud Control orphan',
    (resourceType) => {
      expect(orphanDeleteNeedsIdentity(resourceType, 'vpc-0123456789abcdef0')).toBe(false);
      expect(orphanNeedsIdentity({ resourceType, physicalId: 'vpc-0123456789abcdef0', provisionedBy: 'cc-api' })).toBe(true);
      expect(orphanNeedsIdentity({ resourceType, physicalId: 'vpc-0123456789abcdef0', provisionedBy: 'sdk' })).toBe(false);
    }
  );

  it('createdResourceStillThere: proven for a unique Cloud Control orphan, unproven without the flag', async () => {
    const ctx = {
      providerRegistry: { getProviderFor: () => ({ provider: {}, provisionedBy: 'cc-api' }) } as never,
      region: REGION,
    };
    const op = {
      logicalId: 'P',
      changeType: 'CREATE' as const,
      resourceType: 'AWS::EC2::PrefixList',
      provisionedBy: 'cc-api' as const,
      physicalId: 'pl-0abc',
      physicalIdRecoveredFromError: true,
    };
    expect(await createdResourceStillThere({ ...op, createdIdentifierUnique: true }, ctx)).toBe('proven');
    expect(await createdResourceStillThere(op, ctx)).toBe('unproven');
  });
});

/**
 * go-to-k/cdkd#8967: the proof is the reviewed id table, so a type classified `minted` cannot be
 * left out of it. Each exclusion is a literal here: dropping one in src fails.
 */
describe('a minted id is the proof for every type the table classifies (go-to-k/cdkd#8967)', () => {
  const EXCLUDED = [
    'AWS::BedrockAgentCore::Browser',
    'AWS::BedrockAgentCore::CodeInterpreter',
    'AWS::EC2::SubnetRouteTableAssociation',
    'AWS::Lambda::WebFunctionRevision',
    'AWS::RDS::DBProxyTargetGroup',
    'AWS::SNS::Subscription',
  ];
  const idOf = (type: string): string =>
    type === 'AWS::EC2::EIP'
      ? '203.0.113.1|eipalloc-0123456789abcdef0'
      : '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

  it('needs an identity for exactly the unproven minted types and every other class', () => {
    const exempt = new Set<string>([...CONTENT_COMPARED_DELETE_TYPES, ...CDKD_NAMESPACE_ID_TYPES]);
    for (const [type, cls] of SDK_PHYSICAL_ID_CLASSES) {
      if (exempt.has(type)) continue;
      expect(orphanDeleteNeedsIdentity(type, idOf(type)), type).toBe(
        cls !== 'minted' || EXCLUDED.includes(type)
      );
    }
  });

  it('names only minted types as answering with an existing resource', () => {
    const minted = SDK_PHYSICAL_ID_CLASSES.filter(([, cls]) => cls === 'minted').map(([t]) => t);
    for (const type of Object.keys(CREATE_MAY_RETURN_EXISTING)) expect(minted).toContain(type);
  });

  it.each([
    ['AWS::EC2::EIP', '203.0.113.1'],
    ['AWS::KMS::Key', 'alias/my-key'],
    ['AWS::EC2::VPC', undefined],
  ])('needs an identity for a %s under %s, which is not the minted id', (type, id) => {
    expect(orphanDeleteNeedsIdentity(type, id)).toBe(true);
  });

  it('deletes a VPC endpoint an interrupted create left, with no journaled identity', async () => {
    const r = await run({
      ops: [
        orphan({
          resourceType: 'AWS::EC2::VPCEndpoint',
          physicalId: 'vpce-0123456789abcdef0',
          createdResourceIdentity: undefined,
        }),
      ],
      live: 'absent',
    });
    expect(deleted(r)).toBe(1);
    expect(r.warned).not.toContain(NOT_PROVEN);
  });

  it('keeps a subscription Subscribe may have only returned', async () => {
    const r = await run({
      ops: [
        orphan({
          resourceType: 'AWS::SNS::Subscription',
          physicalId: 'arn:aws:sns:us-east-1:123456789012:t:0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b',
          createdResourceIdentity: undefined,
        }),
      ],
      live: 'absent',
    });
    expect(deleted(r)).toBe(0);
    expect(r.warned).toContain(NOT_PROVEN);
  });
});

/** A redeploy that made a second resource settles the first: two minted ids name two resources. */
describe('sdkMintedIdsDiffer (go-to-k/cdkd#8968)', () => {
  const A = '1234abcd-12ab-34cd-56ef-1234567890ab';
  const B = 'abcd1234-12ab-34cd-56ef-1234567890ab';
  const KEY_ARN = 'arn:aws:kms:us-east-1:123456789012:key/';
  it.each([
    ['AWS::EC2::VPCEndpoint', 'vpce-0aaaaaaaaaaaaaaaa', 'vpce-0bbbbbbbbbbbbbbbb', true],
    ['AWS::EC2::VPCEndpoint', 'vpce-0aaaaaaaaaaaaaaaa', 'vpce-0aaaaaaaaaaaaaaaa', false],
    ['AWS::KMS::Key', A, B, true],
    ['AWS::KMS::Key', A, KEY_ARN + A, false],
    ['AWS::KMS::Key', A, KEY_ARN + B, false],
    ['AWS::KMS::Key', KEY_ARN + A, KEY_ARN + B, true],
    ['AWS::SecretsManager::Secret', 'arn:aws:secretsmanager:us-east-1:1:secret:s', 'arn:aws:secretsmanager:us-east-1:1:secret:s-AbCdEf', false],
    ['AWS::SQS::Queue', 'q1', 'q2', false],
  ])('%s: %s and %s differ: %s', (type, a, b, differ) => {
    expect(sdkMintedIdsDiffer(type, a, b)).toBe(differ);
    expect(sdkMintedIdsDiffer(type, b, a)).toBe(differ);
  });
});

/** AWS answers a repeated idempotency token with the resource its first use made, whoever used it. */
describe('a create token the template declares (go-to-k/cdkd#8967)', () => {
  const runtime = (attemptedProperties: Record<string, unknown> | undefined) => ({
    resourceType: 'AWS::BedrockAgentCore::Runtime',
    physicalId: 'rt-AbC123xyz',
    provisionedBy: 'sdk' as const,
    attemptedProperties,
  });

  it.each<[string, Record<string, unknown> | undefined, boolean]>([
    ['without a token', { AgentRuntimeName: 'a' }, true],
    ['with a token', { ClientToken: 't' }, false],
    ['with a token the journal masked', { ClientToken: '***' }, false],
    ['when the journal kept no properties', undefined, false],
  ])('the runtime id %s', (_when, sent, proof) => {
    expect(createdIdIsProof(runtime(sent))).toBe(proof);
    expect(
      createdIdIsProof({ ...runtime(sent), provisionedBy: 'cc-api', createdIdentifierUnique: true })
    ).toBe(proof);
    expect(orphanNeedsIdentity(runtime(sent))).toBe(!proof);
  });

  it('lists every declared token an SDK provider sends', () => {
    const dir = join(import.meta.dirname, '../../../src/provisioning/providers');
    const sent = new Set<string>();
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts')) continue;
      const text = readFileSync(join(dir, file), 'utf8');
      for (const m of text.matchAll(
        /\w*[pP]rop\w*(?:\[|\?\.\[)'(\w*(?:ClientToken|CreationToken|RequestToken|IdempotencyToken|CallerReference|CreatorRequestId))'\]/g
      )) {
        sent.add(`${file}: ${m[1]!}`);
      }
    }
    expect([...sent]).toEqual(['agentcore-runtime-provider.ts: ClientToken']);
    expect(Object.values(DECLARED_CREATE_TOKEN)).toEqual(['ClientToken']);
  });
});

describe('a redeploy beside its leftover (go-to-k/cdkd#8968)', () => {
  const settle = (type: string, left: string, now: string, extra: RunOptions = {}) =>
    run({
      ops: [orphan({ resourceType: type, physicalId: left, createdResourceIdentity: undefined })],
      live: 'absent',
      records: { Orphan: { resourceType: type, physicalId: now, provisionedBy: 'sdk', properties: {} } },
      ...extra,
    });
  const VPCE = 'AWS::EC2::VPCEndpoint';
  const KEY = '1234abcd-12ab-34cd-56ef-1234567890ab';
  const KEY_ARN = `arn:aws:kms:us-east-1:123456789012:key/${KEY}`;

  it('deletes only the leftover', async () => {
    const r = await settle(VPCE, 'vpce-0aaaaaaaaaaaaaaaa', 'vpce-0bbbbbbbbbbbbbbbb');
    const calls = (r.provider['delete'] as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.map((c) => c[1])).toEqual(['vpce-0aaaaaaaaaaaaaaaa']);
    expect(r.out.unaddressed).toBe(0);
  });

  it('does not delete again what this deploy already deleted', async () => {
    const r = await settle(VPCE, 'vpce-0aaaaaaaaaaaaaaaa', 'vpce-0bbbbbbbbbbbbbbbb', { alreadyDeleted: true });
    expect(deleted(r)).toBe(0);
    expect(r.out).toEqual({ unaddressed: 0, keepJournal: false });
  });

  it.each(['AWS::EMR::InstanceGroupConfig', 'AWS::EMR::InstanceFleetConfig'])(
    'keeps the entry of an %s, which has no delete of its own',
    async (type) => {
      const r = await settle(type, 'ig-AAAAAAAAAAAA', 'ig-BBBBBBBBBBBB');
      expect(deleted(r)).toBe(0);
    }
  );

  it('keeps a key, and counts it as left, when this stack records one by an alias', async () => {
    const type = 'AWS::KMS::Key';
    const records = { Other: { resourceType: type, physicalId: 'alias/app', properties: {} } };
    const r = await settle(type, KEY, 'alias/app', { records });
    expect(deleted(r)).toBe(0);
    expect(r.out.unaddressed).toBe(1);
    expect(r.warned).toContain('names one of that type by an alias or address');
  });

  it.each<[string, RunOptions]>([
    ['this stack', { records: { Other: { resourceType: 'AWS::KMS::Key', physicalId: 'alias/app', properties: {} } } }],
    ['another stack', { holding: { kind: 'unreadable', byAlias: true, what: 'an alias' } }],
  ])('says nothing about an alias %s records for a key its policy retains', async (_who, extra) => {
    const r = await run({
      ops: [orphan({ resourceType: 'AWS::KMS::Key', physicalId: KEY, deletionPolicy: 'Retain' })],
      live: 'absent',
      ...extra,
    });
    expect(deleted(r)).toBe(0);
    expect(r.out.unaddressed).toBe(0);
    expect(r.warned).not.toContain('alias');
  });

  it('settles a key another stack may name by an alias, instead of asking again', async () => {
    const r = await run({
      ops: [orphan({ resourceType: 'AWS::KMS::Key', physicalId: KEY, createdResourceIdentity: undefined })],
      live: 'absent',
      holding: { kind: 'unreadable', byAlias: true, what: 'the state record of stack Other names one' },
    });
    expect(deleted(r)).toBe(0);
    expect(r.out).toMatchObject({ unaddressed: 1, keepJournal: false });
  });

  it('keeps a key this stack records under its ARN', async () => {
    const r = await settle('AWS::KMS::Key', KEY, KEY_ARN);
    expect(deleted(r)).toBe(0);
  });

  it('keeps a key another stack records under its ARN', async () => {
    const scan = makeForeignHolderScan({
      listStacks: async () => [{ stackName: 'Other', region: REGION }],
      getState: async () => ({
        state: { resources: { K: { resourceType: 'AWS::KMS::Key', physicalId: KEY_ARN } }, outputs: {} },
      }),
    } as never)({ stackName: 'S', region: REGION });
    const r = await run({
      ops: [orphan({ resourceType: 'AWS::KMS::Key', physicalId: KEY, createdResourceIdentity: undefined })],
      live: 'absent',
      foreignHolder: scan,
    });
    expect(deleted(r)).toBe(0);
    expect(r.warned).toContain('Other');
  });
});

it('tells apart two stream consumers that share a name and a second, on two streams', () => {
  const type = 'AWS::Kinesis::StreamConsumer';
  const arn = (stream: string): string =>
    `arn:aws:kinesis:us-east-1:123456789012:stream/${stream}/consumer/app:1700000000`;
  const record = { resourceType: type, physicalId: arn('one') } as never;
  expect(recordHoldsId(record, type, arn('one'))).toBe(true);
  expect(recordHoldsId(record, type, arn('two'))).toBe(false);
  expect(sdkMintedIdsDiffer(type, arn('one'), arn('two'))).toBe(true);
  expect(sdkMintedIdsDiffer(type, arn('one'), arn('one'))).toBe(false);
});

it('hides which key it holds when it records one by an alias', () => {
  const type = 'AWS::KMS::Key';
  const id = '1234abcd-12ab-34cd-56ef-1234567890ab';
  const record = (physicalId: string) => ({ resourceType: type, physicalId, properties: {} }) as never;
  expect(recordHidesItsId(record('alias/app'), type)).toBe(true);
  expect(recordHidesItsId(record(id), type)).toBe(false);
  expect(recordHidesItsId(record(`arn:aws:kms:us-east-1:123456789012:key/${id}`), type)).toBe(false);
  const left = {
    logicalId: 'New',
    changeType: 'CREATE',
    resourceType: type,
    physicalId: id,
    physicalIdRecoveredFromError: true,
    deletionPolicy: 'Delete',
    attemptedProperties: {},
  } as never;
  expect(classifyFailedOp(left, { Old: record('alias/app') })).toBe('skip-failed-mismatch');
  expect(classifyFailedOp(left, {})).toBe('delete-failed-create');
  const retained = { ...(left as object), deletionPolicy: 'Retain' } as never;
  expect(classifyFailedOp(retained, { Old: record('alias/app') })).toBe('orphan-failed-create-retain');
});

it('cannot tell whether another stack holds the key it records by an alias', async () => {
  const type = 'AWS::KMS::Key';
  const scan = makeForeignHolderScan({
    listStacks: async () => [{ stackName: 'Other', region: 'us-east-1' }],
    getState: async () => ({
      state: { resources: { K: { resourceType: type, physicalId: 'alias/app' } }, outputs: {} },
    }),
  } as never)({ stackName: 'App', region: 'us-east-1' });
  expect(await scan(type, '1234abcd-12ab-34cd-56ef-1234567890ab')).toMatchObject({
    kind: 'unreadable',
    what: expect.stringContaining('Other'),
  });
  expect(await scan('AWS::EC2::VPCEndpoint', 'vpce-0aaaaaaaaaaaaaaaa')).toBeUndefined();
});

it('reads an alias another Region records as another key', async () => {
  const type = 'AWS::KMS::Key';
  const scan = makeForeignHolderScan({
    listStacks: async () => [{ stackName: 'Other', region: 'eu-west-1' }],
    getState: async () => ({
      state: { resources: { K: { resourceType: type, physicalId: 'alias/app' } }, outputs: {} },
    }),
  } as never)({ stackName: 'App', region: 'us-east-1' });
  expect(await scan(type, '1234abcd-12ab-34cd-56ef-1234567890ab')).toBeUndefined();
});

it('proves no difference where Cloud Control made either side', () => {
  const type = 'AWS::EC2::VPCEndpoint';
  const op = { resourceType: type, physicalId: 'vpce-0aaaaaaaaaaaaaaaa' };
  const record = { resourceType: type, physicalId: 'vpce-0bbbbbbbbbbbbbbbb' };
  const differs = (o: object, r: object): boolean =>
    mintedRecordDiffers({ ...op, ...o } as never, { ...record, ...r } as never);
  expect(differs({}, {})).toBe(true);
  expect(differs({ provisionedBy: 'cc-api' }, {})).toBe(false);
  expect(differs({}, { provisionedBy: 'cc-api' })).toBe(false);
});
