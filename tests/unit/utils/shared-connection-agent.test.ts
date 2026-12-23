import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, request, type RequestOptions, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { awsClientDefaults, PROXY_ENV_VARS } from '../../../src/utils/aws-client-defaults.ts';
import {
  resetSharedConnections,
  SHARED_IDLE_MS,
  SharedConnectionAgent,
  sharesConnections,
} from '../../../src/utils/shared-connection-agent.ts';

/** Issue #9026: each short-lived client opened its own TLS connection to the same host. */

// Loopback stand-ins: the suite's network fence refuses real AWS hosts.
const S3 = '127.0.0.1';
const OTHER = 'localhost';
const newAgent = (): SharedConnectionAgent => new SharedConnectionAgent((host) => host === S3);
const psk = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
// One instance: Node keys a connection by the callback's identity. A per-request
// `checkServerIdentity` is never reused, hence `rejectUnauthorized: false` below.
const pskCallback = () => ({ psk, identity: 'test' });

let server: Server;
let connections: number;
let handle: (req: IncomingMessage, res: ServerResponse) => void;

beforeEach(async () => {
  resetSharedConnections();
  connections = 0;
  handle = (_req, res) => res.end('ok');
  // PSK, so the test needs no certificate.
  server = createServer(
    { ciphers: 'PSK', maxVersion: 'TLSv1.2', pskCallback: () => psk, keepAliveTimeout: 60_000 },
    (req, res) => handle(req, res)
  );
  server.on('secureConnection', () => connections++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

afterEach(async () => {
  resetSharedConnections();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function call(agent: SharedConnectionAgent, host = S3): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        family: 4,
        port: (server.address() as AddressInfo).port,
        agent,
        ciphers: 'PSK',
        maxVersion: 'TLSv1.2',
        pskCallback,
        rejectUnauthorized: false,
      } as RequestOptions,
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += String(chunk)));
        res.on('end', () => setImmediate(() => resolve(body)));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('SharedConnectionAgent', () => {
  it('reuses one S3 connection across clients, also after a client is destroyed', async () => {
    const first = newAgent();
    expect(await call(first)).toBe('ok');
    first.destroy();
    expect(await call(newAgent())).toBe('ok');
    expect(connections).toBe(1);
  });

  it('keeps a connection per client for every other service', async () => {
    const first = newAgent();
    const second = newAgent();
    await call(first, OTHER);
    await call(second, OTHER);
    expect(connections).toBe(2);
    first.destroy();
    second.destroy();
  });

  it('destroy aborts its own request in flight and no other client’s', async () => {
    const waiting: ServerResponse[] = [];
    handle = (_req, res) => void waiting.push(res);
    const first = newAgent();
    const second = newAgent();
    const aborted = call(first).then(
      () => 'answered',
      (error: NodeJS.ErrnoException) => error.code
    );
    const kept = call(second);
    while (waiting.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    first.destroy();
    expect(await aborted).toBe('ECONNRESET');
    for (const res of waiting) res.end('late');
    expect(await kept).toBe('late');
  });

  it('drops an idle connection before S3 does, but never cuts a slow answer', async () => {
    expect(SHARED_IDLE_MS).toBeLessThan(5_000);
    const agent = newAgent();
    handle = (_req, res) => void setTimeout(() => res.end('slow'), SHARED_IDLE_MS + 500);
    expect(await call(agent)).toBe('slow');
    handle = (_req, res) => res.end('ok');
    await new Promise((resolve) => setTimeout(resolve, SHARED_IDLE_MS + 500));
    await call(agent);
    expect(connections).toBe(2);
  }, 20_000);
});

describe('sharesConnections', () => {
  it.each([
    'sts.us-east-1.amazonaws.com',
    's3.ap-northeast-1.amazonaws.com',
    'my.dotted.bucket.s3.eu-west-1.amazonaws.com',
    'b.s3.dualstack.us-gov-west-1.amazonaws.com',
    'b.s3.cn-north-1.amazonaws.com.cn',
  ])('shares %s', (host) => expect(sharesConnections(host)).toBe(true));

  it.each([
    undefined,
    'lambda.us-east-1.amazonaws.com',
    'dynamodb.us-east-1.amazonaws.com',
    'b.s3express-use1-az4.us-east-1.amazonaws.com',
    'ap-1.s3-accesspoint.us-east-1.amazonaws.com',
    's3.us-east-1.amazonaws.com.example.com',
    '127.0.0.1',
  ])('does not share %s', (host) => expect(sharesConnections(host)).toBe(false));
});

describe('awsClientDefaults', () => {
  let saved: Array<[string, string | undefined]>;
  beforeEach(() => {
    saved = PROXY_ENV_VARS.map((name) => [name, process.env[name]]);
    for (const name of PROXY_ENV_VARS) delete process.env[name];
  });
  afterEach(() => {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  });

  it('gives each client the shared agent and keeps the 100-continue wait', async () => {
    const handler = awsClientDefaults().requestHandler as unknown as {
      configProvider: Promise<{ httpsAgent: unknown }>;
      externalAgent: boolean;
    };
    expect(handler).toBeInstanceOf(NodeHttpHandler);
    expect((await handler.configProvider).httpsAgent).toBeInstanceOf(SharedConnectionAgent);
    expect(handler.externalAgent).toBe(false);
  });
});
