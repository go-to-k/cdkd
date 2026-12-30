/**
 * go-to-k/cdkd#9794: a distribution whose template drops OriginSSLProtocols keeps the live value
 * and settles, and a re-send of an unsettled DistributionConfig resets no member only CloudFront
 * filled in. The real provider over a CloudFront that stores what it is sent, the real settle
 * check, and the real drain.
 */
import { beforeEach, describe, it, expect, vi } from 'vite-plus/test';
import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { ownWriteSentOf } from '../../../src/deployment/deploy-engine/own-write-omissions.js';
import {
  settleUnsettledPrevious,
  unsettledAfterUpdateWithItems,
} from '../../../src/deployment/unsettled-convergence.js';
import { unsettledItemsField } from '../../../src/state/unsettled-properties.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::CloudFront::Distribution';
const LAMBDA = 'arn:aws:lambda:us-east-1:123456789012:function:f:1';

let live: Bag;
let updates: Bag[];
/** Whether CloudFront takes an update, as a lagging read does not show it. */
let applies: boolean;
let warns: string[];

function newProvider(): CloudFrontDistributionProvider {
  const provider = new CloudFrontDistributionProvider();
  const send = vi.fn(async (command: { constructor: { name: string }; input: Bag }) => {
    switch (command.constructor.name) {
      case 'GetDistributionConfigCommand':
        return { ETag: 'e', DistributionConfig: structuredClone(live) };
      case 'UpdateDistributionCommand': {
        const config = structuredClone(command.input['DistributionConfig']) as Bag;
        updates.push(config);
        if (applies) live = { ...FILLED, ...config };
        return {};
      }
      case 'GetDistributionCommand':
        return { Distribution: { ARN: 'arn:aws:cloudfront::123456789012:distribution/E1', DomainName: 'd' } };
      default:
        return { Tags: { Items: [] } };
    }
  });
  const internals = provider as unknown as Record<string, unknown>;
  Object.defineProperty(internals, 'cloudFrontClient', { value: { send, config: { region: async () => 'us-east-1' } } });
  internals['logger'] = { debug: () => {}, info: () => {}, error: () => {}, warn: (m: string) => void warns.push(m) };
  internals['settleDistribution'] = async () => {};
  return provider;
}

/** What CloudFront fills in for a member it is not sent. */
const FILLED: Bag = {
  CallerReference: 'c',
  Staging: false,
  IsIPV6Enabled: true,
  HttpVersion: 'http2',
  PriceClass: 'PriceClass_All',
};

function template(origin: Bag, association: Bag = {}, extra: Bag = {}): Bag {
  return {
    DistributionConfig: {
      Enabled: false,
      Comment: 'c',
      Origins: [{ Id: 'o', DomainName: 'example.com', CustomOriginConfig: { OriginProtocolPolicy: 'https-only', ...origin } }],
      DefaultCacheBehavior: {
        TargetOriginId: 'o',
        ViewerProtocolPolicy: 'allow-all',
        CachePolicyId: 'p',
        LambdaFunctionAssociations: [{ EventType: 'viewer-request', LambdaFunctionARN: LAMBDA, ...association }],
      },
      ...extra,
    },
  };
}

const recordOf = (properties: Bag, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'E1',
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});

/** One deploy of `desired` over `record`: the re-send's previous side, the update, both checks. */
async function deploy(
  record: ResourceState,
  desired: Bag,
  reports = true
): Promise<{ record: ResourceState; result: ResourceUpdateResult }> {
  const provider = newProvider();
  const names = new Set(record.unsettledProperties ?? []);
  const items = new Map(Object.entries(record.unsettledItems ?? {}).map(([k, v]) => [k, new Set(v)]));
  const identity = {
    provider,
    logicalId: 'D',
    physicalId: 'E1',
    resourceType: TYPE,
    recordedProperties: record.properties as Bag,
    names,
    attemptedItems: items,
  };
  const previous = await settleUnsettledPrevious({
    ...identity,
    previous: record.properties as Bag,
    desired,
    observed: record.observedProperties,
  });
  const result = await provider.update('D', 'E1', TYPE, desired, previous);
  const own = ownWriteSentOf(reports ? result : { wasReplaced: false }, record);
  const { kept, heldItems } = await unsettledAfterUpdateWithItems({
    ...identity,
    desired,
    keptMembers: reports ? result.keptMembers : undefined,
  });
  const next = {
    D: recordOf(desired, {
      ...(kept.length > 0 && { unsettledProperties: kept }),
      ...unsettledItemsField(record, kept, heldItems),
    }),
  };
  const capture = new ObservedCapture({
    logger: { debug: () => {}, warn: (m: string) => void warns.push(m) },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  capture.kickOffObservedCapture(provider, 'D', 'E1', TYPE, desired, { afterOwnWrite: true }, undefined, undefined, own);
  await capture.drainObservedCaptures(next, { D: record });
  return { record: next.D, result };
}

/** A distribution as created from `properties`, with its drift baseline. */
async function created(properties: Bag): Promise<ResourceState> {
  const provider = newProvider();
  live = { ...FILLED, ...provider.convertToSdkFormat(properties['DistributionConfig'] as Bag) };
  provider.completeRequiredUpdateFields(live);
  const read = (await provider.readCurrentState('E1', 'D', TYPE)) as Bag;
  return recordOf(properties, { observedProperties: read });
}

beforeEach(() => {
  updates = [];
  warns = [];
  applies = true;
});

const V1 = template({ OriginSSLProtocols: ['TLSv1.2'] });
const V2 = template({});

describe('a value CloudFront keeps on purpose', () => {
  it('OriginSSLProtocols dropped from an origin: kept, settled, and the baseline shows it', async () => {
    const first = await created(V1);
    const { record } = await deploy(first, V2);
    expect(JSON.stringify(updates[0]!['Origins'])).toContain('"OriginSslProtocols":{"Quantity":1,"Items":["TLSv1.2"]}');
    expect(record.unsettledProperties).toBeUndefined();
    expect(record.sentUnshownKeys).toBeUndefined();
    expect(record.observedProperties).toEqual(first.observedProperties);
    expect(warns.join('\n')).toContain('keeping the live value');
    expect(warns.join('\n')).not.toContain('unsettled');
  });

  it('IncludeBody dropped from a Lambda@Edge association: kept and settled', async () => {
    const { record } = await deploy(await created(template({}, { IncludeBody: true })), V2);
    expect(JSON.stringify(updates[0])).toContain('"IncludeBody":true');
    expect(record.unsettledProperties).toBeUndefined();
  });

  it.each([false, true])('in the second of two entries, given as { Quantity, Items }: %s', async (wrapped) => {
    const list = (items: Bag[]): unknown => (wrapped ? { Quantity: items.length, Items: items } : items);
    const origin = (Id: string, more: Bag = {}): Bag => ({
      Id,
      DomainName: `${Id}.example.com`,
      CustomOriginConfig: { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.1'], ...more },
    });
    const behavior = (PathPattern: string, more: Bag = {}): Bag => ({
      PathPattern,
      TargetOriginId: 'o1',
      ViewerProtocolPolicy: 'allow-all',
      CachePolicyId: 'p',
      LambdaFunctionAssociations: list([
        { EventType: 'viewer-response', LambdaFunctionARN: LAMBDA, IncludeBody: false },
        { EventType: 'viewer-request', LambdaFunctionARN: LAMBDA, IncludeBody: false, ...more },
      ]),
    });
    const config = (second: Bag, body: Bag): Bag => ({
      DistributionConfig: {
        ...(template({})['DistributionConfig'] as Bag),
        Origins: list([origin('o1'), origin('o2', second)]),
        CacheBehaviors: list([behavior('/a'), behavior('/b', body)]),
        DefaultCacheBehavior: { TargetOriginId: 'o1', ViewerProtocolPolicy: 'allow-all', CachePolicyId: 'p' },
      },
    });
    const first = await created(config({ OriginSSLProtocols: ['TLSv1.2'] }, { IncludeBody: true }));
    const { record, result } = await deploy(first, config({ OriginSSLProtocols: undefined }, { IncludeBody: undefined }));
    const at = (name: string): (string | number)[] => (wrapped ? [name, 'Items', 1] : [name, 1]);
    expect(result.keptMembers).toEqual([
      { path: ['DistributionConfig', ...at('Origins'), 'CustomOriginConfig', 'OriginSSLProtocols'], value: ['TLSv1.2'] },
      {
        path: ['DistributionConfig', ...at('CacheBehaviors'), ...at('LambdaFunctionAssociations'), 'IncludeBody'],
        value: true,
      },
    ]);
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('a declared change CloudFront did not apply beside it stays unsettled', async () => {
    const first = await created(V1);
    applies = false;
    const { record } = await deploy(first, template({ OriginProtocolPolicy: 'http-only' }));
    expect(record.unsettledProperties).toEqual(['DistributionConfig']);
    expect(record.unsettledItems).toEqual({
      'DistributionConfig.dropped': ['/Origins/-/CustomOriginConfig/OriginSSLProtocols'],
    });
  });

  it('a later change CloudFront did not apply is unsettled, though the previous template lacks the kept value', async () => {
    const { record: kept } = await deploy(await created(V1), V2);
    applies = false;
    const { record } = await deploy(kept, template({ OriginProtocolPolicy: 'http-only' }));
    expect(record.unsettledProperties).toEqual(['DistributionConfig']);
  });

  it('a kept value CloudFront does not show as sent stays unsettled', async () => {
    const marked = { ...(await created(V2)), unsettledProperties: ['DistributionConfig'] };
    applies = false;
    const provider = newProvider();
    const { result } = await deploy(marked, V2);
    (((live['Origins'] as Bag)['Items'] as Bag[])[0]!['CustomOriginConfig'] as Bag)['OriginSslProtocols'] = {
      Quantity: 1,
      Items: ['SSLv3'],
    };
    const { kept } = await unsettledAfterUpdateWithItems({
      provider,
      logicalId: 'D',
      physicalId: 'E1',
      resourceType: TYPE,
      recordedProperties: V2,
      names: new Set(['DistributionConfig']),
      desired: V2,
      keptMembers: result.keptMembers,
    });
    expect(kept).toEqual(['DistributionConfig']);
  });
});

describe('a re-send of an unsettled DistributionConfig', () => {
  it('from a record an older cdkd left unsettled: resets nothing CloudFront filled in, and settles', async () => {
    const { record: old } = await deploy(await created(V1), V2, false);
    expect(old.unsettledProperties).toEqual(['DistributionConfig']);
    delete old.unsettledItems;
    warns = [];
    const { record } = await deploy(old, V2);
    expect(updates[1]).toMatchObject({ HttpVersion: 'http2', Staging: false, IsIPV6Enabled: true });
    expect(warns).toEqual([]);
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('a member the template dropped and CloudFront did not take away yet is still reset', async () => {
    const comment = { Comment: 'changed' };
    const first = await created(template({}, {}, { DefaultRootObject: 'index.html' }));
    applies = false;
    const { record } = await deploy(first, template({}, {}, comment));
    expect(record.unsettledItems).toEqual({ 'DistributionConfig.dropped': ['/DefaultRootObject'] });
    // The names outlive a re-send that is not applied either.
    const { record: again } = await deploy(record, template({}, {}, comment));
    expect(again.unsettledItems).toEqual(record.unsettledItems);
    applies = true;
    const { record: settled } = await deploy(again, template({}, {}, comment));
    expect(updates[2]).toMatchObject({ DefaultRootObject: '', Comment: 'changed', HttpVersion: 'http2' });
    expect(settled.unsettledProperties).toBeUndefined();
    expect(settled.unsettledItems).toBeUndefined();
  });
});
