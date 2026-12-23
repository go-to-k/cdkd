import { once } from 'node:events';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import { createServer, request, type RequestOptions, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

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

function send(
  agent: SharedConnectionAgent,
  host = S3,
  onResponse: (res: IncomingMessage) => void = (res) => void res.resume(),
  tls: Record<string, unknown> = {}
): ClientRequest {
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
      ...tls,
    } as RequestOptions,
    onResponse
  );
  req.end();
  return req;
}

function bodyOf(res: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    res.on('data', (chunk) => (body += String(chunk)));
    res.once('end', () => resolve(body));
    res.once('error', reject);
    res.once('close', () => reject(new Error('the response closed before its end')));
  });
}

/** Settles once the request is over and its connection is back in the pool. */
async function call(
  agent: SharedConnectionAgent,
  host = S3,
  tls: Record<string, unknown> = {}
): Promise<string> {
  let body: Promise<string> | undefined;
  const req = send(agent, host, (res) => (body = bodyOf(res)), tls);
  await new Promise<void>((resolve, reject) => {
    req.once('error', reject);
    req.once('close', () =>
      body ? resolve() : reject(new Error('the request closed without an answer'))
    );
  });
  const text = await body!;
  await new Promise((resolve) => setImmediate(resolve));
  return text;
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
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    first.destroy();
    expect(await aborted).toBe('ECONNRESET');
    for (const res of waiting) res.end('late');
    expect(await kept).toBe('late');
  });

  it('keeps the idle limit under the 6 s after which S3 closes a connection', () => {
    expect(SHARED_IDLE_MS).toBeLessThanOrEqual(5_000);
  });

  it('never lends a connection idle past the limit, even when no timer could run', async () => {
    await call(newAgent());
    // A synchronous stretch (synthesis, hashing) holds back every timer.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SHARED_IDLE_MS + 300);
    await call(newAgent());
    expect(connections).toBe(2);
  }, 20_000);

  it('never cuts a slow answer, and does not lend its connection again', async () => {
    // The answer may have arrived long before this process read it.
    handle = (_req, res) => void setTimeout(() => res.end('slow'), SHARED_IDLE_MS + 300);
    expect(await call(newAgent())).toBe('slow');
    handle = (_req, res) => res.end('ok');
    await call(newAgent());
    expect(connections).toBe(2);
  }, 20_000);

  it('leaves an answer that has arrived readable after destroy', async () => {
    const agent = newAgent();
    const res = await new Promise<IncomingMessage>((resolve) => send(agent, S3, resolve));
    await vi.waitFor(() => expect(res.complete).toBe(true));
    agent.destroy();
    // Read later: a dumped response is only empty once it has drained.
    await new Promise((resolve) => setImmediate(resolve));
    expect(await bodyOf(res)).toBe('ok');
  });

  it.each(['end', 'close'] as const)(
    'keeps the connection for others when destroyed at the response %s',
    async (event) => {
      const agent = newAgent();
      const req = send(agent, S3, (res) => {
        res.once(event, () => agent.destroy());
        res.resume();
      });
      await once(req, 'close');
      await new Promise((resolve) => setImmediate(resolve));
      expect(await call(newAgent())).toBe('ok');
      expect(connections).toBe(1);
    }
  );

  it('does not touch a connection lent on to another client', async () => {
    const first = newAgent();
    await call(first);
    let answer!: ServerResponse;
    handle = (_req, res) => void (answer = res);
    const kept = call(newAgent());
    await vi.waitFor(() => expect(answer).toBeDefined());
    first.destroy();
    answer.end('second');
    expect(await kept).toBe('second');
    expect(connections).toBe(1);
  });

  it('aborts a request that has no connection yet', async () => {
    const agent = newAgent();
    const answered = call(agent);
    agent.destroy();
    await expect(answered).rejects.toMatchObject({ code: 'ECONNRESET' });
  });

  it('reports a failed TLS handshake', async () => {
    const wrongKey = { pskCallback: () => ({ psk: Buffer.alloc(16, 1), identity: 'test' }) };
    await expect(call(newAgent(), S3, wrongKey)).rejects.toThrow();
  });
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

  it('withholds an Expect: 100-continue body the server refuses', async () => {
    let received = 0;
    const refusing = createHttpServer();
    refusing.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
      req.on('data', (chunk: Buffer) => (received += chunk.length));
      setTimeout(() => res.writeHead(403, { connection: 'close' }).end(), 100);
    });
    refusing.listen(0, '127.0.0.1');
    await once(refusing, 'listening');
    const handler = awsClientDefaults().requestHandler as NodeHttpHandler;
    try {
      const { response } = await handler.handle(
        {
          protocol: 'http:',
          hostname: '127.0.0.1',
          port: (refusing.address() as AddressInfo).port,
          method: 'PUT',
          path: '/',
          headers: { expect: '100-continue', 'content-length': '4' },
          body: 'body',
        } as unknown as Parameters<NodeHttpHandler['handle']>[0]
      );
      expect(response.statusCode).toBe(403);
      expect(received).toBe(0);
    } finally {
      handler.destroy();
      refusing.closeAllConnections();
      refusing.close();
    }
  });
});
