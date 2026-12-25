/**
 * go-to-k/cdkd#9260 / #9262: a removed member of a distribution must let go of
 * the resource it names, or that resource's own delete is refused for good;
 * and a staging distribution's policy id belongs to CloudFront.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const cfSend = vi.hoisted(() => vi.fn());
const ccSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-cloudfront', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-cloudfront')>()),
  CloudFrontClient: vi.fn(function () {
    return { send: cfSend, config: { region: () => Promise.resolve('us-east-1') } };
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFront: { send: cfSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => child };
});

import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import {
  REMOVAL_OMITTED_MEMBERS,
  REMOVAL_RESET_DEFAULTS,
  TOP_LEVEL_CFN_TO_SDK,
} from '../../../src/provisioning/providers/cloudfront-distribution/shared.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import * as handlerSettle from '../../../src/provisioning/cloud-control/handler-settle.js';

import type { UpdateContext } from '../../../src/types/resource.js';

const TYPE = 'AWS::CloudFront::Distribution';
const POLICY = 'AWS::CloudFront::ContinuousDeploymentPolicy';

/** Runs one update over `live` and answers the config sent. */
async function sentConfig(
  live: Record<string, unknown>,
  next: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: UpdateContext
): Promise<Record<string, unknown>> {
  cfSend.mockImplementation((cmd: { constructor: { name: string } }) =>
    Promise.resolve(
      cmd.constructor.name === 'GetDistributionConfigCommand'
        ? { ETag: 'e', DistributionConfig: { CallerReference: 'ref', Enabled: true, ...live } }
        : { Distribution: { Id: 'E1', DomainName: 'd1.cloudfront.net', Status: 'Deployed' } }
    )
  );
  await new CloudFrontDistributionProvider().update(
    'Dist',
    'E1',
    TYPE,
    { DistributionConfig: { Enabled: true, ...next } },
    { DistributionConfig: { Enabled: true, ...previous } },
    context
  );
  const call = cfSend.mock.calls.find((c) => c[0].constructor.name === 'UpdateDistributionCommand');
  return call![0].input.DistributionConfig as Record<string, unknown>;
}

/** Members a removal leaves at the live value, with why no reset is sent. */
const KEPT: Readonly<Record<string, string>> = {
  AnycastIpListId: 'not measured: an Anycast static IP list is a paid, approval-gated subscription',
  ConnectionMode: 'fixed at create',
  IPV6Enabled: 'names no other resource; its default differs between the API and CloudFormation',
  Staging: 'fixed at create',
  TenantConfig: 'belongs to a tenant-only distribution, whose mode is fixed at create',
  CNAMEs: 'legacy spelling the API has no member for',
  CustomOrigin: 'legacy spelling the API has no member for',
  S3Origin: 'legacy spelling the API has no member for',
  Origins: 'required by the API',
  DefaultCacheBehavior: 'required',
  Enabled: 'required',
};

describe('a removed top-level DistributionConfig member', () => {
  const members = (
    JSON.parse(
      readFileSync(
        new URL('../../fixtures/cfn-registry-closed-objects.json', import.meta.url),
        'utf8'
      )
    ) as { types?: Record<string, { DistributionConfig: string[] }> } & Record<string, unknown>
  );
  const row = (members.types ?? members)[TYPE] as { DistributionConfig: string[] };

  it('is reset, omitted, or kept for a stated reason: every member of the schema', () => {
    expect(row.DistributionConfig.length).toBeGreaterThan(20);
    const undecided = row.DistributionConfig.filter((key) => {
      const sdk = TOP_LEVEL_CFN_TO_SDK[key] ?? key;
      const answers = [
        Object.hasOwn(REMOVAL_RESET_DEFAULTS, sdk),
        REMOVAL_OMITTED_MEMBERS.has(sdk),
        Object.hasOwn(KEPT, key),
      ].filter(Boolean).length;
      return answers !== 1;
    });
    expect(undecided).toEqual([]);
  });

  it('that names a policy, function or trust store lets go of it', async () => {
    const held = {
      ContinuousDeploymentPolicyId: 'policy-1',
      ConnectionFunctionAssociation: { Id: 'cf_1' },
      ViewerMtlsConfig: { Mode: 'required', TrustStoreConfig: { TrustStoreId: 'ts_1' } },
      CacheTagConfig: { HeaderName: 'x-tags' },
    };
    const sent = await sentConfig(held, {}, held);
    expect(sent['ContinuousDeploymentPolicyId']).toBe('');
    for (const key of REMOVAL_OMITTED_MEMBERS) expect(sent).not.toHaveProperty(key);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a member set outside the template that the record never declared', async () => {
    const sent = await sentConfig(
      { ContinuousDeploymentPolicyId: 'policy-1', ViewerMtlsConfig: { Mode: 'required' } },
      { Comment: 'new' },
      { Comment: 'old' }
    );
    expect(sent['ContinuousDeploymentPolicyId']).toBe('policy-1');
    expect(sent['ViewerMtlsConfig']).toEqual({ Mode: 'required' });
  });
});

describe('a rollback of a deploy that declared a member set outside the template', () => {
  const replay = (observed: Record<string, unknown> | undefined): UpdateContext => ({
    replayingState: true,
    ...(observed && { restoredObservedProperties: { DistributionConfig: observed } }),
  });
  const ROWS: readonly [string, unknown, unknown, unknown][] = [
    ['ContinuousDeploymentPolicyId', 'policy-old', 'policy-new', ''],
    ['ConnectionFunctionAssociation', { Id: 'cf_old' }, { Id: 'cf_new' }, undefined],
    [
      'ViewerMtlsConfig',
      { Mode: 'required', TrustStoreConfig: { TrustStoreId: 'ts_old' } },
      { Mode: 'optional', TrustStoreConfig: { TrustStoreId: 'ts_new' } },
      undefined,
    ],
    ['CacheTagConfig', { HeaderName: 'x-old' }, { HeaderName: 'x-new' }, undefined],
    ['WebACLId', 'arn:aws:wafv2:us-east-1:1:global/webacl/old/1', 'arn:new', ''],
  ];

  it.each(ROWS)('puts back the recorded %s', async (key, was, sentByDeploy) => {
    const sent = await sentConfig({ [key]: sentByDeploy }, {}, { [key]: sentByDeploy }, replay({ [key]: was }));
    expect(sent[key]).toEqual(was);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(ROWS)('clears %s when nothing was recorded', async (key, _was, sentByDeploy, cleared) => {
    for (const observed of [undefined, {}]) {
      cfSend.mockClear();
      const sent = await sentConfig({ [key]: sentByDeploy }, {}, { [key]: sentByDeploy }, replay(observed));
      expect(sent[key]).toEqual(cleared);
    }
  });

  it('keeps the live value, with a warning, when the recorded one is masked', async () => {
    const live = { Mode: 'optional', TrustStoreConfig: { TrustStoreId: 'ts_new' } };
    const sent = await sentConfig(
      { ViewerMtlsConfig: live },
      {},
      { ViewerMtlsConfig: live },
      replay({ ViewerMtlsConfig: { Mode: 'required', TrustStoreConfig: { TrustStoreId: '***' } } })
    );
    expect(sent['ViewerMtlsConfig']).toEqual(live);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot restore 'ViewerMtlsConfig'"));
  });

  it.each([
    ['CacheBehaviors', [{ PathPattern: '/api/*', TargetOriginId: 'api' }], { PathPattern: '/new/*' }],
    ['OriginGroups', { Quantity: 1, Items: [{ Id: 'group' }] }, { Id: 'new' }],
  ])('does not put back %s, which can name an origin the template lacks', async (key, was, item) => {
    const live = { [key]: { Quantity: 1, Items: [item] } };
    const declared = { [key]: key === 'CacheBehaviors' ? [item] : live[key] };
    const sent = await sentConfig(live, {}, declared, replay({ [key]: was }));
    expect(sent[key]).toEqual(REMOVAL_RESET_DEFAULTS[key]);
  });

  it('a deploy ignores what was recorded', async () => {
    const sent = await sentConfig({ WebACLId: 'arn:new' }, {}, { WebACLId: 'arn:new' }, {
      restoredObservedProperties: { DistributionConfig: { WebACLId: 'arn:old' } },
    });
    expect(sent['WebACLId']).toBe('');
  });
});

describe('a staging distribution', () => {
  it.each([
    ['a removal', {}, { ContinuousDeploymentPolicyId: 'policy-1' }],
    ['a revert to the empty id recorded before the policy', { ContinuousDeploymentPolicyId: '' }, {}],
  ])('keeps the id CloudFront wrote through %s', async (_what, next, previous) => {
    const sent = await sentConfig(
      { Staging: true, ContinuousDeploymentPolicyId: 'policy-1' },
      { Staging: true, Comment: 'v2', ...next },
      { Staging: true, Comment: 'v1', ...previous }
    );
    expect(sent['ContinuousDeploymentPolicyId']).toBe('policy-1');
    expect(sent['Comment']).toBe('v2');
  });

  const compared = (config: Record<string, unknown>) =>
    new CloudFrontDistributionProvider().canonicalizeDriftProperties(TYPE, {
      DistributionConfig: config,
    });

  it.each([true, 'true'])('is compared without that id (Staging: %s)', (Staging) => {
    expect(compared({ Staging, ContinuousDeploymentPolicyId: 'policy-1', Comment: 'c' })).toEqual({
      DistributionConfig: { Staging, Comment: 'c' },
    });
  });

  it.each([false, undefined])('is not a primary, whose id stays compared (Staging: %s)', (Staging) => {
    const config = { Staging, ContinuousDeploymentPolicyId: 'policy-1' };
    expect(compared(config)).toEqual({ DistributionConfig: config });
  });
});

describe('the delete of a continuous deployment policy', () => {
  const PROPAGATING =
    'Invalid request provided: AWS::CloudFront::ContinuousDeploymentPolicy: The request failed because the recent changes made to the staging distribution are not fully deployed to the edge locations. Please try again. (Service: CloudFront, Status Code: 412, Request ID: x)';
  const ATTACHED =
    'Invalid request provided: AWS::CloudFront::ContinuousDeploymentPolicy: The specified continuous deployment policy is currently associated with a distribution. (Service: CloudFront, Status Code: 409, Request ID: x)';
  let provider: CloudControlProvider;
  let now: number;

  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    provider = new CloudControlProvider();
    vi.spyOn(provider as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockImplementation(
      (ms) => {
        now += ms;
        return Promise.resolve();
      }
    );
  });

  /** The first `refusals` deletes are refused with `message`. */
  function wire(refusals: number, message: string): void {
    let left = refusals;
    ccSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteResourceCommand')
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      if (cmd.constructor.name !== 'GetResourceRequestStatusCommand') return Promise.resolve({});
      return Promise.resolve({
        ProgressEvent:
          left-- > 0
            ? { OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage: message }
            : { OperationStatus: 'SUCCESS' },
      });
    });
  }
  const deletes = () =>
    ccSend.mock.calls.filter((c) => c[0].constructor.name === 'DeleteResourceCommand').length;
  const del = (type = POLICY) =>
    provider.delete('Cdp', 'policy-1', type, {}, { expectedRegion: 'us-east-1' });

  it('is sent again until its staging distribution has propagated', async () => {
    wire(12, PROPAGATING);
    await expect(del()).resolves.toBeUndefined();
    expect(deletes()).toBe(13);
  });

  it('reports the refusal once the wait is over', async () => {
    wire(Number.MAX_SAFE_INTEGER, PROPAGATING);
    const started = now;
    await expect(del()).rejects.toThrow(/not fully deployed to the edge locations/);
    expect(now - started).toBeGreaterThanOrEqual(15 * 60_000);
    expect(deletes()).toBeGreaterThan(10);
  });

  it('reports the refusal at once on Ctrl-C', async () => {
    vi.spyOn(handlerSettle, 'waitUnlessInterrupted').mockResolvedValue(false);
    wire(Number.MAX_SAFE_INTEGER, PROPAGATING);
    await expect(del()).rejects.toThrow(/not fully deployed/);
    expect(deletes()).toBe(1);
  });

  it.each([
    ['another refusal of the policy', ATTACHED, POLICY],
    ['the same words from another type', PROPAGATING, 'AWS::CloudFront::KeyGroup'],
  ])('is not sent again for %s', async (_what, message, type) => {
    wire(Number.MAX_SAFE_INTEGER, message);
    await expect(del(type)).rejects.toThrow();
    expect(deletes()).toBe(1);
  });
});
