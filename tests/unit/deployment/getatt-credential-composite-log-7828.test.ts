/**
 * go-to-k/cdkd#7828: a credential `Fn::GetAtt` value (the generated table's
 * AppSync `ApiKey`, an EventBridge webhook URL) was masked only on its own
 * `Resolved Fn::GetAtt` line. An `Fn::Sub` / `Fn::Join` embedding it masks
 * only the pass bag's needles, so `deploy --verbose` printed the composite in
 * plain text. The read now records each credential leaf as a LOG-ONLY needle
 * of the bag `recordSecretNamedRead` writes; the resolved value, and what the
 * bag's map would persist, are unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { logOnlyValuesOf } from '../../../src/deployment/secret-redaction/log-only.js';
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

const WEBHOOK = 'https://evsrc-7828.webhooks.events.us-east-1.on.aws/ingest/eventsTok7828';
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:hook-7828';
const SOURCE_ARN = 'arn:aws:events:us-east-1:123456789012:event-source/visible-7828';
const API_KEY = 'da2-credential7828abcdefghijkl';
const KEY_ID = 'da2-keyid7828constructed';
const CLIENT_SECRET = 'client-secret-value-7828-abcdef';

type Bag = Map<string, string>;

function context(extra: Partial<ResolverContext> = {}): ResolverContext {
  return {
    template: {
      Resources: {
        Src: { Type: 'AWS::EventsV2::EventSource' },
        Key: { Type: 'AWS::AppSync::ApiKey' },
      },
    } as unknown as CloudFormationTemplate,
    resources: {
      Src: {
        physicalId: 'evsrc-7828',
        resourceType: 'AWS::EventsV2::EventSource',
        properties: {},
        attributes: {
          Arn: SOURCE_ARN,
          Details: { WebhookDetails: { WebhookUrl: WEBHOOK, SecretArn: SECRET_ARN } },
        },
      } as unknown as ResourceState,
      Key: {
        physicalId: `apiid7828|${KEY_ID}`,
        resourceType: 'AWS::AppSync::ApiKey',
        properties: {},
        attributes: { ApiKey: API_KEY },
      } as unknown as ResourceState,
      Cr: {
        physicalId: 'cr-7828',
        resourceType: 'Custom::Provider7828',
        properties: {},
        attributes: { Config: { ClientSecret: CLIENT_SECRET, Region: 'us-east-1' } },
      } as unknown as ResourceState,
    },
    parameters: {},
    recordedSecretValues: new Map(),
    // A deploy context always carries the callback; no resource here is named
    // from a secret, so only the credential recording can mask anything.
    secretNameNeedles: () => undefined,
    ...extra,
  };
}

function resolvedLines(): string[] {
  return debugSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Resolved'));
}

describe('credential Fn::GetAtt embedded in Fn::Sub / Fn::Join (go-to-k/cdkd#7828)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('masks a webhook URL an Fn::Sub embeds (nested-attributes route)', async () => {
    const ctx = context();
    const value = await new IntrinsicFunctionResolver().resolve(
      { 'Fn::Sub': 'https://proxy.example.com/${Src.Details.WebhookDetails.WebhookUrl}' },
      ctx
    );
    expect(value).toBe(`https://proxy.example.com/${WEBHOOK}`);
    const lines = resolvedLines();
    const sub = lines.find((l) => l.startsWith('Resolved Fn::Sub:'));
    expect(sub).toBe('Resolved Fn::Sub: https://proxy.example.com/***');
    expect(lines.join('\n')).not.toContain('eventsTok7828');
    // LOG-ONLY: nothing the save rewrites with.
    expect((ctx.recordedSecretValues as Bag).size).toBe(0);
  });

  it('masks an AppSync ApiKey an Fn::Join embeds (flat-attributes route)', async () => {
    const ctx = context();
    const value = await new IntrinsicFunctionResolver().resolve(
      { 'Fn::Join': ['', ['prefix-', { 'Fn::GetAtt': ['Key', 'ApiKey'] }]] },
      ctx
    );
    expect(value).toBe(`prefix-${API_KEY}`);
    const lines = resolvedLines();
    expect(lines.find((l) => l.startsWith('Resolved Fn::Join:'))).toBe('Resolved Fn::Join: prefix-***');
    expect(lines.join('\n')).not.toContain(API_KEY);
    expect((ctx.recordedSecretValues as Bag).size).toBe(0);
  });

  it('masks a credential the resolver CONSTRUCTS from the physical id', async () => {
    const ctx = context();
    const value = await new IntrinsicFunctionResolver().resolve(
      { 'Fn::Join': ['', ['id-', { 'Fn::GetAtt': ['Key', 'ApiKeyId'] }]] },
      ctx
    );
    expect(value).toBe(`id-${KEY_ID}`);
    const lines = resolvedLines();
    expect(lines.find((l) => l.startsWith('Resolved Fn::Join:'))).toBe('Resolved Fn::Join: id-***');
    expect(lines.join('\n')).not.toContain(KEY_ID);
  });

  it('keeps a non-credential attribute and a credential sibling visible', async () => {
    const ctx = context();
    const resolver = new IntrinsicFunctionResolver();
    await resolver.resolve({ 'Fn::Sub': 'src-${Src.Arn}' }, ctx);
    // The whole container: its webhook URL is the credential, its SecretArn not.
    await resolver.resolve({ 'Fn::GetAtt': ['Src', 'Details'] }, ctx);
    await resolver.resolve(
      {
        'Fn::Join': ['', ['ref-', { 'Fn::GetAtt': ['Src', 'Details.WebhookDetails.SecretArn'] }]],
      },
      ctx
    );
    const lines = resolvedLines();
    expect(lines.find((l) => l.startsWith('Resolved Fn::Sub:'))).toBe(
      `Resolved Fn::Sub: src-${SOURCE_ARN}`
    );
    expect(lines.find((l) => l.startsWith('Resolved Fn::Join:'))).toBe(
      `Resolved Fn::Join: ref-${SECRET_ARN}`
    );
    expect([...(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag) ?? [])]).toEqual([WEBHOOK]);
  });

  it('records nothing for a non-credential read', async () => {
    const ctx = context();
    await new IntrinsicFunctionResolver().resolve({ 'Fn::Sub': 'src-${Src.Arn}' }, ctx);
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
  });

  it('records a name-judged member of a container the name rule does not name', async () => {
    const ctx = context();
    expect(await new IntrinsicFunctionResolver().resolve({ 'Fn::GetAtt': ['Cr', 'Config'] }, ctx)).toEqual({
      ClientSecret: CLIENT_SECRET,
      Region: 'us-east-1',
    });
    expect([...(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag) ?? [])]).toEqual([
      CLIENT_SECRET,
    ]);
  });

  it('records into the print-only bag when the context has one, never the deciding bag', async () => {
    const printing: Bag = new Map();
    const ctx = context({ printingSecrets: printing });
    await new IntrinsicFunctionResolver().resolve({ 'Fn::GetAtt': ['Key', 'ApiKey'] }, ctx);
    expect([...(logOnlyValuesOf.get(printing) ?? [])]).toEqual([API_KEY]);
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
  });

  it('records nothing on a context without the secretNameNeedles callback', async () => {
    const { secretNameNeedles: _omit, ...ctx } = context();
    await new IntrinsicFunctionResolver().resolve({ 'Fn::GetAtt': ['Key', 'ApiKey'] }, ctx);
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
  });
});
