import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8165: a Cloud Control update refused over a value AWS FILLED IN
// from a sibling the template declares (a FARGATE job definition's
// FargatePlatformConfiguration after PlatformCapabilities is removed) is
// re-sent ONCE without the undeclared, non-empty members the refusal NAMES.
// The measured refusals below are each covered by the retry ALONE: the
// per-type rows (`CC_READ_BACK_DEFAULT_PATHS`) are never applied here, since
// `sendWithEmptyKeyRetry` runs after them in update.ts.

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearRemovableMembersCache,
  retryDebugLogs,
  schemaNamedRemovableMembers,
  sendWithEmptyKeyRetry,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CONTENT_ERROR_CODES,
  isContentRefusalCode,
  nameSpelledIn,
  namedMemberRetryPatch,
} from '../../../src/provisioning/cc-named-member-retry.js';
import { schemaMemberGuard } from '../../../src/provisioning/cc-patch-model.js';
import { CC_READ_BACK_DEFAULT_PATHS } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { NESTED_REQUIRED } from '../../../src/provisioning/nested-required.generated.js';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';
import { immutablePathsBeyondSchema } from '../../../src/provisioning/cc-update-immutable-paths.js';
import { HandlerErrorCode } from '@aws-sdk/client-cloudcontrol';

/**
 * (d) from the COMMITTED schema snapshots: a member is removable unless it is
 * at, above or below a create-only / read-only / known-immutable path, or its
 * parent lists it required. (Map entries are not in any snapshot; the one map
 * row is excluded by name below, with its reason.)
 */
function snapshotGuard(type: string): (at: readonly string[]) => boolean {
  const guarded = [
    ...(CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
    ...(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
    ...immutablePathsBeyondSchema(type),
  ];
  return (at) => {
    const named = at.filter((t) => !/^\d+$/.test(t));
    const overlaps = (g: readonly string[]): boolean => {
      const gn = g.filter((t) => t !== '*');
      return gn.every((t, i) => i >= named.length || t === named[i]);
    };
    if (guarded.some(overlaps)) return false;
    const member = named[named.length - 1]!;
    const required =
      named.length === 1
        ? (TOP_LEVEL_REQUIRED.get(type) ?? [])
        : (NESTED_REQUIRED.get(type)?.get(named.slice(0, -1).join('.')) ?? []);
    return !required.includes(member);
  };
}
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

type Bag = Record<string, unknown>;

/** The update's FAILED event, as cloud-control/wait.ts throws it. */
const failed = (text: string, logicalId = 'R'): Error =>
  Object.assign(new Error(`UPDATE failed for ${logicalId}: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
  });
/** Cloud Control's synchronous refusal. */
const validation = (text: string): Error =>
  Object.assign(new Error(text), { name: 'ValidationException' });

const ANY = (): Promise<(t: readonly string[]) => boolean> => Promise.resolve(() => true);
const NONE = (): Promise<undefined> => Promise.resolve(undefined);

interface Measured {
  readonly name: string;
  /** The resource type, for the committed schema snapshots' guard check. */
  readonly type: string;
  readonly live: Bag;
  readonly desired: Bag;
  readonly patch: JsonPatchOp[];
  readonly error: Error;
  /** The removals the retry must add, and nothing else. */
  readonly removes: readonly string[];
}

const BATCH_TRAILER =
  ', RequestId: 2b7091fc-8441-4ee7-8b35-44dfc21f501f (Service: Batch, Status Code: 400, Request ID: 2b7091fc-8441-4ee7-8b35-44dfc21f501f) (SDK Attempt Count: 1)';
const IMAGE = 'public.ecr.aws/amazonlinux/amazonlinux:latest';
const RESOURCES = [
  { Type: 'VCPU', Value: '1' },
  { Type: 'MEMORY', Value: '2048' },
];
const TASK = { ExecutionRoleArn: 'arn:aws:iam::1:role/r', Containers: [{ Name: 'main', Image: IMAGE }] };

// Each read model, patch and text as measured (us-east-1); see the issue cited.
const MEASURED: readonly Measured[] = [
  {
    name: 'Batch ContainerProperties (#8165)',
    type: 'AWS::Batch::JobDefinition',
    live: {
      Type: 'container',
      PlatformCapabilities: ['FARGATE'],
      ContainerProperties: {
        Image: IMAGE,
        ResourceRequirements: RESOURCES,
        Command: [],
        FargatePlatformConfiguration: { PlatformVersion: 'LATEST' },
      },
    },
    desired: { Type: 'container', ContainerProperties: { Image: IMAGE, ResourceRequirements: RESOURCES } },
    patch: [{ op: 'remove', path: '/PlatformCapabilities' }],
    error: failed(
      `Error executing request, Exception : fargatePlatformConfiguration not applicable for EC2.${BATCH_TRAILER}`
    ),
    removes: ['/ContainerProperties/FargatePlatformConfiguration'],
  },
  {
    name: 'Batch EcsProperties (#8165)',
    type: 'AWS::Batch::JobDefinition',
    live: {
      Type: 'container',
      PlatformCapabilities: ['FARGATE'],
      EcsProperties: { TaskProperties: [{ ...TASK, PlatformVersion: 'LATEST', Volumes: [] }] },
    },
    desired: { Type: 'container', EcsProperties: { TaskProperties: [TASK] } },
    patch: [{ op: 'remove', path: '/PlatformCapabilities' }],
    error: failed(
      `Error executing request, Exception : platformVersion not applicable for EC2.${BATCH_TRAILER}`
    ),
    removes: ['/EcsProperties/TaskProperties/0/PlatformVersion'],
  },
  {
    name: 'Cassandra WarmThroughput (#8078)',
    type: 'AWS::Cassandra::Table',
    live: {
      KeyspaceName: 'ks',
      BillingMode: { Mode: 'PROVISIONED', ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 } },
      WarmThroughput: { ReadUnitsPerSecond: 5, WriteUnitsPerSecond: 5 },
    },
    desired: { KeyspaceName: 'ks' },
    patch: [{ op: 'remove', path: '/BillingMode' }],
    error: failed('WarmThroughput ReadUnitsPerSecond cannot be less than on-demand default (12000)'),
    removes: ['/WarmThroughput'],
  },
  {
    name: 'EC2 Volume gp2 Iops (#7237)',
    type: 'AWS::EC2::Volume',
    live: { AvailabilityZone: 'us-east-1a', Size: 1, VolumeType: 'gp2', Iops: 100 },
    desired: { AvailabilityZone: 'us-east-1a', Size: 2, VolumeType: 'gp2' },
    patch: [{ op: 'replace', path: '/Size', value: 2 }],
    error: failed('The parameter iops is not supported for gp2 volumes.'),
    // `Iops` is ONE word at the top level ("iops" is also plain English), so
    // the retry never takes it alone; the AWS::EC2::Volume row carries it.
    removes: [],
  },
  {
    name: 'VpcLattice association domains (#8055)',
    type: 'AWS::VpcLattice::ServiceNetworkVpcAssociation',
    live: {
      VpcIdentifier: 'vpc-1',
      PrivateDnsEnabled: true,
      SecurityGroupIds: ['sg-1'],
      DnsOptions: { PrivateDnsPreference: 'VERIFIED_DOMAINS_ONLY', PrivateDnsSpecifiedDomains: ['*'] },
    },
    desired: { VpcIdentifier: 'vpc-1', PrivateDnsEnabled: true },
    patch: [{ op: 'remove', path: '/SecurityGroupIds' }],
    error: failed(
      'privateDnsSpecifiedDomains cannot be specified if privateDnsPreference is VERIFIED_DOMAINS_ONLY/ALL_DOMAINS'
    ),
    // Both named; their parent DnsOptions is undeclared too, so it goes whole
    // (go-to-k/cdkd#8729; #8055 measured the update succeeding without it).
    removes: ['/DnsOptions'],
  },
  {
    name: 'Verified Access trust provider SseSpecification (#8729)',
    type: 'AWS::EC2::VerifiedAccessTrustProvider',
    live: {
      TrustProviderType: 'user',
      UserTrustProviderType: 'oidc',
      PolicyReferenceName: 'idp',
      OidcOptions: { Issuer: 'https://example.com/oidc', ClientId: 'cid', Scope: 'openid' },
      SseSpecification: {
        CustomerManagedKeyEnabled: true,
        KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k',
      },
    },
    desired: { TrustProviderType: 'user', UserTrustProviderType: 'oidc', PolicyReferenceName: 'idp' },
    patch: [{ op: 'remove', path: '/OidcOptions' }],
    error: failed(
      'The VerifiedAccessTrustProvider is already encrypted with the provided KMS key arn:aws:kms:us-east-1:123456789012:key/k. Use parameter KmsKeyArn if you want to change the KMS key. (Service: Ec2, Status Code: 400, Request ID: b3a1eef3-bf1c-48a4-9bda-b3d59660ebcd) (SDK Attempt Count: 1)'
    ),
    // Named: KmsKeyArn. Removing it alone is refused ("Invalid value for
    // parameter KmsKeyArn"); without the whole undeclared SseSpecification the
    // update completes and AWS keeps the key (measured, us-east-1).
    removes: ['/SseSpecification'],
  },
  {
    name: 'Connect User VoiceEnhancementConfigs (#6820)',
    type: 'AWS::Connect::User',
    live: { Username: 'u', VoiceEnhancementConfigs: [{ Channel: 'VOICE' }] },
    desired: { Username: 'u', PhoneConfig: { PhoneType: 'SOFT_PHONE' } },
    patch: [{ op: 'add', path: '/PhoneConfig', value: { PhoneType: 'SOFT_PHONE' } }],
    error: validation(
      'Model validation failed (#/VoiceEnhancementConfigs/0: required key [VoiceEnhancementMode] not found)'
    ),
    removes: ['/VoiceEnhancementConfigs'],
  },
];

/** Drive `sendWithEmptyKeyRetry` the way update.ts does on a deploy. */
async function drive(
  m: Pick<Measured, 'live' | 'desired' | 'patch' | 'error'>,
  overrides: Partial<Parameters<typeof sendWithEmptyKeyRetry>[0]> = {}
): Promise<{ sent: JsonPatchOp[][]; outcome: 'ok' | Error }> {
  const sent: JsonPatchOp[][] = [];
  let outcome: 'ok' | Error = 'ok';
  try {
    await sendWithEmptyKeyRetry({
      patch: m.patch,
      desired: m.desired,
      // The up-front empty pass is the #8078 code's; keep it out of these cases.
      removable: NONE,
      namedRemovable: ANY,
      retryNamedUndeclaredMembers: true,
      readLiveModel: () => Promise.resolve(structuredClone(m.live)),
      send: (ops) => {
        sent.push([...ops]);
        return sent.length === 1 ? Promise.reject(m.error) : Promise.resolve('done');
      },
      onRetry: () => undefined,
      ...overrides,
    });
  } catch (error) {
    outcome = error as Error;
  }
  return { sent, outcome };
}

describe('named-member retry covers each measured refusal alone (go-to-k/cdkd#8165)', () => {
  it('walks a population, not one case', () => {
    expect(MEASURED.length).toBeGreaterThanOrEqual(6);
    expect(MEASURED.filter((m) => m.removes.length > 0).length).toBeGreaterThanOrEqual(5);
  });

  for (const m of MEASURED) {
    // (d) on the type's REAL schema, as far as the committed snapshots carry
    // it: every member the retry removes is optional, not create-only and not
    // read-only, so the schema guard lets the measured case through (the
    // cases below use a permissive guard; the guard's own refusals are the
    // declines' tests).
    it(`${m.name}: the committed schema snapshots guard none of the removed members`, () => {
      const overlaps = (guarded: readonly string[], at: readonly string[]): boolean =>
        guarded.every((g, i) => i >= at.length || g === at[i] || g === '*');
      for (const pointer of m.removes) {
        const at = pointer.slice(1).split('/').filter((t) => !/^\d+$/.test(t));
        expect(CREATE_ONLY_PATHS_SNAPSHOT.has(m.type), m.type).toBe(true);
        for (const p of CREATE_ONLY_PATHS_SNAPSHOT.get(m.type) ?? []) {
          expect(overlaps(p, at), `create-only ${p.join('.')}`).toBe(false);
        }
        for (const p of READ_ONLY_PATHS_SNAPSHOT.get(m.type) ?? []) {
          expect(overlaps(p, at), `read-only ${p.join('.')}`).toBe(false);
        }
        const member = at[at.length - 1]!;
        const required =
          at.length === 1
            ? (TOP_LEVEL_REQUIRED.get(m.type) ?? [])
            : (NESTED_REQUIRED.get(m.type)?.get(at.slice(0, -1).join('.')) ?? []);
        expect(required, `${at.join('.')} required`).not.toContain(member);
      }
    });

    if (m.removes.length === 0) {
      it(`${m.name}: a one-word top-level name is not the retry's (its row carries it)`, async () => {
        const { sent, outcome } = await drive(m);
        expect(outcome).toBe(m.error);
        expect(sent).toHaveLength(1);
      });
      continue;
    }

    it(`${m.name}: re-sent once with exactly the named, undeclared members removed`, async () => {
      const logged: string[][] = [];
      const { sent, outcome } = await drive(m, { onNamedMemberRetry: (p) => logged.push([...p]) });
      expect(logged).toEqual([[...m.removes]]);
      expect(outcome).toBe('ok');
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual(m.patch);
      expect(sent[1]).toEqual([...m.patch, ...m.removes.map((path) => ({ op: 'remove', path }))]);
    });

    it(`${m.name}: never on drift --revert (the bag is the read-back)`, async () => {
      // The TEMPLATE bag with the revert flag, so the flag alone decides it.
      const { sent, outcome } = await drive(m, { desiredIsReadBack: true });
      expect(outcome).toBe(m.error);
      expect(sent).toHaveLength(1);
    });

    it(`${m.name}: never without the opt-in (a protection flip's empty bag)`, async () => {
      const { sent, outcome } = await drive(m, { retryNamedUndeclaredMembers: undefined, desired: {} });
      expect(outcome).toBe(m.error);
      expect(sent).toHaveLength(1);
    });

    it(`${m.name}: the template declaring every named member -> no retry`, async () => {
      const desired = structuredClone(m.live);
      const { sent, outcome } = await drive({ ...m, desired });
      expect(outcome).toBe(m.error);
      expect(sent).toHaveLength(1);
    });

    it(`${m.name}: the schema guarding every named member -> no retry`, async () => {
      const { sent, outcome } = await drive(m, { namedRemovable: () => Promise.resolve(() => false) });
      expect(outcome).toBe(m.error);
      expect(sent).toHaveLength(1);
    });

    it(`${m.name}: an unreadable schema -> no retry`, async () => {
      const { sent, outcome } = await drive(m, { namedRemovable: NONE });
      expect(outcome).toBe(m.error);
      expect(sent).toHaveLength(1);
    });

    it(`${m.name}: the retry's own refusal propagates (one retry, never a loop)`, async () => {
      const second = failed('still refused: fargatePlatformConfiguration iops WarmThroughput');
      const sent: JsonPatchOp[][] = [];
      await expect(
        sendWithEmptyKeyRetry({
          patch: m.patch,
          desired: m.desired,
          removable: NONE,
          namedRemovable: ANY,
          retryNamedUndeclaredMembers: true,
          readLiveModel: () => Promise.resolve(structuredClone(m.live)),
          send: (ops) => {
            sent.push([...ops]);
            return Promise.reject(sent.length === 1 ? m.error : second);
          },
          onRetry: () => undefined,
        })
      ).rejects.toBe(second);
      expect(sent).toHaveLength(2);
    });
  }
});

describe('namedMemberRetryPatch declines (go-to-k/cdkd#8165)', () => {
  const live = {
    Sibling: 'x',
    FilledConfig: { Version: 'LATEST' },
    EmptyList: [],
    Deep: { Items: [{ FilledConfig: 'a' }] },
  };
  const all = (): boolean => true;

  it('a member the refusal does not name is kept', () => {
    expect(namedMemberRetryPatch([], {}, live, 'something else is wrong', all)).toBeUndefined();
  });

  it('a named member the template declares is kept', () => {
    expect(
      namedMemberRetryPatch([], { FilledConfig: { Version: '1' }, Deep: live.Deep }, live, 'filledConfig not applicable', all)
    ).toBeUndefined();
  });

  it('a named member an op writes, or one below or above an op, is kept', () => {
    const write: JsonPatchOp[] = [{ op: 'replace', path: '/FilledConfig', value: { Version: '1' } }];
    expect(namedMemberRetryPatch(write, { Deep: live.Deep }, live, 'filledConfig is wrong', all)).toBeUndefined();
    const below: JsonPatchOp[] = [{ op: 'replace', path: '/FilledConfig/Version', value: '1' }];
    expect(namedMemberRetryPatch(below, { Deep: live.Deep }, live, 'filledConfig is wrong', all)).toBeUndefined();
    const above: JsonPatchOp[] = [{ op: 'replace', path: '/Deep', value: { Items: [{ FilledConfig: 'b' }] } }];
    expect(namedMemberRetryPatch(above, {}, live, 'Deep filledConfig is wrong', all)).toEqual([
      ...above,
      { op: 'remove', path: '/FilledConfig' },
    ]);
  });

  it('a named EMPTY member is the empty-member pass\'s, not this one', () => {
    expect(namedMemberRetryPatch([], {}, live, 'emptyList is wrong', all)).toBeUndefined();
    for (const empty of [[], {}, '', null]) {
      expect(
        namedMemberRetryPatch([], {}, { EmptyList: empty }, 'emptyList is wrong', all),
        JSON.stringify(empty)
      ).toBeUndefined();
    }
    for (const filled of [0, false, 'x', ['x'], { a: 1 }]) {
      expect(
        namedMemberRetryPatch([], {}, { EmptyList: filled }, 'emptyList is wrong', all),
        JSON.stringify(filled)
      ).toEqual([{ op: 'remove', path: '/EmptyList' }]);
    }
  });

  it('a named member the schema guards (required / create-only / read-only / map entry) is kept', () => {
    const schema = {
      properties: {
        ReqValue: { type: 'string' },
        CreatedName: { type: 'string' },
        ReadOnlyId: { type: 'string' },
        AttrMap: { type: 'object', patternProperties: { '.*': { type: 'string' } } },
        FreeConfig: { type: 'object', properties: { InnerValue: { type: 'string' } } },
      },
      required: ['ReqValue'],
      createOnlyProperties: ['/properties/CreatedName'],
      readOnlyProperties: ['/properties/ReadOnlyId'],
    };
    const guard = schemaMemberGuard(schema);
    const model = { ReqValue: 'r', CreatedName: 'c', ReadOnlyId: 'x', AttrMap: { entryKey: 'v' }, FreeConfig: { InnerValue: 'i' } };
    for (const name of ['ReqValue', 'CreatedName', 'ReadOnlyId', 'entryKey']) {
      expect(namedMemberRetryPatch([], {}, model, `${name} is wrong`, guard), name).toBeUndefined();
    }
    // Its undeclared parent goes whole (go-to-k/cdkd#8729).
    expect(namedMemberRetryPatch([], {}, model, 'innerValue is wrong', guard)).toEqual([
      { op: 'remove', path: '/FreeConfig' },
    ]);
    expect(
      namedMemberRetryPatch([], { FreeConfig: {} }, model, 'innerValue is wrong', guard)
    ).toEqual([{ op: 'remove', path: '/FreeConfig/InnerValue' }]);
    // Never lifted to a top-level member whose measured removal resets it (#8729 review):
    // the VerifiedAccessInstance `Tags` row is `reset` in CC_TOP_LEVEL_REMOVALS.
    const tagged = { Tags: { InnerValue: 'i', Other: 'o' } };
    expect(namedMemberRetryPatch([], {}, tagged, 'innerValue is wrong', all)).toEqual([
      { op: 'remove', path: '/Tags' },
    ]);
    expect(
      namedMemberRetryPatch([], {}, tagged, 'innerValue is wrong', all, 'AWS::EC2::VerifiedAccessInstance')
    ).toEqual([{ op: 'remove', path: '/Tags/InnerValue' }]);
  });

  it("words of the SDK trailers never name a member (Service, Request ID)", () => {
    for (const [name, trailer] of [
      ['Count', '(SDK Attempt Count: 1)'],
      ['RequestToken', '(RequestToken: abc)'],
      ['HandlerErrorCode', '(HandlerErrorCode: InvalidRequest)'],
    ] as const) {
      // Without the trailer cut, the member's name IS in the text.
      expect(nameSpelledIn(name, trailer)).toBe(true);
      expect(
        namedMemberRetryPatch([], {}, { [name]: 'v' }, `nothing ${trailer}`, all),
        trailer
      ).toBeUndefined();
    }
    const model = { Service: 'svc', RequestId: 'r' };
    expect(
      namedMemberRetryPatch(
        [],
        {},
        model,
        'nothing here, RequestId: abc (Service: Batch, Status Code: 400, Request ID: abc) (SDK Attempt Count: 1)',
        all
      )
    ).toBeUndefined();
  });

  it('a request that cannot be rebuilt, or no read model, decides nothing', () => {
    const bad: JsonPatchOp[] = [{ op: 'replace', path: '/Missing/Deeper', value: 1 }];
    expect(namedMemberRetryPatch(bad, {}, live, 'filled', all)).toBeUndefined();
    expect(namedMemberRetryPatch([], {}, undefined, 'filled', all)).toBeUndefined();
  });

  it('an array the read model holds in another order keeps a member declared on ANY element', () => {
    const model = { Items: [{ Key: 'a', FilledValue: 'filled' }, { Key: 'b' }] };
    const desired = { Items: [{ Key: 'b' }, { Key: 'a', FilledValue: 'filled' }] };
    expect(namedMemberRetryPatch([], desired, model, 'filledValue is wrong', all)).toBeUndefined();
    // No element declares it: AWS filled it.
    expect(
      namedMemberRetryPatch([], { Items: [{ Key: 'b' }, { Key: 'a' }] }, model, 'filledValue is wrong', all)
    ).toEqual([{ op: 'remove', path: '/Items/0/FilledValue' }]);
  });

  it("cdkd's own [hint: ...] never names a member", () => {
    const model = { Handler: 'index.handler', Policy: '{}' };
    expect(
      namedMemberRetryPatch(
        [],
        {},
        model,
        'nothing [hint: this 403 was returned by lambda to the AWS-managed resource handler running the Policy update]',
        all
      )
    ).toBeUndefined();
  });

  // Every SDK HandlerErrorCode, classified by hand: a code the SDK adds fails
  // here until it is placed (go-to-k/cdkd#8165 review).
  const CONTENT = ['GeneralServiceException', 'InvalidRequest'];
  const NON_CONTENT = [
    'AccessDenied',
    'AlreadyExists',
    'InternalFailure',
    'InvalidCredentials',
    'NetworkFailure',
    'NotFound',
    'NotStabilized',
    'NotUpdatable',
    'ResourceConflict',
    'ServiceInternalError',
    'ServiceLimitExceeded',
    'ServiceTimeout',
    'Throttling',
    'UnauthorizedTaggingOperation',
  ];

  it('every SDK HandlerErrorCode is classified, and only content codes retry', () => {
    const sdk = Object.values(HandlerErrorCode).sort();
    expect(sdk.length).toBeGreaterThanOrEqual(16);
    expect([...CONTENT, ...NON_CONTENT].sort()).toEqual(sdk);
    expect([...CONTENT_ERROR_CODES].sort()).toEqual(CONTENT);
    for (const code of sdk) expect(isContentRefusalCode(code), code).toBe(CONTENT.includes(code));
    // A synchronous ValidationException carries no code; an unknown one is refused.
    expect(isContentRefusalCode(undefined)).toBe(true);
    expect(isContentRefusalCode('SomeFutureCode')).toBe(false);
  });

  for (const code of [...NON_CONTENT, 'SomeFutureCode']) {
    it(`a FAILED event with HandlerErrorCode ${code} is no refusal of a value: nothing is re-sent`, async () => {
      const m = MEASURED[0]!;
      const error = Object.assign(failed('fargatePlatformConfiguration denied'), { ccErrorCode: code });
      const { sent, outcome } = await drive({ ...m, error });
      expect(outcome).toBe(error);
      expect(sent).toHaveLength(1);
    });
  }

  it('an InvalidRequest FAILED event is retried (the measured Batch code)', async () => {
    const m = MEASURED[0]!;
    const error = Object.assign(failed('fargatePlatformConfiguration not applicable for EC2.'), {
      ccErrorCode: 'InvalidRequest',
    });
    const { sent, outcome } = await drive({ ...m, error });
    expect(outcome).toBe('ok');
    expect(sent).toHaveLength(2);
  });

  it("the re-send's refusal carries the first refusal and the removed paths", async () => {
    const m = MEASURED[0]!;
    const second = failed('another problem');
    const sent: JsonPatchOp[][] = [];
    await expect(
      sendWithEmptyKeyRetry({
        patch: m.patch,
        desired: m.desired,
        removable: NONE,
        namedRemovable: ANY,
        retryNamedUndeclaredMembers: true,
        readLiveModel: () => Promise.resolve(structuredClone(m.live)),
        send: (ops) => {
          sent.push([...ops]);
          return Promise.reject(sent.length === 1 ? m.error : second);
        },
        onRetry: () => undefined,
      })
    ).rejects.toThrow(
      /another problem\ncdkd: this was a re-send without \/ContainerProperties\/FargatePlatformConfiguration .*first attempt was refused: .*fargatePlatformConfiguration not applicable/
    );
  });

  it('the retry is logged at WARN with each removed path, the others at debug', () => {
    const debug: string[] = [];
    const warn: string[] = [];
    const logs = retryDebugLogs('JD', (l) => debug.push(l), (l) => warn.push(l));
    logs.onNamedMemberRetry(['/ContainerProperties/FargatePlatformConfiguration']);
    logs.onRemovalRefused(['/AliasAttributes']);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain('/ContainerProperties/FargatePlatformConfiguration');
    expect(debug).toHaveLength(1);
  });

  it('a timeout or an interrupted wait is no refusal: nothing is re-sent', async () => {
    const m = MEASURED[0]!;
    const timeout = Object.assign(new Error('fargatePlatformConfiguration timed out'), {
      name: 'TimeoutError',
    });
    const { sent, outcome } = await drive({ ...m, error: timeout });
    expect(outcome).toBe(timeout);
    expect(sent).toHaveLength(1);
  });

  it('a ONE-word member counts only beside its named parent (English words are not names)', () => {
    const model = {
      Value: 'v',
      Name: 'n',
      Type: 't',
      Mode: 'm',
      Config: { Value: 'inner', Enabled: true },
    };
    for (const text of [
      'Invalid value for parameter',
      'name must be unique',
      'The type is not supported',
      'mode Value Name Type',
      'Enabled is not allowed',
    ]) {
      expect(namedMemberRetryPatch([], {}, model, text, all), text).toBeUndefined();
    }
    // Parent and member both one-word English: still not a name.
    expect(namedMemberRetryPatch([], {}, model, 'config value is out of range', all)).toBeUndefined();
    expect(
      namedMemberRetryPatch([], { Logging: {} }, { Logging: { Level: 'INFO' } }, 'Invalid logging level for this engine', all)
    ).toBeUndefined();
    // Digits are no word: `Ipv6` is one word, so never alone at the top level.
    expect(namedMemberRetryPatch([], {}, { Ipv6: true }, 'ipv6 is not supported in this subnet', all)).toBeUndefined();
    // A one-word member under a COMPOUND-named parent the text names is taken.
    expect(
      namedMemberRetryPatch([], { DnsConfig: {} }, { DnsConfig: { Value: 'v' } }, 'dnsConfig value is out of range', all)
    ).toEqual([{ op: 'remove', path: '/DnsConfig/Value' }]);
    // A compound name counts alone.
    expect(
      namedMemberRetryPatch([], {}, { PlatformVersion: 'LATEST' }, 'platformVersion bad', all)
    ).toEqual([{ op: 'remove', path: '/PlatformVersion' }]);
  });

  it('nameSpelledIn matches the schema and API spellings as whole words only', () => {
    expect(nameSpelledIn('Iops', 'The parameter iops is not')).toBe(true);
    expect(nameSpelledIn('IPAddress', 'bad ipAddress')).toBe(true);
    expect(nameSpelledIn('Iops', 'maxIops is not')).toBe(false);
    expect(nameSpelledIn('', 'anything')).toBe(false);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#8165)', () => {
  // A type with no per-type row, so only the retry can remove the member.
  const TYPE = 'AWS::Example::FilledByAws';
  const m = MEASURED[0]!;
  const SCHEMA = {
    properties: {
      Type: { type: 'string' },
      PlatformCapabilities: { type: 'array', items: { type: 'string' } },
      JobDefinitionName: { type: 'string' },
      ContainerProperties: { $ref: '#/definitions/ContainerProperties' },
    },
    definitions: {
      ContainerProperties: {
        type: 'object',
        properties: {
          Image: { type: 'string' },
          Command: { type: 'array', items: { type: 'string' } },
          ResourceRequirements: { type: 'array', items: { type: 'object' } },
          FargatePlatformConfiguration: {
            type: 'object',
            properties: { PlatformVersion: { type: 'string' } },
          },
        },
        required: ['Image'],
      },
    },
    required: ['Type'],
    createOnlyProperties: ['/properties/JobDefinitionName'],
    readOnlyProperties: [],
  };
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
    let updates = 0;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          updates++;
          return Promise.resolve({ ProgressEvent: { RequestToken: `tok${updates}` } });
        case 'GetResourceRequestStatusCommand': {
          const token = (cmd as { input: { RequestToken: string } }).input.RequestToken;
          return Promise.resolve({
            ProgressEvent:
              token === 'tok1'
                ? {
                    OperationStatus: 'FAILED',
                    ErrorCode: 'InvalidRequest',
                    StatusMessage: `Error executing request, Exception : fargatePlatformConfiguration not applicable for EC2.${BATCH_TRAILER}`,
                  }
                : { OperationStatus: 'SUCCESS', Identifier: 'jd' },
          });
        }
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'jd', Properties: JSON.stringify(m.live) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('a deploy re-sends once without the named FargatePlatformConfiguration', async () => {
    await new CloudControlProvider().update(
      'JD',
      'jd',
      TYPE,
      m.desired,
      { ...m.desired, PlatformCapabilities: ['FARGATE'] }
    );
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    // The retry removes NON-empty values: logged at WARN through the provider.
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().child('x').warn as ReturnType<typeof vi.fn>;
    expect(warn.mock.calls.some(([line]) => String(line).includes('go-to-k/cdkd#8165'))).toBe(true);
    expect(patches[1]).toContainEqual({
      op: 'remove',
      path: '/ContainerProperties/FargatePlatformConfiguration',
    });
  });

  it('a rollback replay (replayingState) re-sends too: its bag is the previous template', async () => {
    await new CloudControlProvider().update(
      'JD',
      'jd',
      TYPE,
      m.desired,
      { ...m.desired, PlatformCapabilities: ['FARGATE'] },
      { replayingState: true }
    );
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[1]).toContainEqual({
      op: 'remove',
      path: '/ContainerProperties/FargatePlatformConfiguration',
    });
  });

  it('drift --revert never removes the named member (its bag is the read-back)', async () => {
    // The first send is refused; #8708 may re-send once keeping the empty
    // members (this mock accepts it), but never the #8165 named removal.
    await new CloudControlProvider().update(
      'JD',
      'jd',
      TYPE,
      m.desired,
      { ...m.desired, PlatformCapabilities: ['FARGATE'] },
      { desiredFromAwsReadback: true }
    );
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    const removed = patches.flat().filter((op) => op.op === 'remove').map((op) => op.path);
    expect(removed).not.toContain('/ContainerProperties/FargatePlatformConfiguration');
    expect(patches[1]!.length).toBeLessThan(patches[0]!.length);
  });
});

describe('the retry alone covers every measured read-back default row (go-to-k/cdkd#8165)', () => {
  // Generated from CC_READ_BACK_DEFAULT_PATHS: each row's read-back value in
  // place, the template not declaring it, a sibling change, and a refusal
  // naming the row's member (and its parent), through the type's REAL schema
  // guard from the committed snapshots. With no row applied, the retry must
  // remove it, except where a rule says otherwise:
  // - an EMPTY value is the empty-member pass's;
  // - a ONE-word top-level name (`Iops`, `Throughput`) is never the retry's;
  // - EXCLUDED below, by name, with the reason.
  const EXCLUDED: Record<string, string> = {
    'AWS::OpenSearchService::Domain AdvancedOptions.override_main_response_version':
      'a MAP entry (AdvancedOptions is a string map): the registry schema guard refuses it, and no committed snapshot carries map shapes',
  };
  const rows = Object.entries(CC_READ_BACK_DEFAULT_PATHS).flatMap(([type, entries]) =>
    entries.map((e) => ({ type, e, key: `${type} ${e.path.join('.')}` }))
  );
  const isEmpty = (v: unknown): boolean =>
    v === '' ||
    (Array.isArray(v) && v.length === 0) ||
    (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
  const words = (n: string): number =>
    (n.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+/g) ?? []).length;
  const candidates = rows.filter(({ e, key }) => !isEmpty(e.value) && EXCLUDED[key] === undefined);

  it('walks the table, not a hand list', () => {
    expect(rows.length).toBeGreaterThanOrEqual(15);
    expect(candidates.length).toBeGreaterThanOrEqual(10);
    // Every exclusion names a row that exists.
    for (const key of Object.keys(EXCLUDED)) expect(rows.map((r) => r.key)).toContain(key);
  });

  for (const { type, e, key } of candidates) {
    const path = e.path.map((seg) => (seg === '*' ? '0' : seg));
    const named = path.filter((t) => t !== '0');
    const leaf = named[named.length - 1]!;
    const oneWordTopLevel = named.length === 1 && words(leaf) === 1;
    it(`${key}${oneWordTopLevel ? ' (one-word top-level: not the retry\'s)' : ''}`, async () => {
      const live: Bag = { Sibling: 'old' };
      let cur: Bag | unknown[] = live;
      for (let i = 0; i < path.length - 1; i++) {
        const next: Bag | unknown[] = path[i + 1] === '0' ? [] : {};
        if (Array.isArray(cur)) cur[0] = next;
        else cur[path[i]!] = next;
        cur = next;
      }
      const value = e.value ?? 'computed-by-aws';
      if (Array.isArray(cur)) cur[0] = value;
      else cur[path[path.length - 1]!] = value;
      // The template declares the ancestors (with their other members), not the row's path.
      const desired = structuredClone(live) as Bag;
      desired['Sibling'] = 'new';
      let d: Bag | unknown[] = desired;
      for (let i = 0; i < path.length - 1; i++) d = (d as Record<string, unknown>)[path[i]!] as Bag | unknown[];
      if (Array.isArray(d)) d[0] = {};
      else delete d[path[path.length - 1]!];
      const parent = named.length > 1 ? `${named[named.length - 2]} ` : '';
      const error = failed(`${parent}${leaf} is not applicable after this change`);
      const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Sibling', value: 'new' }];
      const guard = snapshotGuard(type);
      const { sent, outcome } = await drive(
        { live, desired, patch, error },
        { namedRemovable: () => Promise.resolve(guard) }
      );
      if (oneWordTopLevel) {
        expect(outcome).toBe(error);
        expect(sent).toHaveLength(1);
        return;
      }
      expect(guard(path), 'the committed snapshots guard this path').toBe(true);
      expect(outcome).toBe('ok');
      expect(sent[1]).toEqual([...patch, { op: 'remove', path: `/${path.join('/')}` }]);
    });
  }
});

describe('schemaNamedRemovableMembers keeps a known-immutable path (go-to-k/cdkd#8165)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRemovableMembersCache();
  });

  it('a user pool\'s AliasAttributes (#8145) is never removed, though the schema leaves it mutable', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {
          AliasAttributes: { type: 'array', items: { type: 'string' } },
          UserPoolTags: { type: 'object', patternProperties: { '.*': { type: 'string' } } },
          MfaConfiguration: { type: 'string' },
        },
      }),
    });
    const guard = await schemaNamedRemovableMembers('AWS::Cognito::UserPool');
    expect(guard).toBeDefined();
    expect(guard!(['AliasAttributes'])).toBe(false);
    expect(guard!(['MfaConfiguration'])).toBe(true);
    expect(guard!(['UserPoolTags', 'k'])).toBe(false);
  });
});

describe('the named retry beside the other passes (go-to-k/cdkd#8165 review)', () => {
  it('keeps the up-front #8078 empty-member removal in the re-send', async () => {
    const live = {
      Type: 'container',
      PlatformCapabilities: ['FARGATE'],
      EmptyList: [],
      ContainerProperties: { Image: IMAGE, FargatePlatformConfiguration: { PlatformVersion: 'LATEST' } },
    };
    const desired = { Type: 'container', ContainerProperties: { Image: IMAGE } };
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/PlatformCapabilities' }];
    const error = failed('fargatePlatformConfiguration not applicable for EC2.');
    const { sent, outcome } = await drive(
      { live, desired, patch, error },
      { removable: ANY }
    );
    expect(outcome).toBe('ok');
    expect(sent[0]).toEqual([...patch, { op: 'remove', path: '/EmptyList' }]);
    expect(sent[1]).toEqual([
      ...patch,
      { op: 'remove', path: '/EmptyList' },
      { op: 'remove', path: '/ContainerProperties/FargatePlatformConfiguration' },
    ]);
  });

  it('an empty-value-shaped refusal over a NON-empty member falls through to the named retry', async () => {
    // "Value '[]' at 'platformVersions'" parses as an empty-value refusal, but
    // the member holds a value, so the empty retry declines; the named one decides.
    const live = { Type: 'container', PlatformVersions: ['LATEST'] };
    const desired = { Type: 'container', Mode: 'x' };
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Mode', value: 'x' }];
    const error = failed(
      "1 validation error detected: Value '[]' at 'platformVersions' failed to satisfy constraint: Member must have length greater than or equal to 1"
    );
    const { sent, outcome } = await drive({ live, desired, patch, error });
    expect(outcome).toBe('ok');
    expect(sent[1]).toEqual([...patch, { op: 'remove', path: '/PlatformVersions' }]);
  });
});

describe('a protection flip never takes the named retry (go-to-k/cdkd#8165 review)', () => {
  const TYPE = 'AWS::Example::Protected';
  const ENTRY = { property: 'DeletionProtectionEnabled', offValue: false, onValue: true };
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {
          DeletionProtectionEnabled: { type: 'boolean' },
          PlatformVersion: { type: 'string' },
        },
      }),
    });
    let updates = 0;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          updates++;
          return Promise.resolve({ ProgressEvent: { RequestToken: `tok${updates}` } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: {
              OperationStatus: 'FAILED',
              TypeName: TYPE,
              Identifier: 'c1',
              ErrorCode: 'InvalidRequest',
              StatusMessage: 'platformVersion not applicable here.',
            },
          });
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: {
              Identifier: 'c1',
              Properties: JSON.stringify({ DeletionProtectionEnabled: true, PlatformVersion: 'LATEST' }),
            },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('a FAILED flip naming a filled member is sent once, never re-sent without it', async () => {
    await new CloudControlProvider().disableCcProtection('C', 'c1', TYPE, ENTRY);
    expect(sentPatches()).toEqual([[{ op: 'add', path: '/DeletionProtectionEnabled', value: false }]]);
  });
});
