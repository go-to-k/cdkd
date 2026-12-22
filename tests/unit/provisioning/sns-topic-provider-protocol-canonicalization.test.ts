import { describe, it, expect, vi } from 'vite-plus/test';

const mockSend = vi.fn();
// The logger factory builds its child logger eagerly, so `warn` must be hoisted with the vi.mock
// factory.
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
    }),
  };
});

import {
  buildDeliveryStatusAttributeMap,
  normalizeDeliveryStatusProtocol,
} from '../../../src/provisioning/providers/sns-topic-provider.js';

const ROLE_A = 'arn:aws:iam::0:role/feedback-a';
const ROLE_B = 'arn:aws:iam::0:role/feedback-b';

/**
 * AWS has no HTTPS-prefixed delivery-status attribute: `http/s`, `http` and `https` all use the
 * `HTTP` prefix.
 */
describe('normalizeDeliveryStatusProtocol (issue #1529)', () => {
  it('accepts the canonical CDK L2 / CFn spelling http/s', () => {
    expect(normalizeDeliveryStatusProtocol('http/s')).toBe('HTTP');
  });

  it('folds every HTTP-family spelling onto the single HTTP prefix', () => {
    for (const spelling of ['http/s', 'HTTP/S', 'Http/S', 'http', 'HTTP', 'https', 'HTTPS']) {
      expect(normalizeDeliveryStatusProtocol(spelling), spelling).toBe('HTTP');
    }
  });

  it('never returns an HTTPS prefix for any input (the name AWS rejects)', () => {
    const inputs = ['http/s', 'http', 'https', 'HTTPS', 'sqs', 'lambda', 'firehose', 'application'];
    for (const input of inputs) {
      expect(normalizeDeliveryStatusProtocol(input), input).not.toBe('HTTPS');
    }
  });

  it('still canonicalizes the non-HTTP protocols', () => {
    expect(normalizeDeliveryStatusProtocol('sqs')).toBe('SQS');
    expect(normalizeDeliveryStatusProtocol('Lambda')).toBe('Lambda');
    expect(normalizeDeliveryStatusProtocol('FIREHOSE')).toBe('Firehose');
    expect(normalizeDeliveryStatusProtocol('application')).toBe('Application');
  });

  it('every spelling the error message advertises actually normalizes (sync fence)', () => {
    const advertised = (() => {
      try {
        buildDeliveryStatusAttributeMap([{ Protocol: 'definitely-not-a-protocol' }], 'L', 'throw');
      } catch (e) {
        const m = /Expected one of (.+?) \(case-insensitive\)/.exec((e as Error).message);
        return m?.[1]?.split(', ') ?? [];
      }
      return [];
    })();

    expect(advertised.length).toBeGreaterThan(0);
    for (const spelling of advertised) {
      expect(normalizeDeliveryStatusProtocol(spelling), `advertised: ${spelling}`).toBeDefined();
    }
    const reachable = new Set(advertised.map((s) => normalizeDeliveryStatusProtocol(s)));
    expect([...reachable].sort()).toEqual(['Application', 'Firehose', 'HTTP', 'Lambda', 'SQS']);
  });

  it('still rejects genuinely unknown protocols and non-strings', () => {
    expect(normalizeDeliveryStatusProtocol('smtp')).toBeUndefined();
    expect(normalizeDeliveryStatusProtocol('http/')).toBeUndefined();
    expect(normalizeDeliveryStatusProtocol('')).toBeUndefined();
    expect(normalizeDeliveryStatusProtocol(42)).toBeUndefined();
    expect(normalizeDeliveryStatusProtocol(undefined)).toBeUndefined();
  });
});

describe('buildDeliveryStatusAttributeMap HTTP family (issue #1529)', () => {
  it('emits the live-verified HTTP attribute names for Protocol http/s', () => {
    const map = buildDeliveryStatusAttributeMap(
      [
        {
          Protocol: 'http/s',
          SuccessFeedbackRoleArn: ROLE_A,
          SuccessFeedbackSampleRate: 0,
          FailureFeedbackRoleArn: ROLE_B,
        },
      ],
      'L',
      'throw'
    );

    // Sample rate 0 covers the `!= null` presence gate against a truthiness check.
    expect([...map.entries()]).toEqual([
      ['HTTPSuccessFeedbackRoleArn', ROLE_A],
      ['HTTPSuccessFeedbackSampleRate', '0'],
      ['HTTPFailureFeedbackRoleArn', ROLE_B],
    ]);
  });

  it('does not throw on http/s in throw mode', () => {
    expect(() =>
      buildDeliveryStatusAttributeMap([{ Protocol: 'http/s' }], 'L', 'throw')
    ).not.toThrow();
  });

  it('names the accepted template spellings — not the attribute prefixes — when rejecting', () => {
    expect(() =>
      buildDeliveryStatusAttributeMap([{ Protocol: 'smtp' }], 'MyTopic', 'throw')
    ).toThrow(/Expected one of application, firehose, http\/s, lambda, sqs \(case-insensitive\)/);
  });

  it('warns when two entries collapse onto the same prefix, and lets the last win', () => {
    warn.mockClear();

    const map = buildDeliveryStatusAttributeMap(
      [
        { Protocol: 'http/s', SuccessFeedbackRoleArn: ROLE_A },
        { Protocol: 'https', SuccessFeedbackRoleArn: ROLE_B },
      ],
      'MyTopic',
      'throw'
    );

    expect([...map.entries()]).toEqual([['HTTPSuccessFeedbackRoleArn', ROLE_B]]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('more than one entry');
    expect(warn.mock.calls[0]?.[0]).toContain('"HTTP"');
    expect(warn.mock.calls[0]?.[0]).toContain('MyTopic');
  });

  it('merges a collision PER FIELD — an omitted sub-field keeps the earlier value', () => {
    warn.mockClear();

    const map = buildDeliveryStatusAttributeMap(
      [
        { Protocol: 'http/s', SuccessFeedbackRoleArn: ROLE_A, SuccessFeedbackSampleRate: 10 },
        { Protocol: 'https', SuccessFeedbackRoleArn: ROLE_B },
      ],
      'MyTopic',
      'throw'
    );

    expect([...map.entries()]).toEqual([
      ['HTTPSuccessFeedbackRoleArn', ROLE_B],
      ['HTTPSuccessFeedbackSampleRate', '10'],
    ]);
    expect(warn.mock.calls[0]?.[0]).toContain('merged per field');
  });

  it('does not warn on the PREVIOUS side, where the advice is unactionable', () => {
    warn.mockClear();

    const map = buildDeliveryStatusAttributeMap(
      [
        { Protocol: 'http/s', SuccessFeedbackRoleArn: ROLE_A },
        { Protocol: 'https', SuccessFeedbackRoleArn: ROLE_B },
      ],
      'MyTopic',
      'skip'
    );

    expect([...map.entries()]).toEqual([['HTTPSuccessFeedbackRoleArn', ROLE_B]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn for distinct protocols', () => {
    warn.mockClear();

    buildDeliveryStatusAttributeMap(
      [
        { Protocol: 'http/s', SuccessFeedbackRoleArn: ROLE_A },
        { Protocol: 'sqs', SuccessFeedbackRoleArn: ROLE_B },
      ],
      'MyTopic',
      'throw'
    );

    expect(warn).not.toHaveBeenCalled();
  });
});
