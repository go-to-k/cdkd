import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { NodeHttpHandler } from '@smithy/node-http-handler';

import {
  awsClientDefaults,
  PROXY_ENV_VARS as PROXY_ENV_VARS_FOR_TEST,
  resetAwsClientDefaults,
} from '../../../src/utils/aws-client-defaults.ts';
import { ProxyRoutingAgent } from '../../../src/utils/proxy-routing-agent.ts';

const PROXY_VARS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;

const PLAIN = {
  requestHandler: expect.any(NodeHttpHandler),
  logger: expect.any(Object),
};

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(PROXY_VARS.map((name) => [name, process.env[name]]));
  for (const name of PROXY_VARS) delete process.env[name];
  resetAwsClientDefaults();
});

afterEach(() => {
  for (const name of PROXY_VARS) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetAwsClientDefaults();
});

/**
 * `NodeHttpHandler` creates the http agent lazily, so use `httpAgentProvider()`, not
 * `config.httpAgent`.
 */
async function agentsOf(defaults: ReturnType<typeof awsClientDefaults>): Promise<unknown[]> {
  const handler = defaults.requestHandler as unknown as {
    configProvider: Promise<{
      httpsAgent?: unknown;
      httpAgentProvider?: () => Promise<unknown>;
    }>;
  };
  const config = await handler.configProvider;
  return [await config.httpAgentProvider?.(), config.httpsAgent];
}

describe('awsClientDefaults', () => {
  describe('the unproxied path', () => {
    it('returns only a request handler, and no credentials', () => {
      expect(awsClientDefaults()).toEqual(PLAIN);
      expect(awsClientDefaults({ profile: 'dev' })).toEqual(PLAIN);
    });

    it('routes nothing through a proxy agent', async () => {
      for (const agent of await agentsOf(awsClientDefaults())) {
        expect(agent).not.toBeInstanceOf(ProxyRoutingAgent);
      }
    });

    it('is unaffected by NO_PROXY alone', () => {
      process.env['NO_PROXY'] = 'example.com';
      expect(awsClientDefaults()).toEqual(PLAIN);
    });
  });

  describe('the proxied path', () => {
    it('supplies a request handler backed by a routing agent', async () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      const defaults = awsClientDefaults();
      expect(defaults.requestHandler).toBeDefined();
      for (const agent of await agentsOf(defaults)) {
        expect(agent).toBeInstanceOf(ProxyRoutingAgent);
      }
    });

    it('uses ONE routing agent for both schemes, so the routing decision is per request', async () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      const [http, https] = await agentsOf(awsClientDefaults());
      expect(http).toBe(https);
    });

    it('injects a credential chain, which is what an SSO profile needs', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      expect(typeof awsClientDefaults({ profile: 'sso-dev' }).credentials).toBe('function');
    });

    it('is triggered by every spelling the source lists, `ALL_PROXY` included', () => {
      const spellings = PROXY_ENV_VARS_FOR_TEST;
      expect(spellings.length, 'the source list shrank — is that deliberate?').toBe(6);
      for (const name of spellings) {
        resetAwsClientDefaults();
        for (const other of PROXY_VARS) delete process.env[other];
        process.env[name] = 'http://proxy.example:8080';
        expect(awsClientDefaults().requestHandler, name).toBeDefined();
      }
    });

    it('still refuses a whitespace-only var when a VALID one precedes it', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      process.env['http_proxy'] = '   ';
      expect(() => awsClientDefaults()).toThrow(/http_proxy is set to whitespace only/);
    });

    it('refuses a whitespace-only value by NAME instead of failing later', () => {
      process.env['HTTPS_PROXY'] = '   ';
      expect(() => awsClientDefaults()).toThrow(/HTTPS_PROXY is set to whitespace only/);
    });

    it('treats an empty variable as unset', () => {
      process.env['HTTPS_PROXY'] = '';
      expect(awsClientDefaults()).toEqual(PLAIN);
    });
  });

  describe('one agent per call', () => {
    it('never hands two callers the same agent', async () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      const [firstAgent] = await agentsOf(awsClientDefaults());
      const [secondAgent] = await agentsOf(awsClientDefaults());
      expect(firstAgent).not.toBe(secondAgent);
    });

    it('never hands two callers the same credential chain', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      expect(awsClientDefaults({ profile: 'a' }).credentials).not.toBe(
        awsClientDefaults({ profile: 'b' }).credentials
      );
    });
  });

  describe('the memoized environment read', () => {
    it('is lazy — a variable set after import still takes effect', () => {
      expect(awsClientDefaults()).toEqual(PLAIN);
      resetAwsClientDefaults();
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      expect(awsClientDefaults().requestHandler).toBeDefined();
    });

    it('is memoized, and the reset seam is what clears it', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
      expect(awsClientDefaults().requestHandler).toBeDefined();
      delete process.env['HTTPS_PROXY'];
      // Still proxied: the parse result is cached until `resetAwsClientDefaults()`.
      expect(awsClientDefaults().requestHandler).toBeDefined();
      resetAwsClientDefaults();
      expect(awsClientDefaults()).toEqual(PLAIN);
    });
  });
});
