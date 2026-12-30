import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8065: a handler whose cfn-response upload to cdkd's pre-signed
// ResponseURL is refused with HTTP 403 gets a cdkd-authored explanation,
// through each channel the refusal can reach cdkd by.
const mockLambdaSend = vi.fn();
const mockS3Send = vi.fn();
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: vi.fn() },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
  }),
}));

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

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import {
  RESPONSE_UPLOAD_REFUSAL_HINT,
  RESPONSE_UPLOAD_TIMEOUT_POINTER,
} from '../../../src/provisioning/providers/custom-resource/response-upload-refusal.js';

const tail = (text: string): string => Buffer.from(text).toString('base64');
const payload = (text: string): Uint8Array => new TextEncoder().encode(text);

const ENTRYPOINT_403 =
  '{"errorType":"Error","errorMessage":"Unsuccessful HTTP response: 403","trace":[]}';
const PYTHON_403_TAIL =
  'START RequestId: abc\nsend(..) failed executing request.urlopen(..): HTTP Error 403: Forbidden\nEND RequestId: abc\n';

let provider: CustomResourceProvider;

beforeEach(() => {
  provider = new CustomResourceProvider({ responseBucket: 'probe-bucket' });
  mockS3Send.mockImplementation(() =>
    Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' }))
  );
});

async function rejection(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

describe('FunctionError arm', () => {
  it('names the cause when the payload carries the 403', async () => {
    const err = await rejection(() =>
      provider.getCustomResourceResponse(
        { FunctionError: 'Unhandled', Payload: payload(ENTRYPOINT_403) },
        'key',
        'Vpc',
        'Create',
        undefined
      )
    );
    expect(err.message).toBe(
      `Lambda function error (Unhandled): ${ENTRYPOINT_403}\n${RESPONSE_UPLOAD_REFUSAL_HINT}`
    );
  });

  it('names the cause for the 400 S3 answers once the credentials expired', async () => {
    const err = await rejection(() =>
      provider.getCustomResourceResponse(
        { FunctionError: 'Unhandled', Payload: payload(ENTRYPOINT_403.replace('403', '400')) },
        'key',
        'Vpc',
        'Create',
        undefined
      )
    );
    expect(err.message).toContain(RESPONSE_UPLOAD_REFUSAL_HINT);
  });

  it('names the cause when only the log tail carries the 403', async () => {
    const err = await rejection(() =>
      provider.getCustomResourceResponse(
        {
          FunctionError: 'Unhandled',
          Payload: payload('{"errorType":"Error","errorMessage":"wrapped"}'),
          LogResult: tail(PYTHON_403_TAIL),
        },
        'key',
        'Vpc',
        'Create',
        undefined
      )
    );
    expect(err.message.endsWith(`\n${RESPONSE_UPLOAD_REFUSAL_HINT}`)).toBe(true);
  });

  it('ignores the text in a Provider framework tail, where it is logged user Data', async () => {
    const err = await rejection(() =>
      provider.getCustomResourceResponse(
        {
          FunctionError: 'Unhandled',
          Payload: payload('{"errorType":"Error","errorMessage":"user onEvent failed"}'),
          LogResult: tail(
            '2026-12-12T00:00:00.000Z\tabc\tINFO\t[provider-framework] onEvent returned: {"Data":{"Note":"Unsuccessful HTTP response: 403"}}\n'
          ),
        },
        'key',
        'Fw',
        'Create',
        undefined
      )
    );
    expect(err.message).toBe(
      'Lambda function error (Unhandled): {"errorType":"Error","errorMessage":"user onEvent failed"}'
    );
  });

  it("still names the framework's own refusal, which it throws", async () => {
    const err = await rejection(() =>
      provider.getCustomResourceResponse(
        {
          FunctionError: 'Unhandled',
          Payload: payload(ENTRYPOINT_403),
          LogResult: tail('2026-12-12T00:00:00.000Z\tabc\tINFO\t[provider-framework] submit response\n'),
        },
        'key',
        'Fw',
        'Create',
        undefined
      )
    );
    expect(err.message.endsWith(`\n${RESPONSE_UPLOAD_REFUSAL_HINT}`)).toBe(true);
  });

  it('adds nothing to an unrelated handler error', async () => {
    const err = await rejection(() =>
      provider.getCustomResourceResponse(
        {
          FunctionError: 'Unhandled',
          Payload: payload('{"errorType":"Error","errorMessage":"Unsuccessful HTTP response: 500"}'),
          LogResult: tail('START RequestId: abc\nboom\n'),
        },
        'key',
        'Vpc',
        'Create',
        undefined
      )
    );
    expect(err.message).toBe(
      'Lambda function error (Unhandled): {"errorType":"Error","errorMessage":"Unsuccessful HTTP response: 500"}'
    );
  });

  it('masks the payload but never the cdkd-authored hint', async () => {
    const err = await rejection(() =>
      provider.getCustomResourceResponse(
        { FunctionError: 'Unhandled', Payload: payload(ENTRYPOINT_403) },
        'key',
        'Vpc',
        'Create',
        (t) => t.replace('errorType', '***')
      )
    );
    expect(err.message).toContain('{"***":"Error"');
    expect(err.message.endsWith(RESPONSE_UPLOAD_REFUSAL_HINT)).toBe(true);
  });
});

describe('a handler that logged the refusal and returned', () => {
  it('polls the SYNC window with the refusal flagged, not the async hour', async () => {
    const poll = vi
      .spyOn(provider, 'pollS3Response')
      .mockResolvedValue({ Status: 'SUCCESS' } as never);
    await provider.getCustomResourceResponse(
      { Payload: payload('null'), LogResult: tail(PYTHON_403_TAIL) },
      'key',
      'Notif',
      'Create',
      undefined
    );
    expect(poll).toHaveBeenCalledWith(
      'key',
      'Notif',
      'Create',
      provider.SYNC_RESPONSE_TIMEOUT_MS,
      false,
      true,
      false,
      undefined
    );
  });

  it('keeps the async wait when the tail shows no refusal', async () => {
    const poll = vi
      .spyOn(provider, 'pollS3Response')
      .mockResolvedValue({ Status: 'SUCCESS' } as never);
    await provider.getCustomResourceResponse(
      { Payload: payload('null'), LogResult: tail('START RequestId: abc\nStatus code: 200\n') },
      'key',
      'Notif',
      'Create',
      undefined
    );
    expect(poll).toHaveBeenCalledWith(
      'key',
      'Notif',
      'Create',
      provider.asyncResponseTimeoutMs,
      true,
      false,
      false,
      undefined
    );
  });

  it('keeps the async wait for a Provider framework dispatch whose logged DATA carries the text', async () => {
    // The async dispatch logs the user's onEvent result before starting the
    // waiter; the framework's own refused upload would have THROWN instead.
    const poll = vi
      .spyOn(provider, 'pollS3Response')
      .mockResolvedValue({ Status: 'SUCCESS' } as never);
    await provider.getCustomResourceResponse(
      {
        Payload: payload('null'),
        LogResult: tail(
          '2026-12-12T00:00:00.000Z\tabc\tINFO\t[provider-framework] onEvent returned: {"Data":{"Note":"Unsuccessful HTTP response: 403"}}\n' +
            '2026-12-12T00:00:00.000Z\tabc\tINFO\t[provider-framework] starting waiter {}\n'
        ),
      },
      'key',
      'Async',
      'Create',
      undefined
    );
    expect(poll).toHaveBeenCalledWith(
      'key',
      'Async',
      'Create',
      provider.asyncResponseTimeoutMs,
      true,
      false,
      false,
      undefined
    );
  });

  it('accepts a response that did land despite a logged refusal', async () => {
    mockS3Send.mockImplementation(() =>
      Promise.resolve({
        Body: { transformToString: () => Promise.resolve('{"Status":"SUCCESS"}') },
      })
    );
    const res = await provider.getCustomResourceResponse(
      { Payload: payload('null'), LogResult: tail(PYTHON_403_TAIL) },
      'key',
      'Notif',
      'Create',
      undefined
    );
    expect(res.Status).toBe('SUCCESS');
  });
});

describe('response-wait timeout', () => {
  it('names the cause when the refusal was seen', async () => {
    const err = await rejection(() =>
      provider.pollS3Response('key', 'Notif', 'Create', 0, false, true)
    );
    expect(err.message.endsWith(`\n${RESPONSE_UPLOAD_REFUSAL_HINT}`)).toBe(true);
    expect(err.message).not.toContain(RESPONSE_UPLOAD_TIMEOUT_POINTER);
  });

  it.each([
    ['sync', false],
    ['async', true],
  ])('points at the cause as a possibility otherwise (%s)', async (_name, useBackoff) => {
    const err = await rejection(() =>
      provider.pollS3Response('key', 'Notif', 'Create', 0, useBackoff)
    );
    expect(err.message).toMatch(/^Timeout waiting for custom resource response for Notif/);
    expect(err.message.endsWith(`\n${RESPONSE_UPLOAD_TIMEOUT_POINTER}`)).toBe(true);
    expect(err.message).not.toContain(RESPONSE_UPLOAD_REFUSAL_HINT);
  });
});
