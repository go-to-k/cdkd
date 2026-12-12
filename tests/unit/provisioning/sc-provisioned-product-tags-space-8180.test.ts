import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { ServiceCatalogClient } from '@aws-sdk/client-service-catalog';
import { runUpdateSteps } from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import { SC_PROVISIONED_PRODUCT_TYPE } from '../../../src/provisioning/cloud-control/sc-provisioned-product-tags.js';
import type { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

// go-to-k/cdkd#8180, generated over the input space: every pair of tag sets
// (absent, empty, and lists over a small key/value universe, in either order)
// goes through `runUpdateSteps` with the real Service Catalog client builder
// (its `send` stubbed). Invariant, as CloudFormation's handler behaves
// (CloudTrail, measured): an UpdateProvisionedProduct is sent exactly when the
// tag SETS differ, carrying the desired set ([] for a removal), the LIVE
// product / version / path, and every parameter as UsePreviousValue; and
// never before Cloud Control's update, never on a read-back desired side.

type Tag = { Key: string; Value: string };
const UNIVERSE: Tag[] = [
  { Key: 'k1', Value: 'v1' },
  { Key: 'k1', Value: 'v2' },
  { Key: 'k2', Value: 'v2' },
  { Key: 'team', Value: '' },
];

/** Every list of distinct-key tags over UNIVERSE, plus absent; each also reversed. */
function tagSides(): (Tag[] | undefined)[] {
  const out: (Tag[] | undefined)[] = [undefined];
  for (let mask = 0; mask < 1 << UNIVERSE.length; mask++) {
    const pick = UNIVERSE.filter((_, i) => mask & (1 << i));
    if (new Set(pick.map((t) => t.Key)).size !== pick.length) continue;
    out.push(pick);
    if (pick.length > 1) out.push([...pick].reverse());
  }
  return out;
}

const setOf = (tags: Tag[] | undefined): string =>
  JSON.stringify(
    [...(tags ?? [])].sort((a, b) => (a.Key < b.Key ? -1 : 1)).map((t) => [t.Key, t.Value])
  );

let order: string[];
let sent: Record<string, unknown>[];

function stubServiceCatalog(): void {
  vi.spyOn(ServiceCatalogClient.prototype, 'send').mockImplementation(
    async (command: { constructor: { name: string }; input: unknown }) => {
      const name = command.constructor.name;
      order.push(`sc:${name}`);
      switch (name) {
        case 'DescribeProvisionedProductCommand':
          return {
            ProvisionedProductDetail: {
              Status: 'AVAILABLE',
              ProductId: 'prod-live',
              ProvisioningArtifactId: 'pa-live',
              LastSuccessfulProvisioningRecordId: 'rec-last',
            },
          };
        case 'DescribeRecordCommand':
          return { RecordDetail: { Status: 'SUCCEEDED', PathId: 'lpv-live' } };
        case 'DescribeProvisioningParametersCommand':
          return {
            ProvisioningArtifactParameters: [{ ParameterKey: 'P1' }, { ParameterKey: 'P2' }],
          };
        case 'UpdateProvisionedProductCommand':
          sent.push(command.input as Record<string, unknown>);
          return { RecordDetail: { RecordId: 'rec-new' } };
        default:
          throw new Error(`unexpected ${name}`);
      }
    }
  );
}

const provider = {
  cloudControlClient: { config: { region: async () => 'us-east-1' } },
  sleep: async () => {},
} as unknown as CloudControlProvider;

const log = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const bag = (tags: Tag[] | undefined): Record<string, unknown> => ({
  ProvisionedProductName: 'n',
  ProductName: 'declared-product',
  ProvisioningArtifactName: 'v1',
  ProvisioningParameters: [{ Key: 'P1', Value: 'x1' }],
  ProvisioningPreferences: { StackSetRegions: ['us-east-1'] },
  ...(tags === undefined ? {} : { Tags: tags }),
});

describe('SC provisioned product Tags over the input space (go-to-k/cdkd#8180)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends UpdateProvisionedProduct exactly when the tag sets differ, with the desired set', async () => {
    const sides = tagSides();
    let changed = 0;
    let unchanged = 0;
    for (const previous of sides) {
      for (const desired of sides) {
        order = [];
        sent = [];
        stubServiceCatalog();
        await runUpdateSteps(
          provider,
          {
            logicalId: 'Pp',
            physicalId: 'pp-1',
            resourceType: SC_PROVISIONED_PRODUCT_TYPE,
            properties: bag(desired),
            previousProperties: bag(previous),
            log: log(),
          },
          async () => {
            order.push('cc:update');
            return undefined;
          }
        );
        vi.restoreAllMocks();
        const label = `${JSON.stringify(previous)} -> ${JSON.stringify(desired)}`;
        if (setOf(previous) === setOf(desired)) {
          unchanged++;
          expect(order, label).toEqual(['cc:update']);
          continue;
        }
        changed++;
        expect(order[0], label).toBe('cc:update');
        expect(sent, label).toHaveLength(1);
        const input = sent[0]!;
        expect(setOf(input['Tags'] as Tag[]), label).toBe(setOf(desired));
        expect(input, label).toMatchObject({
          ProvisionedProductId: 'pp-1',
          ProductId: 'prod-live',
          ProvisioningArtifactId: 'pa-live',
          PathId: 'lpv-live',
          ProvisioningParameters: [
            { Key: 'P1', UsePreviousValue: true },
            { Key: 'P2', UsePreviousValue: true },
          ],
          // The declared StackSet preferences, so Service Catalog's default
          // (every account and region of the constraint) never applies.
          ProvisioningPreferences: { StackSetRegions: ['us-east-1'] },
        });
        // Nothing but the tags may change: no declared name, no new value.
        expect(Object.keys(input).sort(), label).toEqual(
          [
            'PathId',
            'ProductId',
            'ProvisionedProductId',
            'ProvisioningArtifactId',
            'ProvisioningParameters',
            'ProvisioningPreferences',
            'Tags',
          ].sort()
        );
      }
    }
    // Floors: the space reaches both arms many times (a literal, not read from the generator).
    expect(changed).toBeGreaterThanOrEqual(300);
    expect(unchanged).toBeGreaterThanOrEqual(20);
  });

  it('takes the launch path from LastRecordId when no provisioning record succeeded', async () => {
    order = [];
    sent = [];
    stubServiceCatalog();
    const spy = ServiceCatalogClient.prototype.send as unknown as ReturnType<typeof vi.fn>;
    const base = spy.getMockImplementation() as (command: unknown) => Promise<unknown>;
    spy.mockImplementation(async (command: { constructor: { name: string }; input: unknown }) => {
      const name = command.constructor.name;
      if (name === 'DescribeProvisionedProductCommand') {
        order.push(`sc:${name}`);
        return {
          ProvisionedProductDetail: {
            Status: 'AVAILABLE',
            ProductId: 'prod-live',
            ProvisioningArtifactId: 'pa-live',
            LastRecordId: 'rec-only-last',
          },
        };
      }
      if (name === 'DescribeRecordCommand') {
        order.push(`sc:${name} ${(command.input as { Id: string }).Id}`);
        const id = (command.input as { Id: string }).Id;
        return {
          RecordDetail: {
            Status: 'SUCCEEDED',
            PathId: id === 'rec-only-last' ? 'lpv-from-last' : 'lpv-other',
          },
        };
      }
      return base(command);
    });
    await runUpdateSteps(
      provider,
      {
        logicalId: 'Pp',
        physicalId: 'pp-1',
        resourceType: SC_PROVISIONED_PRODUCT_TYPE,
        properties: bag(UNIVERSE.slice(2, 3)),
        previousProperties: bag(UNIVERSE.slice(0, 1)),
        log: log(),
      },
      async () => undefined
    );
    vi.restoreAllMocks();
    expect(order).toContain('sc:DescribeRecordCommand rec-only-last');
    expect(sent[0]?.['PathId']).toBe('lpv-from-last');
  });

  it('a read-back desired side (drift --revert) never calls Service Catalog', async () => {
    for (const previous of tagSides()) {
      order = [];
      stubServiceCatalog();
      await runUpdateSteps(
        provider,
        {
          logicalId: 'Pp',
          physicalId: 'pp-1',
          resourceType: SC_PROVISIONED_PRODUCT_TYPE,
          properties: bag(undefined),
          previousProperties: bag(previous),
          desiredFromAwsReadback: true,
          log: log(),
        },
        async () => undefined
      );
      vi.restoreAllMocks();
      expect(order).toEqual([]);
    }
  });
});
