import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockLambdaSend = vi.fn();
const mockSnsSend = vi.fn();
const mockS3Send = vi.fn();
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: mockSnsSend },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
  }),
}));

const warnSpy = vi.fn();
vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warnSpy(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: () => Promise.resolve('https://s3.example.com/presigned-url'),
}));

import {
  CustomResourceProvider,
  CR_DELETE_HANDLER_FAILED_SKIP_REASON,
  CR_BACKING_LAMBDA_GONE_SKIP_REASON,
} from '../../../src/provisioning/providers/custom-resource-provider.js';
import { deleteSkipReason } from '../../../src/deployment/delete-outcome.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';

const SERVICE_TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:Stack-CrHandler';

function wireHandlerResponse(response: Record<string, unknown>): void {
  mockS3Send.mockImplementation(() => Promise.resolve({}));
  mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    if (cmd.constructor.name === 'InvokeCommand') {
      return Promise.resolve({ Payload: Buffer.from(JSON.stringify(response)) });
    }
    return Promise.resolve({ Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } });
  });
}

function makeProvider(): CustomResourceProvider {
  return new CustomResourceProvider({ responseBucket: 'test-bucket' });
}

function warnings(): string {
  return warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
}

describe('CustomResourceProvider delete: a handler that answers FAILED (issue #2054)', () => {
  beforeEach(() => {
    mockLambdaSend.mockReset();
    mockSnsSend.mockReset();
    mockS3Send.mockReset();
    warnSpy.mockReset();
    resetAccountInfoCache();
    process.env['CDKD_CR_AUTHZ_MAX_RETRIES'] = '0';
  });

  afterEach(() => {
    delete process.env['CDKD_CR_AUTHZ_MAX_RETRIES'];
  });

  it('reports the row as SKIPPED, so the state record is KEPT', async () => {
    wireHandlerResponse({ Status: 'FAILED', Reason: 'the upstream API refused the teardown' });
    const provider = makeProvider();

    const result = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result).toEqual({
      outcome: 'skipped',
      reason: CR_DELETE_HANDLER_FAILED_SKIP_REASON,
      retryNeedsDependencies: true,
    });
    expect(deleteSkipReason(result)).toBe(CR_DELETE_HANDLER_FAILED_SKIP_REASON);
  });

  it('still reports DELETED when the handler answers SUCCESS', async () => {
    wireHandlerResponse({ Status: 'SUCCESS', PhysicalResourceId: 'phys-123' });
    const provider = makeProvider();

    const result = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result).toBeUndefined();
    expect(deleteSkipReason(result)).toBeUndefined();
  });

  it('is UNCONDITIONAL — an already-gone reason is skipped too, with no classifier', async () => {
    wireHandlerResponse({
      Status: 'FAILED',
      Reason: 'the resource does not exist, nothing to delete',
    });
    const provider = makeProvider();

    const result = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(deleteSkipReason(result)).toBe(CR_DELETE_HANDLER_FAILED_SKIP_REASON);
  });

  it("keeps the handler's own Reason OUT of the skip reason and ON the warning", async () => {
    wireHandlerResponse({
      Status: 'FAILED',
      Reason: 'the resource does not exist, nothing to delete',
    });
    const provider = makeProvider();

    const result = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(deleteSkipReason(result)).toBeDefined();
    expect(String(deleteSkipReason(result))).not.toContain('does not exist');
    expect(warnings()).toContain('does not exist');
    expect(warnings()).toContain('LEFT IN PLACE');
  });

  it.each([
    ['handler-FAILED', CR_DELETE_HANDLER_FAILED_SKIP_REASON],
    ['backing-Lambda-gone', CR_BACKING_LAMBDA_GONE_SKIP_REASON],
  ])(
    'keeps the %s skip reason clear of every already-deleted phrase the callers match on',
    (_label, reason) => {
      for (const phrase of [
        'does not exist',
        'was not found',
        'not found',
        'No policy found',
        'NoSuchEntity',
        'NotFoundException',
        'ResourceNotFoundException',
      ]) {
        expect(reason.toLowerCase()).not.toContain(phrase.toLowerCase());
      }
    }
  );

  it('names the remedy that exists on the DESTROY path, not the deploy-only flag', () => {
    expect(CR_DELETE_HANDLER_FAILED_SKIP_REASON).not.toContain('--allow-unaddressed');
  });

  it('does not report a skip merely because a warning was logged', async () => {
    wireHandlerResponse({ Status: 'FAILED', Reason: 'nope' });
    const provider = makeProvider();

    const result = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(warnings()).toContain('returned FAILED');
    expect(result).not.toBeUndefined();
  });

  it('a stack destroy that finds the backing Lambda gone skips and KEEPS the record (issue #2115)', async () => {
    mockS3Send.mockImplementation(() => Promise.resolve({}));
    mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetFunctionCommand') {
        return Promise.reject(
          Object.assign(new Error('Function not found'), { name: 'ResourceNotFoundException' })
        );
      }
      return Promise.resolve({});
    });
    const provider = makeProvider();

    const result = await provider.delete(
      'CrResource',
      'phys-123',
      'Custom::CrResource',
      { ServiceToken: SERVICE_TOKEN },
      { stackDestroy: true }
    );

    expect(result).toEqual({ outcome: 'skipped', reason: CR_BACKING_LAMBDA_GONE_SKIP_REASON });
    expect(deleteSkipReason(result)).toBe(CR_BACKING_LAMBDA_GONE_SKIP_REASON);

    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(
      (mockLambdaSend.mock.calls[0]![0] as { constructor: { name: string } }).constructor.name
    ).toBe('GetFunctionCommand');

    expect(warnings()).not.toContain('DROPPING');
    expect(warnings()).toContain('KEEPING the state record');
    expect(warnings()).toContain('LIVE');
    expect(warnings()).toContain('DELETE_FAILED');
    expect(warnings()).toContain("cdkd state orphan '<stack>' --stack-region '<region>'");
    expect(warnings()).toContain('drops every record the stack still has in that region');
    expect(warnings()).toContain("add '--resource CrResource' to drop only this one");
    expect(warnings()).not.toContain('ALSO reached from cdkd deploy');
  });

  it.each([
    ['no context', undefined],
    ['a deploy-engine context', { expectedRegion: 'us-east-1', deletionPolicy: 'Delete' }],
    ['stackDestroy: false', { stackDestroy: false }],
  ])(
    'outside a stack destroy (%s) the gone-Lambda pre-check keeps the LOUD warn-and-drop',
    async (_label, context) => {
      mockS3Send.mockImplementation(() => Promise.resolve({}));
      mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'GetFunctionCommand') {
          return Promise.reject(
            Object.assign(new Error('Function not found'), { name: 'ResourceNotFoundException' })
          );
        }
        return Promise.resolve({});
      });
      const provider = makeProvider();

      const result = await provider.delete(
        'CrResource',
        'phys-123',
        'Custom::CrResource',
        { ServiceToken: SERVICE_TOKEN },
        context
      );

      expect(result).toBeUndefined();
      expect(deleteSkipReason(result)).toBeUndefined();
      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(warnings()).toContain('DROPPING its state record');
      expect(warnings()).toContain('LIVE');
      expect(warnings()).toContain("update's cleanup phase");
      expect(warnings()).not.toContain('KEEPING the state record');
    }
  );

  it('names the backing-Lambda-gone reason apart from every sibling CR skip', () => {
    expect(CR_BACKING_LAMBDA_GONE_SKIP_REASON).not.toBe(CR_DELETE_HANDLER_FAILED_SKIP_REASON);
    expect(CR_BACKING_LAMBDA_GONE_SKIP_REASON).toMatch(/not invoked/);
    expect(CR_BACKING_LAMBDA_GONE_SKIP_REASON.length).toBeLessThanOrEqual(64);
  });

  it('names the retry the destroy keeps the handler for, and the single-record give-up (#8756)', async () => {
    wireHandlerResponse({ Status: 'FAILED', Reason: 'the upstream API refused the teardown' });
    const provider = makeProvider();

    await provider.delete(
      'CrResource',
      'phys-123',
      'Custom::CrResource',
      { ServiceToken: SERVICE_TOKEN },
      { stackDestroy: true }
    );

    expect(warnings()).not.toContain('a re-run can retry it');
    expect(warnings()).not.toContain('POINTER, not a retry');
    expect(warnings()).not.toContain('DROPS this record');
    expect(warnings()).toContain('This record is a retry');
    expect(warnings()).toContain("re-run the destroy you ran, which sends it to the handler again");
    expect(warnings()).toContain(
      "drop only this record with cdkd state orphan '<stack>' --stack-region '<region>' --resource CrResource"
    );
    expect(warnings()).not.toContain('drops every record the stack still has in that region');
  });

  it('leaves the create / update FAILED arms throwing, unchanged', async () => {
    wireHandlerResponse({ Status: 'FAILED', Reason: 'handler blew up' });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/handler returned FAILED/);

    await expect(
      provider.update(
        'CrResource',
        'phys-123',
        'Custom::CrResource',
        { ServiceToken: SERVICE_TOKEN },
        { ServiceToken: SERVICE_TOKEN }
      )
    ).rejects.toThrow(/handler returned FAILED/);
  });
});
