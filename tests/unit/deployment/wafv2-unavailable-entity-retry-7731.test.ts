import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7731: a WebACL created or updated right after an IPSet /
// RegexPatternSet / RuleGroup it references is refused with
// `WAFUnavailableEntityException`; the deploy engine's retry must ride it out.
const mockSend = vi.fn();

vi.mock('@aws-sdk/client-wafv2', async () => {
  const actual = await vi.importActual('@aws-sdk/client-wafv2');
  return {
    ...actual,
    WAFV2Client: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  WAFNonexistentItemException,
  WAFUnavailableEntityException,
} from '@aws-sdk/client-wafv2';
import { WAFv2WebACLProvider } from '../../../src/provisioning/providers/wafv2-provider.js';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  isIamPropagationError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control-provider.js';

// Verbatim from CreateWebACL / UpdateWebACL, measured 2026-12-05 (us-east-1).
// The apostrophe is AWS's curly one.
const UNAVAILABLE_MESSAGE =
  'AWS WAF couldn’t retrieve the resource that you requested. Retry your request.';
// Verbatim from CreateWebACL referencing an IPSet ARN that does not exist.
const NONEXISTENT_MESSAGE =
  'AWS WAF couldn’t perform the operation because your resource doesn’t exist.';

const unavailable = (): WAFUnavailableEntityException =>
  new WAFUnavailableEntityException({
    message: UNAVAILABLE_MESSAGE,
    $metadata: { httpStatusCode: 400 },
  });
const nonexistent = (): WAFNonexistentItemException =>
  new WAFNonexistentItemException({
    message: NONEXISTENT_MESSAGE,
    $metadata: { httpStatusCode: 400 },
  });

const ARN = 'arn:aws:wafv2:us-east-1:123456789012:regional/webacl/my-acl/abc-123-def';
const IPSET_ARN = 'arn:aws:wafv2:us-east-1:123456789012:regional/ipset/my-ip/ip-1';
const PROPS = {
  Name: 'my-acl',
  Scope: 'REGIONAL',
  DefaultAction: { Allow: {} },
  VisibilityConfig: {
    CloudWatchMetricsEnabled: false,
    MetricName: 'acl',
    SampledRequestsEnabled: false,
  },
  Rules: [
    {
      Name: 'ip',
      Priority: 0,
      Action: { Block: {} },
      Statement: { IPSetReferenceStatement: { Arn: IPSET_ARN } },
      VisibilityConfig: {
        CloudWatchMetricsEnabled: false,
        MetricName: 'ip',
        SampledRequestsEnabled: false,
      },
    },
  ],
};

function commandName(call: unknown[]): string {
  return (call[0] as { constructor: { name: string } }).constructor.name;
}

describe('WAFv2 WebACL create/update retry on WAFUnavailableEntityException (#7731)', () => {
  let provider: WAFv2WebACLProvider;
  let sleeps: number[];
  const sleep = async (ms: number): Promise<void> => {
    sleeps.push(ms);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    provider = new WAFv2WebACLProvider();
    sleeps = [];
  });

  it('retries a create refused once, then returns the created web ACL', async () => {
    mockSend.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateWebACLCommand') {
        if (mockSend.mock.calls.filter((c) => commandName(c) === name).length === 1) {
          throw unavailable();
        }
        return { Summary: { ARN, Id: 'abc-123-def' } };
      }
      return {};
    });

    const result = await withRetry(
      () => provider.create('Acl', 'AWS::WAFv2::WebACL', PROPS),
      'Acl',
      { sleep }
    );

    expect(result.physicalId).toBe(ARN);
    const creates = mockSend.mock.calls.filter((c) => commandName(c) === 'CreateWebACLCommand');
    expect(creates).toHaveLength(2);
    expect(sleeps).toEqual([1_000]);
  });

  it('retries an update refused once, re-reading the lock token for the second attempt', async () => {
    let updates = 0;
    let gets = 0;
    mockSend.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'GetWebACLCommand') {
        gets++;
        return { LockToken: `lock-${gets}`, WebACL: {} };
      }
      if (name === 'UpdateWebACLCommand') {
        updates++;
        if (updates === 1) throw unavailable();
        return {};
      }
      return {};
    });

    const result = await withRetry(
      () =>
        provider.update('Acl', ARN, 'AWS::WAFv2::WebACL', PROPS, {
          ...PROPS,
          Rules: [],
        }),
      'Acl',
      { sleep }
    );

    expect(result.physicalId).toBe(ARN);
    const updateCalls = mockSend.mock.calls.filter((c) => commandName(c) === 'UpdateWebACLCommand');
    expect(updateCalls).toHaveLength(2);
    // The second UpdateWebACL carries the token read on ITS attempt, not the
    // first attempt's.
    const tokens = updateCalls.map(
      (c) => (c[0] as { input: { LockToken: string } }).input.LockToken
    );
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(sleeps).toEqual([1_000]);
  });

  it('surfaces the refusal after the bounded exponential budget (8 retries, 47 s)', async () => {
    mockSend.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateWebACLCommand') throw unavailable();
      return {};
    });

    await expect(
      withRetry(() => provider.create('Acl', 'AWS::WAFv2::WebACL', PROPS), 'Acl', { sleep })
    ).rejects.toThrow(/WAFUnavailableEntityException/);

    const creates = mockSend.mock.calls.filter((c) => commandName(c) === 'CreateWebACLCommand');
    expect(creates).toHaveLength(9);
    // The generic 1s/2s/4s/8s... schedule (47 s of sleep, slept in <=1 s
    // slices so an interrupt is seen), not the dense IAM-propagation one,
    // whose 26 retries would have sent 27 creates.
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(47_000);
  });

  it('fails a reference to an entity that does not exist on the first attempt', async () => {
    mockSend.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateWebACLCommand') throw nonexistent();
      return {};
    });

    await expect(
      withRetry(() => provider.create('Acl', 'AWS::WAFv2::WebACL', PROPS), 'Acl', { sleep })
    ).rejects.toThrow(/WAFNonexistentItemException/);

    const creates = mockSend.mock.calls.filter((c) => commandName(c) === 'CreateWebACLCommand');
    expect(creates).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
});

describe('WAFUnavailableEntityException classification (#7731)', () => {
  it('matches by exactly its own entry', () => {
    // No broader pattern already covers the sentence, so removing the entry
    // is what stops the retry.
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => UNAVAILABLE_MESSAGE.includes(p))).toEqual([
      'retrieve the resource that you requested. Retry your request',
    ]);
  });

  it('also matches a straight apostrophe spelling', () => {
    const straight = UNAVAILABLE_MESSAGE.replace('’', "'");
    expect(isRetryableTransientError(new Error(straight), straight)).toBe(true);
  });

  it('keeps it out of the dense IAM-propagation cadence', () => {
    expect(isIamPropagationError(UNAVAILABLE_MESSAGE)).toBe(false);
  });

  it('retries it as a Cloud Control handler failure carrying the same sentence', () => {
    // A WAFv2 type on the Cloud Control route (RuleGroup, WebACLAssociation,
    // or a WebACL re-created through Cloud Control) whose handler gives up and
    // relays the SDK message.
    const msg = `CREATE failed for Rg: ${UNAVAILABLE_MESSAGE} (Service: Wafv2, Status Code: 400)`;
    const error = new CloudControlOperationFailedError(
      msg,
      'AWS::WAFv2::RuleGroup',
      'Rg',
      undefined,
      'GeneralServiceException',
      'CREATE'
    );
    expect(isRetryableTransientError(error, error.message)).toBe(true);
  });

  it('does not classify a nonexistent-entity refusal as retryable', () => {
    expect(isRetryableTransientError(nonexistent(), NONEXISTENT_MESSAGE)).toBe(false);
  });
});
