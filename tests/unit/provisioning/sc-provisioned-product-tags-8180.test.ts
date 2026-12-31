import { describe, it, expect, vi } from 'vite-plus/test';
import {
  SC_PROVISIONED_PRODUCT_TYPE as T,
  applyProvisionedProductTags,
  canonicalTags,
  isTagUpdateRefusal,
  provisionedProductTagsToApply,
  type ProvisionedProductTagClient,
  type ProvisionedProductState,
  type RecordState,
  type ScTag,
} from '../../../src/provisioning/cloud-control/sc-provisioned-product-tags.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ServiceCatalogClient } from '@aws-sdk/client-service-catalog';
import { runUpdateSteps } from '../../../src/provisioning/cloud-control/update-steps.js';
import type { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

// go-to-k/cdkd#8180: Cloud Control's update handler for a Service Catalog
// provisioned product never sends a tag removal and keeps a refused change
// silently, so cdkd applies a changed `Tags` through `UpdateProvisionedProduct`
// after the update, as CloudFormation sends them (CloudTrail, measured
// 2026-12-12).

const PP = 'pp-abc';
const K1 = { Key: 'k1', Value: 'v1' };
const K2 = { Key: 'k2', Value: 'v2' };
const BASE = { ProvisionedProductName: 'n', ProductId: 'prod-1', ProvisioningArtifactId: 'pa-1' };

interface FakeOptions {
  states?: (ProvisionedProductState | undefined)[];
  records?: RecordState[];
  updateError?: Error;
  describeError?: Error;
  recordError?: Error;
  keys?: string[];
}

function fakeClient(options: FakeOptions = {}) {
  const calls: string[] = [];
  const updates: Parameters<ProvisionedProductTagClient['update']>[0][] = [];
  const states = [...(options.states ?? [])];
  const records = [...(options.records ?? [{ status: 'SUCCEEDED', pathId: undefined, errors: [] }])];
  let destroyed = false;
  const client: ProvisionedProductTagClient = {
    async describe(id) {
      calls.push(`describe ${id}`);
      if (options.describeError) throw options.describeError;
      if (states.length > 1) return states.shift();
      return states.length === 1
        ? states[0]
        : { status: 'AVAILABLE', productId: 'prod-live', provisioningArtifactId: 'pa-live', recordId: 'rec-last' };
    },
    async describeRecord(id) {
      calls.push(`record ${id}`);
      if (id === 'rec-last') return { status: 'SUCCEEDED', pathId: 'lpv-1', errors: [] };
      if (options.recordError) throw options.recordError;
      return records.length > 1 ? records.shift()! : records[0]!;
    },
    async parameterKeys(productId, artifactId, pathId) {
      calls.push(`params ${productId} ${artifactId} ${pathId}`);
      return options.keys ?? ['P1', 'P2'];
    },
    async update(input) {
      calls.push('update');
      updates.push(input);
      if (options.updateError) throw options.updateError;
      return 'rec-new';
    },
    destroy() {
      destroyed = true;
    },
  };
  return { client, calls, updates, destroyed: () => destroyed };
}

const log = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const provider = {
  cloudControlClient: { config: { region: async () => 'us-east-1' } },
  sleep: async () => {},
};

async function run(
  previous: Record<string, unknown>,
  desired: Record<string, unknown>,
  fake: ReturnType<typeof fakeClient>,
  extra: {
    readback?: boolean;
    type?: string;
    pause?: (ms: number, what: string) => Promise<boolean>;
  } = {}
) {
  const sink = log();
  const unapplied: string[][] = [];
  const build = vi.fn(async () => fake.client);
  let clock = 0;
  const promise = applyProvisionedProductTags(
    provider,
    {
      logicalId: 'Pp',
      physicalId: PP,
      resourceType: extra.type ?? T,
      properties: desired,
      previousProperties: previous,
      desiredFromAwsReadback: extra.readback,
      log: sink,
      reportUnapplied: (path) => unapplied.push(path),
    },
    {
      buildClient: build,
      sleep: async () => {},
      now: () => (clock += 1_000),
      ...(extra.pause !== undefined ? { pause: extra.pause } : {}),
    }
  );
  return { promise, sink, unapplied, build };
}

describe('provisionedProductTagsToApply (go-to-k/cdkd#8180)', () => {
  it('returns the declared tags on add, change and removal', () => {
    expect(provisionedProductTagsToApply(T, BASE, { ...BASE, Tags: [K1] })).toEqual([K1]);
    expect(provisionedProductTagsToApply(T, { ...BASE, Tags: [K1] }, { ...BASE, Tags: [K2] })).toEqual([K2]);
    expect(provisionedProductTagsToApply(T, { ...BASE, Tags: [K1] }, BASE)).toEqual([]);
    expect(provisionedProductTagsToApply(T, { ...BASE, Tags: [K1] }, { ...BASE, Tags: [] })).toEqual([]);
  });

  it('returns undefined when the tags did not change (order aside)', () => {
    expect(provisionedProductTagsToApply(T, { Tags: [K1, K2] }, { Tags: [K2, K1] })).toBeUndefined();
    expect(provisionedProductTagsToApply(T, {}, { Tags: [] })).toBeUndefined();
    expect(provisionedProductTagsToApply(T, { Tags: [] }, {})).toBeUndefined();
  });

  it('returns undefined for another type, a read-back desired side, or a non-tag value', () => {
    expect(provisionedProductTagsToApply('AWS::SNS::Topic', {}, { Tags: [K1] })).toBeUndefined();
    expect(
      provisionedProductTagsToApply(T, { Tags: [K1] }, {}, { desiredFromAwsReadback: true })
    ).toBeUndefined();
    expect(provisionedProductTagsToApply(T, {}, { Tags: 'x' })).toBeUndefined();
    expect(provisionedProductTagsToApply(T, {}, { Tags: [{ Key: 'k' }] })).toBeUndefined();
  });

  it('canonicalTags sorts by key and keeps only Key and Value', () => {
    expect(canonicalTags([{ ...K2, Extra: 1 }, K1])).toEqual([K1, K2]);
  });
});

describe('applyProvisionedProductTags (go-to-k/cdkd#8180)', () => {
  it('does not take an unanswered read for a product that is gone (#9884)', async () => {
    const live = { productId: 'prod-live', provisioningArtifactId: 'pa-live', recordId: 'rec-last' };
    const fake = fakeClient({
      states: [
        { ...live, status: 'UNDER_CHANGE' },
        { ...live, status: 'AVAILABLE' },
      ],
    });
    const describeOnce = fake.client.describe;
    let reads = 0;
    fake.client.describe = async (id) => {
      if (++reads === 1) {
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }
      return describeOnce(id);
    };
    await (await run({ ...BASE, Tags: [K1] }, { ...BASE, Tags: [K2] }, fake)).promise;
    expect(reads).toBe(3);
    expect(fake.updates).toHaveLength(1);
  });

  it('sends the declared tags with the live product, version, path and UsePreviousValue parameters', async () => {
    const fake = fakeClient();
    const { promise, sink, unapplied } = await run({ ...BASE, Tags: [K1] }, { ...BASE, Tags: [K2] }, fake);
    await promise;
    expect(fake.updates).toEqual([
      {
        id: PP,
        productId: 'prod-live',
        artifactId: 'pa-live',
        pathId: 'lpv-1',
        parameterKeys: ['P1', 'P2'],
        preferences: undefined,
        tags: [K2] satisfies ScTag[],
      },
    ]);
    expect(fake.calls).toEqual([
      `describe ${PP}`,
      'record rec-last',
      'params prod-live pa-live lpv-1',
      'update',
      'record rec-new',
    ]);
    expect(sink.info).toHaveBeenCalledWith(expect.stringContaining('go-to-k/cdkd#8180'));
    expect(unapplied).toEqual([]);
    expect(fake.destroyed()).toBe(true);
  });

  it('sends [] for a removal', async () => {
    const fake = fakeClient();
    const { promise } = await run({ ...BASE, Tags: [K1] }, BASE, fake);
    await promise;
    expect(fake.updates.map((u) => u.tags)).toEqual([[]]);
  });

  it('builds no client when the tags did not change, on another type, or on a read-back', async () => {
    for (const [prev, desired, extra] of [
      [{ Tags: [K1] }, { Tags: [K1], ProductId: 'p2' }, {}],
      [{}, { Tags: [K1] }, { type: 'AWS::SNS::Topic' }],
      [{ Tags: [K1] }, {}, { readback: true }],
    ] as const) {
      const fake = fakeClient();
      const { promise, build } = await run({ ...prev }, { ...desired }, fake, extra);
      await promise;
      expect(build).not.toHaveBeenCalled();
    }
  });

  it('waits for the provisioned product to settle before sending', async () => {
    const live = { productId: 'prod-live', provisioningArtifactId: 'pa-live', recordId: 'rec-last' };
    const fake = fakeClient({
      states: [
        { status: 'UNDER_CHANGE', ...live },
        { status: 'UNDER_CHANGE', ...live },
        { status: 'AVAILABLE', ...live },
      ],
    });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    await promise;
    expect(fake.calls.filter((c) => c.startsWith('describe')).length).toBe(3);
    expect(fake.calls.indexOf('update')).toBeGreaterThan(2);
  });

  it('waits for the record and fails with its errors when it fails', async () => {
    const fake = fakeClient({
      records: [
        { status: 'IN_PROGRESS', pathId: undefined, errors: [] },
        { status: 'FAILED', pathId: undefined, errors: ['StackUpdateFailed: boom'] },
      ],
    });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toMatch(/ended FAILED \(record rec-new: StackUpdateFailed: boom\)/);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(fake.destroyed()).toBe(true);
  });

  it('on "Tag updates not permitted" leaves the tags, warns with the remedy and reports Tags unapplied', async () => {
    const refusal = Object.assign(
      new Error('Tag updates not permitted on ProvisionedProduct pp-abc'),
      { name: 'InvalidParametersException' }
    );
    const fake = fakeClient({ updateError: refusal });
    const { promise, sink, unapplied } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    await promise;
    expect(unapplied).toEqual([['Tags']]);
    expect(sink.warn).toHaveBeenCalledWith(
      expect.stringMatching(/RESOURCE_UPDATE constraint with TagUpdateOnProvisionedProduct set to ALLOWED/)
    );
    expect(fake.calls).not.toContain('record rec-new');
  });

  it('fails a denied call with the IAM actions it needs, non-retryable', async () => {
    const denied = Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
    const fake = fakeClient({ updateError: denied });
    const { promise, unapplied } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toMatch(/servicecatalog:UpdateProvisionedProduct/);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(unapplied).toEqual([]);
  });

  it('leaves another AWS error to the retry classifier', async () => {
    const busy = Object.assign(new Error('in use'), { name: 'ResourceInUseException' });
    const fake = fakeClient({ updateError: busy });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toMatch(/was refused \(/);
    expect(isMarkedNonRetryable(error)).toBe(false);
  });

  it('fails when the provisioned product is gone', async () => {
    const fake = fakeClient({ states: [undefined] });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    await expect(promise).rejects.toThrow(/found the provisioned product gone/);
  });

  it('times out a record that never finishes', async () => {
    const fake = fakeClient({ records: [{ status: 'IN_PROGRESS', pathId: undefined, errors: [] }] });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    await expect(promise).rejects.toThrow(/timed out with record rec-new still IN_PROGRESS/);
  });

  it('forwards the declared StackSet ProvisioningPreferences, only the keys the API takes', async () => {
    const fake = fakeClient();
    const preferences = { StackSetAccounts: ['111111111111'], StackSetRegions: ['us-east-1'] };
    const { promise } = await run(
      { Tags: [K1], ProvisioningPreferences: preferences },
      { Tags: [K2], ProvisioningPreferences: { ...preferences, Unknown: 1 } },
      fake
    );
    await promise;
    expect(fake.updates[0]?.preferences).toEqual(preferences);
  });

  const rejection = async (promise: Promise<void>) =>
    promise.then(
      () => undefined,
      (e: unknown) => e as Error
    );

  it('an interrupt before the send fails, non-retryable, and sends nothing', async () => {
    const live = { productId: 'prod-live', provisioningArtifactId: 'pa-live', recordId: 'rec-last' };
    const fake = fakeClient({ states: [{ status: 'UNDER_CHANGE', ...live }] });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake, { pause: async () => false });
    const error = await rejection(promise);
    expect(error?.message).toMatch(/was interrupted before it was sent/);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(fake.calls).not.toContain('update');
  });

  it('an interrupt while the record runs fails, non-retryable (never counted applied)', async () => {
    const fake = fakeClient({ records: [{ status: 'IN_PROGRESS', pathId: undefined, errors: [] }] });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake, { pause: async () => false });
    const error = await rejection(promise);
    expect(error?.message).toMatch(/was interrupted while record rec-new was still IN_PROGRESS/);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('a record IN_PROGRESS_IN_ERROR fails at once', async () => {
    const fake = fakeClient({
      records: [{ status: 'IN_PROGRESS_IN_ERROR', pathId: undefined, errors: [] }],
    });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    const error = await rejection(promise);
    expect(error?.message).toMatch(/ended IN_PROGRESS_IN_ERROR \(record rec-new\)/);
    expect(fake.calls.filter((c) => c === 'record rec-new')).toHaveLength(1);
  });

  it('times out a provisioned product that never settles, sending nothing', async () => {
    const live = { productId: 'prod-live', provisioningArtifactId: 'pa-live', recordId: 'rec-last' };
    const fake = fakeClient({ states: [{ status: 'UNDER_CHANGE', ...live }] });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    await expect(promise).rejects.toThrow(/timed out waiting for it to leave status UNDER_CHANGE/);
    expect(fake.calls).not.toContain('update');
  });

  it('masks the caller identity in a failed record\'s errors', async () => {
    const fake = fakeClient({
      records: [
        {
          status: 'FAILED',
          pathId: undefined,
          errors: ['AccessDenied: User: arn:aws:sts::123456789012:assumed-role/Deployer/s is not authorized'],
        },
      ],
    });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    const error = await rejection(promise);
    expect(error?.message).toMatch(/ended FAILED/);
    expect(error?.message).not.toContain('123456789012');
  });

  it.each([
    [
      'a timeout',
      { records: [{ status: 'IN_PROGRESS', pathId: undefined, errors: [] }] },
      undefined,
    ],
    [
      'an interrupt',
      { records: [{ status: 'IN_PROGRESS', pathId: undefined, errors: [] }] },
      async () => false,
    ],
    [
      'a failed record read',
      { recordError: Object.assign(new Error('boom'), { name: 'InternalFailure' }) },
      undefined,
    ],
  ] as const)(
    'after the send, %s says the record may still apply and how to check it',
    async (_name, options, pause) => {
      const fake = fakeClient(options as FakeOptions);
      const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake, {
        ...(pause !== undefined ? { pause } : {}),
      });
      const error = await rejection(promise);
      expect(error?.message).toContain(
        'Service Catalog may still apply record rec-new after this failure: check it with aws servicecatalog describe-record --id rec-new --region us-east-1.'
      );
    }
  );

  it('a failure before the send names no pending record', async () => {
    const fake = fakeClient({ states: [undefined] });
    const { promise } = await run({ Tags: [K1] }, { Tags: [K2] }, fake);
    const error = await rejection(promise);
    expect(error?.message).not.toContain('may still apply record');
  });

  it('warns naming the tag key (never the value) and keeps the previous Tags when a tag value is not a string', async () => {
    const fake = fakeClient();
    const { promise, sink, unapplied, build } = await run(
      { Tags: [K1] },
      { Tags: [{ Key: 'cost-center', Value: 123456 }] },
      fake
    );
    await promise;
    expect(build).not.toHaveBeenCalled();
    expect(unapplied).toEqual([['Tags']]);
    const line = String(sink.warn.mock.calls[0]?.[0]);
    expect(line).toContain('the tag cost-center has no string Key and Value');
    expect(line).not.toContain('123456');
  });

  it('sends the readable desired tags when the previous record holds an unreadable one', async () => {
    const fake = fakeClient();
    const { promise } = await run({ Tags: [{ Key: 'k1', Value: 1 }] }, { Tags: [K1] }, fake);
    await promise;
    expect(fake.updates.map((u) => u.tags)).toEqual([[K1]]);
  });

  it('isTagUpdateRefusal matches only that refusal', () => {
    expect(isTagUpdateRefusal(new Error('Tag updates not permitted on ProvisionedProduct pp-1'))).toBe(true);
    expect(isTagUpdateRefusal(new Error('Access denied'))).toBe(false);
    expect(isTagUpdateRefusal(undefined)).toBe(false);
  });
});

describe('runUpdateSteps runs the tag step after the send (go-to-k/cdkd#8180)', () => {
  it('a failed send makes no Service Catalog call', async () => {
    const scSend = vi.spyOn(ServiceCatalogClient.prototype, 'send');
    const cc = {
      cloudControlClient: { config: { region: async () => 'us-east-1' } },
      sleep: async () => {},
    } as unknown as CloudControlProvider;
    const input = {
      logicalId: 'Pp',
      physicalId: PP,
      resourceType: T,
      properties: { Tags: [K2] },
      previousProperties: { Tags: [K1] },
      log: log(),
    };
    await expect(
      runUpdateSteps(cc, input, async () => {
        throw new Error('update failed');
      })
    ).rejects.toThrow('update failed');
    expect(scSend).not.toHaveBeenCalled();
    scSend.mockRestore();
  });
});
