import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { ServiceCatalogClient } from '@aws-sdk/client-service-catalog';

// go-to-k/cdkd#8180, through `CloudControlProvider.update()`: a changed Tags is
// sent through Service Catalog AFTER Cloud Control's update, and a tag change
// Service Catalog refuses ("Tag updates not permitted") leaves the record at
// the previous Tags (`effectiveProperties`), never marked unsettled.

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
    __child: child,
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const T = 'AWS::ServiceCatalog::CloudFormationProvisionedProduct';
const PP = 'pp-1';
const BASE = {
  ProvisionedProductName: 'n',
  ProductId: 'prod-1',
  ProvisioningArtifactId: 'pa-1',
  ProvisioningParameters: [{ Key: 'P1', Value: 'x1' }],
};
const K1 = [{ Key: 'k1', Value: 'v1' }];
const K2 = [{ Key: 'k2', Value: 'v2' }];

let order: string[];

function serve(updateError?: Error): void {
  mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    const name = command.constructor.name;
    if (name !== 'GetResourceRequestStatusCommand') order.push(`cc:${name}`);
    switch (name) {
      case 'GetResourceCommand':
        // The measured read model: no Tags.
        return {
          ResourceDescription: {
            Properties: JSON.stringify({ ...BASE, ProvisionedProductId: PP, PathId: 'lpv-1' }),
          },
        };
      case 'UpdateResourceCommand':
        return { ProgressEvent: { RequestToken: 'upd', OperationStatus: 'IN_PROGRESS' } };
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
      default:
        return {};
    }
  });
  mockCfnSend.mockResolvedValue({
    Schema: JSON.stringify({
      primaryIdentifier: ['/properties/ProvisionedProductId'],
      createOnlyProperties: ['/properties/ProvisionedProductName'],
      writeOnlyProperties: [],
      readOnlyProperties: ['/properties/ProvisionedProductId', '/properties/RecordId'],
    }),
  });
  vi.spyOn(ServiceCatalogClient.prototype, 'send').mockImplementation(
    async (command: { constructor: { name: string }; input: unknown }) => {
      const name = command.constructor.name;
      order.push(`sc:${name}`);
      switch (name) {
        case 'DescribeProvisionedProductCommand':
          return {
            ProvisionedProductDetail: {
              Status: 'AVAILABLE',
              ProductId: 'prod-1',
              ProvisioningArtifactId: 'pa-1',
              LastSuccessfulProvisioningRecordId: 'rec-last',
            },
          };
        case 'DescribeRecordCommand':
          return { RecordDetail: { Status: 'SUCCEEDED', PathId: 'lpv-1' } };
        case 'DescribeProvisioningParametersCommand':
          return { ProvisioningArtifactParameters: [{ ParameterKey: 'P1' }] };
        case 'UpdateProvisionedProductCommand':
          if (updateError) throw updateError;
          return { RecordDetail: { RecordId: 'rec-new' } };
        default:
          return {};
      }
    }
  );
}

const provider = (): CloudControlProvider => {
  const p = new CloudControlProvider();
  (p as unknown as { INITIAL_POLL_INTERVAL_MS: number }).INITIAL_POLL_INTERVAL_MS = 1;
  return p;
};

describe('CloudControlProvider.update on a provisioned product Tags change (go-to-k/cdkd#8180)', () => {
  beforeEach(() => {
    order = [];
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    clearCreateOnlyPropertiesCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends UpdateProvisionedProduct after the Cloud Control update and records the template', async () => {
    serve();
    const result = await provider().update(
      'Pp',
      PP,
      T,
      { ...BASE, Tags: K2 },
      { ...BASE, Tags: K1 }
    );
    const cc = order.indexOf('cc:UpdateResourceCommand');
    const sc = order.indexOf('sc:UpdateProvisionedProductCommand');
    expect(cc).toBeGreaterThanOrEqual(0);
    expect(sc).toBeGreaterThan(cc);
    expect(result.effectiveProperties).toBeUndefined();
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('keeps the previous Tags in the record when Service Catalog refuses the tag change, never unsettled', async () => {
    serve(
      Object.assign(new Error('Tag updates not permitted on ProvisionedProduct pp-1'), {
        name: 'InvalidParametersException',
      })
    );
    const result = await provider().update(
      'Pp',
      PP,
      T,
      { ...BASE, Tags: K2 },
      { ...BASE, Tags: K1 }
    );
    expect(result.effectiveProperties).toEqual({ ...BASE, Tags: K1 });
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('marks only the other unapplied property unsettled when the tag change is refused too', async () => {
    serve(Object.assign(new Error('Tag updates not permitted on ProvisionedProduct pp-1')));
    const desired = { ...BASE, ProvisioningArtifactId: 'pa-2', Tags: K2 };
    const result = await provider().update('Pp', PP, T, desired, { ...BASE, Tags: K1 });
    expect(result.effectiveProperties).toEqual({ ...BASE, Tags: K1 });
    expect(result.leftUnsettled).toEqual(['ProvisioningArtifactId']);
  });

  it('a refused ADD records the provisioned product without Tags', async () => {
    serve(Object.assign(new Error('Tag updates not permitted on ProvisionedProduct pp-1')));
    const result = await provider().update('Pp', PP, T, { ...BASE, Tags: K2 }, BASE);
    expect(result.effectiveProperties?.['Tags']).toBeUndefined();
    expect(result.effectiveProperties?.['ProductId']).toBe('prod-1');
  });

  it('marks what Cloud Control applied when the tag step then fails (#9944)', async () => {
    serve(Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }));
    const marked: string[] = [];
    await expect(
      new CloudControlProvider().update(
        'PP',
        PP,
        T,
        { ...BASE, ProvisioningParameters: [{ Key: 'P1', Value: 'x2' }], Tags: K2 },
        { ...BASE, Tags: K1 },
        { markUnsettled: (key: string) => void marked.push(key) } as never
      )
    ).rejects.toThrow('Service Catalog');
    expect(marked).toContain('ProvisioningParameters');
  });

  it('makes no Service Catalog call when Tags did not change', async () => {
    serve();
    await provider().update(
      'Pp',
      PP,
      T,
      { ...BASE, Tags: K1, ProvisioningParameters: [{ Key: 'P1', Value: 'x2' }] },
      { ...BASE, Tags: K1 }
    );
    expect(order.filter((c) => c.startsWith('sc:'))).toEqual([]);
    expect(order).toContain('cc:UpdateResourceCommand');
  });
});
