import { IAMClient } from '@aws-sdk/client-iam';
import { KinesisClient } from '@aws-sdk/client-kinesis';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  awsClientDefaults,
  PROXY_ENV_VARS,
  resetAwsClientDefaults,
  SDK_CONNECTION_TIMEOUT_MS,
  setAssumedRoleCredentials,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.ts';

/**
 * go-to-k/cdkd#8597: the SDK sets no connection timeout, so a black-holed TCP
 * connect waited ~127 s for the OS before the SDK could retry. Every client
 * built through `awsClientDefaults` must carry a bounded connect, on EVERY arm
 * the helper returns, and the SDK must actually build its handler with it.
 */

const ROLE = { accessKeyId: 'ASIAROLE', secretAccessKey: 's', sessionToken: 't' };

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(PROXY_ENV_VARS.map((name) => [name, process.env[name]]));
  for (const name of PROXY_ENV_VARS) delete process.env[name];
  resetAwsClientDefaults();
});

afterEach(() => {
  for (const name of PROXY_ENV_VARS) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  setAwsEndpointOverrideSource(undefined);
  resetAwsClientDefaults();
});

/** The connect timeout a handler instance resolves to. */
async function connectionTimeoutOf(handler: unknown): Promise<unknown> {
  const withProvider = handler as { configProvider?: Promise<{ connectionTimeout?: unknown }> };
  if (withProvider.configProvider !== undefined) {
    return (await withProvider.configProvider).connectionTimeout;
  }
  return (handler as { connectionTimeout?: unknown } | undefined)?.connectionTimeout;
}

describe('every awsClientDefaults arm bounds the TCP connect', () => {
  const arms: Array<[string, () => void]> = [
    ['plain (no proxy, no role)', () => {}],
    ['plain, role assumed', () => setAssumedRoleCredentials(ROLE)],
    ['plain, opted out of a published role', () => setAssumedRoleCredentials(ROLE)],
    ['proxied', () => (process.env['HTTPS_PROXY'] = 'http://proxy.example:8080')],
    [
      'proxied, role assumed',
      () => {
        process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
        setAssumedRoleCredentials(ROLE);
      },
    ],
    [
      'endpoint override',
      () => setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' })),
    ],
  ];

  for (const [name, arrange] of arms) {
    it(name, async () => {
      arrange();
      const defaults = awsClientDefaults({ ignoreAssumedRole: name.includes('opted out') });
      expect(await connectionTimeoutOf(defaults.requestHandler)).toBe(SDK_CONNECTION_TIMEOUT_MS);
    });
  }

  it('bounds it to a value well under the ~127 s OS connect timeout', () => {
    expect(SDK_CONNECTION_TIMEOUT_MS).toBeGreaterThan(0);
    expect(SDK_CONNECTION_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });

  it('hands each call its own handler on the plain path', () => {
    expect(awsClientDefaults().requestHandler).not.toBe(awsClientDefaults().requestHandler);
  });

  it('puts no socket cap on the plain path, so a pool wait never spends the bound', async () => {
    // smithy starts the connect timer when the request is issued, so a request
    // queued behind the SDK's default 50 sockets would time out waiting.
    const handler = awsClientDefaults().requestHandler as unknown as {
      configProvider: Promise<{
        httpsAgent: { maxSockets: number };
        httpAgentProvider: () => Promise<{ maxSockets: number }>;
      }>;
    };
    const config = await handler.configProvider;
    expect(config.httpsAgent.maxSockets).toBe(Infinity);
    expect((await config.httpAgentProvider()).maxSockets).toBe(Infinity);
  });
});

describe('a real SDK client builds its handler with the bound', () => {
  it('plain path: the client keeps the injected handler', async () => {
    const client = new IAMClient({ ...awsClientDefaults(), region: 'us-east-1' });
    try {
      expect(await connectionTimeoutOf(client.config.requestHandler)).toBe(
        SDK_CONNECTION_TIMEOUT_MS
      );
    } finally {
      client.destroy();
    }
  });

  it('an HTTP/2-default client (Kinesis) gets the bounded HTTP/1.1 handler', async () => {
    // Handed OPTIONS, Kinesis builds a `NodeHttp2Handler`, which ignores
    // `connectionTimeout`; the instance is what bounds it.
    const client = new KinesisClient({ ...awsClientDefaults(), region: 'us-east-1' });
    try {
      expect(client.config.requestHandler).toBeInstanceOf(NodeHttpHandler);
      expect(await connectionTimeoutOf(client.config.requestHandler)).toBe(
        SDK_CONNECTION_TIMEOUT_MS
      );
    } finally {
      client.destroy();
    }
  });

  it('proxied path: the client keeps the injected handler', async () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    const client = new IAMClient({ ...awsClientDefaults(), region: 'us-east-1' });
    try {
      expect(await connectionTimeoutOf(client.config.requestHandler)).toBe(
        SDK_CONNECTION_TIMEOUT_MS
      );
    } finally {
      client.destroy();
    }
  });
});

describe('no client under src/** overrides the handler the defaults supply', () => {
  // A `requestHandler` a site sets AFTER the defaults spread would drop the
  // bound for that client. The spread itself is fenced by
  // `scripts/check-aws-client-defaults.ts`; this closes the override.
  it('only aws-client-defaults.ts names a requestHandler key', () => {
    const root = join(import.meta.dirname, '../../../src');
    const offenders: string[] = [];
    let scanned = 0;
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith('.ts')) {
          scanned++;
          const rel = relative(root, path);
          if (rel === join('utils', 'aws-client-defaults.ts')) continue;
          const text = readFileSync(path, 'utf8');
          // A literal key, or an assignment through a dotted or bracketed key
          // (a bare `['requestHandler']` is also a TYPE index, which is fine).
          if (
            /\brequestHandler\s*(?:[:,}]|=(?!=))|\[\s*['"`]requestHandler['"`]\s*\]\s*=(?!=)/.test(
              text
            )
          ) {
            offenders.push(rel);
          }
        }
      }
    };
    walk(root);
    expect(scanned).toBeGreaterThan(500);
    expect(offenders).toEqual([]);
  });
});
