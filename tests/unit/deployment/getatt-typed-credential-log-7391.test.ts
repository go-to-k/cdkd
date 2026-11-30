/**
 * go-to-k/cdkd#7391: a `--verbose` `Resolved Fn::GetAtt` line redacts an
 * attribute the generated credential table names, not only one whose NAME
 * reads like a secret: an IVS stream key's `Value`, an ingest
 * configuration's `StreamKey`. Resolution itself is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: debugSpy, info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const STREAM_KEY = 'sk_us-east-1_typedCredential0001';
const INGEST_KEY = 'skSKtypedIngest0001';

function record(resourceType: string, attributes: Record<string, unknown>): ResourceState {
  return {
    physicalId: `arn:aws:ivs:us-east-1:123456789012:x/${resourceType.length}`,
    resourceType,
    properties: {},
    attributes,
  } as unknown as ResourceState;
}

describe('typed credential attributes in resolver log lines (go-to-k/cdkd#7391)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('redacts a table-named credential and keeps an ordinary attribute visible', async () => {
    const template = {
      Resources: {
        Key: { Type: 'AWS::IVS::StreamKey' },
        Ingest: { Type: 'AWS::IVS::IngestConfiguration' },
      },
    } as unknown as CloudFormationTemplate;
    const context: ResolverContext = {
      template,
      resources: {
        Key: record('AWS::IVS::StreamKey', { Value: STREAM_KEY, Arn: 'arn-visible-0001' }),
        Ingest: record('AWS::IVS::IngestConfiguration', {
          StreamKey: INGEST_KEY,
          State: 'ACTIVE',
        }),
      },
      parameters: {},
    };
    const resolver = new IntrinsicFunctionResolver();

    expect(await resolver.resolve({ 'Fn::GetAtt': ['Key', 'Value'] }, context)).toBe(STREAM_KEY);
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Ingest', 'StreamKey'] }, context)).toBe(
      INGEST_KEY
    );
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Key', 'Arn'] }, context)).toBe(
      'arn-visible-0001'
    );

    const logs = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logs).not.toContain(STREAM_KEY);
    expect(logs).not.toContain(INGEST_KEY);
    expect(logs).toMatch(/Key\.Value resolved to <redacted>/);
    expect(logs).toMatch(/Ingest\.StreamKey resolved to <redacted>/);
    expect(logs).toContain('arn-visible-0001');
  });
});
