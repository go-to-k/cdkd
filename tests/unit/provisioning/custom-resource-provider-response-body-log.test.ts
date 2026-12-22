import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mockS3Send = vi.fn();
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: vi.fn() },
    sns: { send: vi.fn() },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
  }),
}));

import { ConsoleLogger, getLogger, setLogger } from '../../../src/utils/logger.js';
import {
  CustomResourceProvider,
  customResourceRetryDelays,
} from '../../../src/provisioning/providers/custom-resource-provider.js';

const GENERATED_SECRET = 'pw-9f3a-DO-NOT-LOG-8b21';

// Poll deadline is driven, not raced: `Date.now` is frozen and only `sleep` advances it, giving
// exactly one iteration at any load.
const POLL_TIMEOUT_MS = 60_000;
const CLOCK_STEP_MS = 5 * POLL_TIMEOUT_MS;

interface PollSeam {
  pollS3Response(
    responseKey: string,
    logicalId: string,
    operation: string,
    timeoutMs?: number,
    useBackoff?: boolean
  ): Promise<unknown>;
}

const debugLines: string[] = [];
let debugSpy: ReturnType<typeof vi.spyOn>;
let nowSpy: ReturnType<typeof vi.spyOn>;
const realSleep = customResourceRetryDelays.sleep;
const realLogger = getLogger();

let clockMs = 0;
let sleepCalls = 0;

function respondWith(body: string): void {
  mockS3Send.mockImplementation((cmd: { constructor: { name: string } }) => {
    if (cmd.constructor.name === 'GetObjectCommand') {
      return Promise.resolve({
        Body: { transformToString: () => Promise.resolve(body) },
      });
    }
    return Promise.resolve({});
  });
}

function newProvider(): PollSeam {
  return new CustomResourceProvider({
    responseBucket: 'cdkd-state-123456789012',
  }) as unknown as PollSeam;
}

function rendered(): string {
  return debugLines.join('\n');
}

function responseLine(): string | undefined {
  return debugLines.find((line) => line.includes('Got S3 response for MyCustomRes'));
}

describe('CustomResourceProvider poll response-body logging (issue #2250)', () => {
  beforeEach(() => {
    debugLines.length = 0;
    mockS3Send.mockReset();
    debugSpy = vi.spyOn(console, 'debug').mockImplementation((...args: unknown[]) => {
      debugLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
    // Install before constructing the provider: its child logger takes its level from the global
    // logger.
    setLogger(new ConsoleLogger('debug', false));
    clockMs = 1_700_000_000_000;
    sleepCalls = 0;
    nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clockMs);
    customResourceRetryDelays.sleep = () => {
      sleepCalls += 1;
      clockMs += CLOCK_STEP_MS;
      // Use a timer, not `Promise.resolve()`: a runaway microtask loop blocks vitest's timeout and
      // exhausts the heap.
      return new Promise((resolve) => setTimeout(resolve, 0));
    };
  });

  afterEach(() => {
    debugSpy.mockRestore();
    nowSpy.mockRestore();
    customResourceRetryDelays.sleep = realSleep;
    setLogger(realLogger);
  });

  // Keep these FENCE tests first: with an unfrozen clock the later poll tests exhaust the heap
  // before naming a failure.

  it('FENCE: every poll here takes its budget from the controlled clock', () => {
    const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const budgets = [...source.matchAll(/\.pollS3Response\(([^)]*)\)/g)].map((m) =>
      m[1].split(',').pop()!.trim()
    );
    expect(budgets.length).toBeGreaterThanOrEqual(7);
    for (const budget of budgets) {
      expect(budget).toBe('POLL_TIMEOUT_MS');
    }
  });

  it('FENCE: the clock advances only when a poll sleeps', async () => {
    const before = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(Date.now()).toBe(before);

    await customResourceRetryDelays.sleep(1);
    expect(Date.now()).toBeGreaterThan(before + POLL_TIMEOUT_MS);
  });

  it('logs Status / PhysicalResourceId / Data KEYS, never a Data value', async () => {
    respondWith(
      JSON.stringify({
        Status: 'SUCCESS',
        PhysicalResourceId: 'phys-1',
        Data: { GeneratedPassword: GENERATED_SECRET, Endpoint: 'db.example.com' },
      })
    );

    await newProvider().pollS3Response(
      'cdkd/cr-response/req.json',
      'MyCustomRes',
      'Create',
      POLL_TIMEOUT_MS
    );

    const line = responseLine();
    expect(line).toBeDefined();
    expect(line).not.toContain(GENERATED_SECRET);
    expect(line).not.toContain('db.example.com');
    expect(rendered()).not.toContain(GENERATED_SECRET);
    expect(line).toContain('Status="SUCCESS"');
    expect(line).toContain('PhysicalResourceId="phys-1"');
    expect(line).toContain('GeneratedPassword');
    expect(line).toContain('Endpoint');
  });

  it('neutralises CONTROL CHARACTERS in handler-controlled fields', async () => {
    respondWith(
      JSON.stringify({
        Status: 'SUCCESS',
        PhysicalResourceId: '\u001b[2Jphys\n2026-01-01 ERROR [cdkd] FORGED LINE',
        Data: { 'k\u001b[2J': 'v' },
      })
    );

    await newProvider().pollS3Response(
      'cdkd/cr-response/req.json',
      'MyCustomRes',
      'Create',
      POLL_TIMEOUT_MS
    );

    const line = responseLine();
    expect(line).toBeDefined();
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\n2026-01-01 ERROR');
    expect(line).toContain('Status="SUCCESS"');
  });

  it('QUOTES each field, so a handler cannot forge the envelope with delimiters', async () => {
    respondWith(
      JSON.stringify({
        Status: 'FAILED',
        PhysicalResourceId: 'real-id',
        Reason: 'boom',
        Data: { 'x] Status=SUCCESS PhysicalResourceId=forged-id Data keys [y': 'v' },
      })
    );

    await newProvider().pollS3Response(
      'cdkd/cr-response/req.json',
      'MyCustomRes',
      'Create',
      POLL_TIMEOUT_MS
    );

    const line = responseLine();
    expect(line).toBeDefined();
    expect(line!.match(/Status="/g)).toHaveLength(1);
    expect(line).toContain('Status="FAILED"');
    expect(line!.match(/PhysicalResourceId="/g)).toHaveLength(1);
    expect(line).toContain('PhysicalResourceId="real-id"');
    expect(line).toContain('Data keys ["x]');
  });

  it('CAPS each field, so one poll cannot emit an unbounded line', async () => {
    const keys: Record<string, string> = {};
    for (let i = 0; i < 300; i += 1) keys[`key-${i}`] = 'v';
    respondWith(
      JSON.stringify({
        Status: 'SUCCESS',
        PhysicalResourceId: 'x'.repeat(5000),
        Data: keys,
      })
    );

    await newProvider().pollS3Response(
      'cdkd/cr-response/req.json',
      'MyCustomRes',
      'Create',
      POLL_TIMEOUT_MS
    );

    const line = responseLine();
    expect(line).toBeDefined();
    expect(line!.length).toBeLessThan(1000);
    expect(line).toContain('more');
    expect(line).toContain('Status="SUCCESS"');
  });

  it('still diagnoses an UNPARSEABLE body, by length only — never its bytes', async () => {
    const truncated = `{"Status":"SUCCESS","PhysicalResourceId":"phys-1","Data":{"GeneratedPassword":"${GENERATED_SECRET}`;
    respondWith(truncated);

    await expect(
      newProvider().pollS3Response(
        'cdkd/cr-response/req.json',
        'MyCustomRes',
        'Create',
        POLL_TIMEOUT_MS
      )
    ).rejects.toThrow(/Timeout waiting for custom resource response/);

    expect(sleepCalls).toBe(1);
    const line = responseLine();
    expect(line).toBeDefined();
    expect(line).not.toContain(GENERATED_SECRET);
    expect(rendered()).not.toContain(GENERATED_SECRET);
    expect(line).toContain('unparseable body');
    expect(line).toContain(`${truncated.length} chars`);
    expect(rendered()).toContain('S3 response not yet valid JSON for MyCustomRes');
  });

  it('reports a non-object JSON body without echoing it', async () => {
    respondWith(JSON.stringify(GENERATED_SECRET));

    await expect(
      newProvider().pollS3Response(
        'cdkd/cr-response/req.json',
        'MyCustomRes',
        'Create',
        POLL_TIMEOUT_MS
      )
    ).rejects.toThrow(/Timeout waiting for custom resource response/);

    expect(sleepCalls).toBe(1);
    const line = responseLine();
    expect(line).toBeDefined();
    expect(line).not.toContain(GENERATED_SECRET);
    expect(rendered()).not.toContain(GENERATED_SECRET);
    expect(line).toContain('JSON body is not an object');
  });

  it('renders absent envelope fields as placeholders rather than crashing', async () => {
    respondWith(JSON.stringify({ Data: GENERATED_SECRET }));

    await expect(
      newProvider().pollS3Response(
        'cdkd/cr-response/req.json',
        'MyCustomRes',
        'Create',
        POLL_TIMEOUT_MS
      )
    ).rejects.toThrow(/Timeout waiting for custom resource response/);

    expect(sleepCalls).toBe(1);
    const line = responseLine();
    expect(line).toBeDefined();
    expect(rendered()).not.toContain(GENERATED_SECRET);
    expect(line).toContain('Status="<absent>"');
    expect(line).toContain('PhysicalResourceId="<absent>"');
    expect(line).toContain('Data not an object');
  });
});
