import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { NodeHttpHandler } from '@smithy/node-http-handler';

/**
 * The declared parameter keeps `mock.calls` typed; with a zero-arg `vi.fn` the assertions do not
 * compile.
 */
interface DefaultProviderInit {
  profile?: string;
  clientConfig?: Record<string, unknown>;
}

const defaultProviderSpy = vi.hoisted(() =>
  vi.fn((_init: DefaultProviderInit = {}) => async () => ({
    accessKeyId: 'AKIA',
    secretAccessKey: 'secret',
  }))
);

vi.mock('@aws-sdk/credential-provider-node', () => ({
  defaultProvider: defaultProviderSpy,
}));

const { awsClientDefaults, resetAwsClientDefaults, PROXY_ENV_VARS } =
  await import(
  '../../../src/utils/aws-client-defaults.ts'
);

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(PROXY_ENV_VARS.map((n) => [n, process.env[n]]));
  for (const n of PROXY_ENV_VARS) delete process.env[n];
  defaultProviderSpy.mockClear();
  resetAwsClientDefaults();
});

afterEach(() => {
  for (const n of PROXY_ENV_VARS) {
    const v = saved[n];
    if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
  resetAwsClientDefaults();
});

describe('the injected credential chain is built with the agreed arguments', () => {
  it('is not constructed at all on the unproxied path', () => {
    expect(awsClientDefaults({ profile: 'dev' })).toEqual({
      requestHandler: expect.any(NodeHttpHandler),
      logger: expect.any(Object),
    });
    expect(defaultProviderSpy).not.toHaveBeenCalled();
  });

  it('threads the SAME requestHandler the client gets, inside `clientConfig`', () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    const defaults = awsClientDefaults();
    expect(defaultProviderSpy).toHaveBeenCalledTimes(1);
    const init = defaultProviderSpy.mock.calls[0]![0]!;
    expect(init.clientConfig?.['requestHandler']).toBe(defaults.requestHandler);
  });

  it('puts NOTHING but requestHandler in `clientConfig`', () => {
    // A `region` in `clientConfig` would override the SSO portal's own region.
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    awsClientDefaults({ profile: 'dev' });
    const init = defaultProviderSpy.mock.calls[0]![0]!;
    expect(Object.keys(init.clientConfig ?? {})).toEqual(['requestHandler']);
  });

  it('passes `profile` ALONGSIDE clientConfig, not inside it', () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    awsClientDefaults({ profile: 'sso-dev' });
    const init = defaultProviderSpy.mock.calls[0]![0]!;
    expect(init.profile).toBe('sso-dev');
    expect(init.clientConfig).not.toHaveProperty('profile');
  });

  it('omits `profile` entirely when the caller has none', () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    awsClientDefaults();
    expect(defaultProviderSpy.mock.calls[0]![0]!).not.toHaveProperty('profile');
  });

  it('builds a NEW chain per call, because resolved credentials memoize inside it', () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    awsClientDefaults({ profile: 'a' });
    awsClientDefaults({ profile: 'b' });
    expect(defaultProviderSpy).toHaveBeenCalledTimes(2);
    const first = defaultProviderSpy.mock.calls[0]![0]!;
    const second = defaultProviderSpy.mock.calls[1]![0]!;
    expect(first.clientConfig).not.toBe(second.clientConfig);
  });
});
