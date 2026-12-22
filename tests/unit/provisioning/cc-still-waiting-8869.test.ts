// go-to-k/cdkd#8869: a longer default wait stays visible, and its error names the flag.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudControl: { send, config: { region: async () => 'us-east-1' } } }),
}));
const log = vi.hoisted(() => {
  const l: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const k of ['debug', 'info', 'warn', 'error']) l[k] = vi.fn();
  l['child'] = vi.fn(() => l);
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  UNSETTLED_DELETE_RESENDS,
  resetUnsettledDeleteBudgetsForTests,
  takeUnsettledDeleteResend,
} from '../../../src/provisioning/cloud-control/handler-settle.js';

const MIN = 60_000;
const TYPE = 'AWS::ApplicationInsights::Application';
let now = 0;

beforeEach(() => {
  now = 1_000_000;
  vi.clearAllMocks();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  clearResolvedResourceTimeouts();
  resetUnsettledDeleteBudgetsForTests();
  vi.restoreAllMocks();
});

async function wait(readyMs: number): Promise<{ lines: string[]; error?: Error }> {
  const start = now;
  send.mockImplementation(async () => ({
    ProgressEvent: { OperationStatus: now - start >= readyMs ? 'SUCCESS' : 'IN_PROGRESS' },
  }));
  const provider = new CloudControlProvider();
  vi.spyOn(provider, 'sleep').mockImplementation(async (ms) => {
    now += ms;
  });
  const error = await provider.waitForOperation('tok', 'App', 'UPDATE', TYPE).then(
    () => undefined,
    (e: Error) => e
  );
  const lines = log['info']!.mock.calls.map((c) => String(c[0]));
  return { lines: lines.filter((l) => l.startsWith('Still waiting')), ...(error && { error }) };
}

describe('a long Cloud Control wait (#8869)', () => {
  it('says nothing on an operation that ends inside 10 minutes', async () => {
    setResolvedResourceTimeouts(undefined);
    expect(await wait(9 * MIN)).toEqual({ lines: [] });
  });

  it('a stuck update prints one line per 10 minutes and ends at 2 h naming the flag', async () => {
    setResolvedResourceTimeouts(undefined);
    const { lines, error } = await wait(Number.POSITIVE_INFINITY);
    expect(lines).toHaveLength(11);
    expect(lines[0]).toMatch(/^Still waiting for the UPDATE of App \(AWS::ApplicationInsights::Application\) after 10m/);
    expect(lines[0]).toContain('cdkd stops waiting at 120m');
    expect(lines[0]).toContain(`--resource-timeout ${TYPE}=`);
    expect(error?.message).toContain('UPDATE timeout for App after 7200s');
    expect(error?.message).toContain(`--resource-timeout ${TYPE}=`);
  });

  it('names no flag on a command that does not take it', async () => {
    const { lines, error } = await wait(Number.POSITIVE_INFINITY);
    expect(lines).toHaveLength(11);
    expect([...lines, error?.message].join('\n')).not.toContain('--resource-timeout');
  });

  it('names the enclosing deadline when that ends the wait first', async () => {
    const { lines } = await withResourceDeadline(() => wait(12 * MIN), {
      warnAfterMs: 1,
      timeoutMs: 45 * MIN,
      onTimeout: () => new Error('deadline'),
    });
    expect(lines[0]).toContain('cdkd stops waiting at 45m');
  });

  it('starts only after a later --resource-warn-after', async () => {
    setResolvedResourceTimeouts(undefined, { globalMs: 25 * MIN });
    const { lines } = await wait(45 * MIN);
    expect(lines.map((l) => /after (\d+)m/.exec(l)?.[1])).toEqual(['30', '40']);
  });
});

it('a re-sent delete that polls for the whole cap does not refill its resend budget', () => {
  let taken = 0;
  while (taken < 10 && takeUnsettledDeleteResend('AWS::MWAA::Environment', 'id', 'us-east-1')) {
    taken++;
    now += 120 * MIN;
  }
  expect(taken).toBeLessThanOrEqual(UNSETTLED_DELETE_RESENDS);
});
