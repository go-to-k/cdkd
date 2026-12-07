/**
 * go-to-k/cdkd#7823: a URL that carries its secret (an Amplify webhook's
 * `?id=…&token=…`, an EventBridge event source's webhook URL the spec says to
 * treat as a credential) is masked like any other credential attribute: in a
 * `--verbose` `Resolved Fn::GetAtt` line, in `cdkd state` / `cdkd diff`
 * output, and in `cdkd orphan --force`'s recorded-value reuse. An ordinary URL
 * (an SQS `QueueUrl`) stays visible. Resolution itself is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  credentialAttributeLeavesOfState,
  withSecretPhysicalIdsMaskedInState,
} from '../../../src/provisioning/secret-physical-id.js';
import { unsplicableCachedAttribute } from '../../../src/analyzer/orphan-rewriter/recorded-attributes.js';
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

const AMPLIFY_URL =
  'https://webhooks.amplify.us-east-1.amazonaws.com/prod/webhooks?id=wh-7823&token=amplifyTok7823&operation=startbuild';
const EVENTS_URL = 'https://evsrc-7823.webhooks.events.us-east-1.on.aws/ingest/eventsTok7823';
const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/visible-queue-7823';

/** Each credential URL row, with the attributes a record holds it under. */
const CASES = [
  {
    logicalId: 'AmplifyHook',
    type: 'AWS::Amplify::Webhook',
    attribute: 'WebhookUrl',
    secret: AMPLIFY_URL,
    attributes: { WebhookUrl: AMPLIFY_URL, WebhookId: 'wh-7823' },
  },
  {
    logicalId: 'EventSource',
    type: 'AWS::EventsV2::EventSource',
    attribute: 'Details.WebhookDetails.WebhookUrl',
    secret: EVENTS_URL,
    attributes: {
      Details: { WebhookDetails: { WebhookUrl: EVENTS_URL, SecretArn: 'arn:visible-7823' } },
    },
  },
  {
    logicalId: 'PipelineHook',
    type: 'AWS::CodePipeline::Webhook',
    attribute: 'Url',
    secret: 'https://us-east-1.webhooks.aws/trigger?t=pipelineTok7823&v=1',
    attributes: { Url: 'https://us-east-1.webhooks.aws/trigger?t=pipelineTok7823&v=1' },
  },
  {
    logicalId: 'Builder',
    type: 'AWS::AppStream::ImageBuilder',
    attribute: 'StreamingUrl',
    secret: 'https://appstream2.us-east-1.aws.amazon.com/authenticate?parameters=streamTok7823',
    attributes: {
      StreamingUrl: 'https://appstream2.us-east-1.aws.amazon.com/authenticate?parameters=streamTok7823',
    },
  },
  {
    logicalId: 'Attachment',
    type: 'AWS::SMSVOICE::RegistrationAttachment',
    attribute: 'UploadedAttachmentUrl',
    secret: 'https://bucket.s3.amazonaws.com/doc.pdf?X-Amz-Signature=attachTok7823',
    attributes: {
      UploadedAttachmentUrl: 'https://bucket.s3.amazonaws.com/doc.pdf?X-Amz-Signature=attachTok7823',
    },
  },
] as const;

function record(type: string, attributes: Record<string, unknown>): ResourceState {
  return { physicalId: `pid-${type.length}`, resourceType: type, properties: {}, attributes } as
    unknown as ResourceState;
}

describe('secret-bearing URL attributes (go-to-k/cdkd#7823)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(CASES)(
    'a --verbose Fn::GetAtt line redacts $type $attribute',
    async ({ logicalId, type, attribute, secret, attributes }) => {
      const context: ResolverContext = {
        template: {
          Resources: { [logicalId]: { Type: type }, Queue: { Type: 'AWS::SQS::Queue' } },
        } as unknown as CloudFormationTemplate,
        resources: {
          [logicalId]: record(type, attributes),
          Queue: record('AWS::SQS::Queue', { QueueUrl: QUEUE_URL }),
        },
        parameters: {},
      };
      const resolver = new IntrinsicFunctionResolver();
      expect(await resolver.resolve({ 'Fn::GetAtt': [logicalId, attribute] }, context)).toBe(secret);
      expect(await resolver.resolve({ 'Fn::GetAtt': ['Queue', 'QueueUrl'] }, context)).toBe(
        QUEUE_URL
      );
      const logs = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logs).not.toContain(secret);
      expect(logs).toContain(`${logicalId}.${attribute} resolved to <redacted>`);
      expect(logs).toContain(QUEUE_URL);
    }
  );

  it('cdkd state / diff mask every credential URL and keep the ordinary URL', () => {
    const state = {
      resources: {
        ...Object.fromEntries(CASES.map((c) => [c.logicalId, record(c.type, c.attributes)])),
        Queue: record('AWS::SQS::Queue', { QueueUrl: QUEUE_URL }),
      },
    };
    // The leaves `cdkd diff` registers as log-only values (diff-recursive/printing.ts).
    expect(new Set(credentialAttributeLeavesOfState(state))).toEqual(
      new Set(CASES.map((c) => c.secret))
    );
    // What `cdkd state show` / `state resources` print.
    const shown = JSON.stringify(withSecretPhysicalIdsMaskedInState(state));
    for (const c of CASES) expect(shown).not.toContain(c.secret);
    expect(shown).toContain(QUEUE_URL);
    expect(shown).toContain('wh-7823');
    expect(shown).toContain('arn:visible-7823');
  });

  it.each(CASES)(
    'cdkd orphan --force does not splice a cached $type $attribute',
    ({ type, attribute, secret }) => {
      expect(unsplicableCachedAttribute(type, attribute, secret)).toBe('a secret-valued attribute');
    }
  );

  it('cdkd orphan --force still splices an ordinary cached URL', () => {
    expect(unsplicableCachedAttribute('AWS::SQS::Queue', 'QueueUrl', QUEUE_URL)).toBeUndefined();
  });
});
