/**
 * go-to-k/cdkd#8320: reversing a replacement re-adopts a surviving old
 * resource, and warns that it could not prove the survivor is the recorded
 * one unless the type's physical id proves it. #7378 decided that from a
 * hand-picked list of 12 EC2 / ELBv2 types, so an ECS task definition (an
 * ARN with an AWS-assigned revision) still warned. The decision now reads the
 * reviewed SDK physical-id classification (`SDK_PHYSICAL_ID_CLASSES`), so
 * this walks that whole population, each class against the outcome it owes.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  PHYSICAL_ID_IS_IDENTITY_TYPES,
  SURVIVOR_IDENTITY_ATTRIBUTES,
  physicalIdIsIdentity,
} from '../../../src/deployment/recorded-identity-attributes.js';
import { SDK_PHYSICAL_ID_CLASSES } from '../../../src/deployment/physical-id-classes.js';
import { SURVIVOR_LIVE_READ_TYPES } from '../../../src/deployment/rollback-executor/replaced-survivor.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const typesOf = (cls: string): string[] =>
  SDK_PHYSICAL_ID_CLASSES.filter(([, c]) => c === cls).map(([t]) => t);
/**
 * `minted` types whose id does not prove the survivor (audited per provider,
 * #8322 review: a read not by the id, or an id not known to be unique): a
 * literal, so a type dropped from the src exclusion fails here.
 */
const MINTED_NOT_READ_BY_ID = [
  'AWS::BedrockAgentCore::Browser',
  'AWS::BedrockAgentCore::CodeInterpreter',
  'AWS::Lambda::WebFunctionRevision',
  'AWS::RDS::DBProxyTargetGroup',
];
const MINTED = typesOf('minted').filter((t) => !MINTED_NOT_READ_BY_ID.includes(t));
/**
 * Types whose id never proves the survivor and no identity attribute or live
 * read (an S3 bucket's holder, #6621) proves it either.
 */
const UNPROVEN = SDK_PHYSICAL_ID_CLASSES.filter(
  ([t, c]) =>
    (c !== 'minted' || MINTED_NOT_READ_BY_ID.includes(t)) &&
    !Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, t) &&
    !Object.hasOwn(SURVIVOR_LIVE_READ_TYPES, t)
).map(([t]) => t);

/** Ids for the types whose minted id has a required shape. */
const SHAPED_IDS: Readonly<Record<string, Record<string, string>>> = {
  'AWS::EC2::EIP': {
    old: '203.0.113.1|eipalloc-0aaaaaaaaaaaaaaaa',
    new: '203.0.113.2|eipalloc-0bbbbbbbbbbbbbbbb',
  },
  'AWS::KMS::Key': {
    old: '1234abcd-12ab-34cd-56ef-1234567890ab',
    new: 'mrk-0123456789abcdef0123456789abcdef',
  },
};

/** An id of the shape the type records: its #7378 prefix where it has one. */
const idFor = (type: string, tag: string): string =>
  SHAPED_IDS[type]?.[tag] ??
  `${Object.hasOwn(PHYSICAL_ID_IS_IDENTITY_TYPES, type) ? PHYSICAL_ID_IS_IDENTITY_TYPES[type] : ''}${tag}-0123456789abcdef`;

describe('the population (go-to-k/cdkd#8320)', () => {
  // Literal floors: a classification that loses its rows must fail, not
  // walk an empty set.
  it('walks every class', () => {
    expect(MINTED.length).toBeGreaterThanOrEqual(58);
    for (const t of MINTED_NOT_READ_BY_ID) expect(typesOf('minted'), t).toContain(t);
    expect(UNPROVEN.length).toBeGreaterThanOrEqual(60);
    expect(typesOf('generated').sort()).toEqual([
      'AWS::CloudFormation::WaitCondition',
      'AWS::CloudFormation::WaitConditionHandle',
      'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    ]);
  });

  it('covers every #7378 prefix type as minted', () => {
    for (const type of Object.keys(PHYSICAL_ID_IS_IDENTITY_TYPES)) {
      // NetworkInterface and ListenerRule run on Cloud Control, so they have
      // no SDK row; their prefix alone proves them.
      if (!SDK_PHYSICAL_ID_CLASSES.some(([t]) => t === type)) continue;
      expect(MINTED, type).toContain(type);
    }
  });

  it('keys no minted type on an identity attribute as well', () => {
    for (const type of MINTED) expect(Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, type), type).toBe(false);
  });

  it('proves a minted id only on a record an SDK provider created', () => {
    for (const type of MINTED) {
      const id = idFor(type, 'old');
      expect(physicalIdIsIdentity(type, id, 'sdk'), type).toBe(true);
      expect(physicalIdIsIdentity(type, '', 'sdk'), type).toBe(false);
      const prefixed = Object.hasOwn(PHYSICAL_ID_IS_IDENTITY_TYPES, type);
      // A prefix proves the id on any route; without one only the SDK review does.
      expect(physicalIdIsIdentity(type, id, 'cc-api'), type).toBe(prefixed);
      expect(physicalIdIsIdentity(type, id, undefined), type).toBe(prefixed);
    }
    for (const type of UNPROVEN) {
      expect(physicalIdIsIdentity(type, idFor(type, 'old'), 'sdk'), type).toBe(false);
    }
  });

  it('proves a shaped type only in its minted shape', () => {
    // A bare public IP: AWS can hand a released one to another allocation.
    expect(physicalIdIsIdentity('AWS::EC2::EIP', '203.0.113.1', 'sdk')).toBe(false);
    expect(physicalIdIsIdentity('AWS::EC2::EIP', 'eipalloc-0aaaaaaaaaaaaaaaa', 'sdk')).toBe(true);
    // An alias an explicit import recorded can point at another key.
    for (const id of ['alias/app', 'arn:aws:kms:us-east-1:123456789012:alias/app']) {
      expect(physicalIdIsIdentity('AWS::KMS::Key', id, 'sdk'), id).toBe(false);
    }
    expect(
      physicalIdIsIdentity(
        'AWS::KMS::Key',
        'arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab',
        'sdk'
      )
    ).toBe(true);
  });
});

describe('reverse replacement of a survivor, every SDK type (go-to-k/cdkd#8320)', () => {
  let live: Set<string>;
  let provider: Record<string, unknown> & {
    create: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  let warns: string[];
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    live = new Set();
    provider = {
      create: vi.fn(async () => ({ physicalId: 'recreated', attributes: {} })),
      delete: vi.fn(async (_l: string, physicalId: string) => {
        live.delete(physicalId);
      }),
      readCurrentState: vi.fn(async (physicalId: string) =>
        live.has(physicalId) ? { Name: 'x' } : RESOURCE_NOT_FOUND
      ),
    };
    warns = [];
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((m: string) => warns.push(m)),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: (r: { provisionedBy?: string }) => ({
          provider,
          provisionedBy: r.provisionedBy ?? 'sdk',
        }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const rec = (type: string, physicalId: string, route: 'sdk' | 'cc-api'): ResourceState => ({
    physicalId,
    resourceType: type,
    properties: { Name: physicalId },
    attributes: {},
    dependencies: [],
    provisionedBy: route,
  });

  /** `route` is the OLD record's; `newRoute` the replacement's (the op's). */
  const reverse = async (type: string, route: 'sdk' | 'cc-api', newRoute = route) => {
    const oldId = idFor(type, 'old');
    const newId = idFor(type, 'new');
    live = new Set([oldId, newId]);
    const s = { Res: rec(type, newId, newRoute) };
    const op: CompletedOperation = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: type,
      provisionedBy: newRoute,
      physicalId: newId,
      previousState: rec(type, oldId, route),
      oldResourceRetained: false,
      oldResourceMaySurvive: 'deferred',
      // What every deploy journals for a credential rotation no resource reads.
      readersPresent: false,
      readerStarted: false,
    };
    const result = await replayRollback([op], s, 'S', ctx);
    return {
      failures: result.failures,
      readopted: s['Res'].physicalId === oldId,
      unverified: warns.filter((w) => w.includes('cdkd could not prove')),
    };
  };

  it.each(MINTED)('%s: an SDK-created survivor is re-adopted with no warning', async (type) => {
    const r = await reverse(type, 'sdk');
    expect(r.failures).toBe(0);
    expect(r.readopted).toBe(true);
    expect(provider.create).not.toHaveBeenCalled();
    expect(r.unverified).toEqual([]);
  });

  it.each(UNPROVEN)('%s: a survivor its id cannot prove still warns', async (type) => {
    const r = await reverse(type, 'sdk');
    expect(r.failures).toBe(0);
    expect(r.readopted).toBe(true);
    expect(r.unverified).toHaveLength(1);
  });

  it('a minted type recorded through Cloud Control still warns (outside the SDK review)', async () => {
    const r = await reverse('AWS::ECS::TaskDefinition', 'cc-api');
    expect(r.readopted).toBe(true);
    expect(r.unverified).toHaveLength(1);
  });

  // The OLD record's route decides, not the replacement's: it is the old
  // physical id that is being proven.
  it('reads the route off the old record, not the replacement', async () => {
    const ccOld = await reverse('AWS::ECS::TaskDefinition', 'cc-api', 'sdk');
    expect(ccOld.unverified).toHaveLength(1);
    warns = [];
    const sdkOld = await reverse('AWS::ECS::TaskDefinition', 'sdk', 'cc-api');
    expect(sdkOld.unverified).toEqual([]);
  });
});
