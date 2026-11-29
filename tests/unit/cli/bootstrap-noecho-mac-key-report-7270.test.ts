/** go-to-k/cdkd#7270: `cdkd bootstrap` reports an existing MAC key instead of creating one. */
import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { reportNoEchoMacKey } from '../../../src/cli/commands/bootstrap-noecho-mac-key.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import type { StackState } from '../../../src/types/state.js';

const ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const OTHER = 'arn:aws:kms:us-east-1:123456789012:key/99999999-2222-3333-4444-555555555555';
const HMAC = { KeySpec: 'HMAC_256', KeyUsage: 'GENERATE_VERIFY_MAC', KeyState: 'Enabled', Arn: ARN };
const mac = (arn: string) => `kms-hmac-sha256:${arn}:${Buffer.from('m').toString('base64')}`;
const withMac = (arn: string) =>
  ({ resources: { R: { noEchoValueMacs: { Body: { P: mac(arn) } } } } }) as unknown as StackState;
const plain = { resources: { R: {} } } as unknown as StackState;

function kms(answer: () => unknown) {
  const send = vi.fn(async (command: { constructor: { name: string } }) => {
    if (command.constructor.name !== 'DescribeKeyCommand') throw new Error('creates nothing');
    return answer();
  });
  return { send } as never;
}

async function run(opts: {
  describe: () => unknown;
  states?: Record<string, StackState | Error | undefined>;
  regions?: Record<string, string | undefined>;
}) {
  const report = vi.fn();
  const debug = vi.fn();
  const read = vi.fn(async (name: string) => {
    const value = opts.states?.[name];
    if (value instanceof Error) throw value;
    return value;
  });
  await reportNoEchoMacKey({
    kms: kms(opts.describe),
    region: 'us-east-1',
    bucketName: 'cdkd-state-123456789012',
    prefix: 'cdkd',
    ...(opts.states !== undefined && {
      stacks: {
        list: async () =>
          Object.keys(opts.states!).map((stackName) => ({
            stackName,
            region: opts.regions?.[stackName] ?? 'us-east-1',
          })),
        read,
      },
    }),
    report,
    debug,
  });
  return { lines: report.mock.calls.map((c) => String(c[0])), read, debug };
}

afterEach(() => setAwsEndpointOverrideSource(undefined));

describe('reportNoEchoMacKey', () => {
  it('says nothing when the region has no key (a deploy creates it)', async () => {
    const r = await run({
      describe: () => {
        throw Object.assign(new Error('x'), { name: 'NotFoundException' });
      },
      states: {},
    });
    expect(r.lines).toEqual([]);
  });

  it('a key a stack of the bucket uses: names the count, no retire advice', async () => {
    const r = await run({
      describe: () => ({ KeyMetadata: HMAC }),
      states: { A: withMac(ARN), B: plain, C: withMac(OTHER) },
    });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain('1 stack of cdkd-state-123456789012 (prefix cdkd) in us-east-1');
    expect(r.lines[0]).not.toContain('schedule-key-deletion');
  });

  it('a key no stack uses: the retire command and what deleting it costs', async () => {
    // C is another region's record: its MACs are another key's.
    const r = await run({
      describe: () => ({ KeyMetadata: HMAC }),
      states: { A: plain, B: undefined, C: withMac(ARN) },
      regions: { C: 'eu-west-1' },
    });
    expect(r.read).toHaveBeenCalledTimes(2);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain(
      `aws kms schedule-key-deletion --key-id ${ARN} --pending-window-in-days 7 --region us-east-1`
    );
    expect(r.lines[0]).toContain('another state bucket or prefix');
    expect(r.lines[0]).toContain('re-sends that property once');
  });

  it('a first bootstrap (no bucket yet) with a key: the retire advice', async () => {
    const r = await run({ describe: () => ({ KeyMetadata: HMAC }) });
    expect(r.lines[0]).toContain('schedule-key-deletion');
  });

  it('an unreadable state withholds the retire advice', async () => {
    const r = await run({
      describe: () => ({ KeyMetadata: HMAC }),
      states: { A: plain, B: new Error('newer schema') },
    });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain('1 state file');
    expect(r.lines[0]).not.toContain('schedule-key-deletion');
  });

  it('a denied DescribeKey is a debug line naming the error only', async () => {
    const r = await run({
      describe: () => {
        throw Object.assign(new Error('arn:aws:iam::123456789012:role/secret-role'), {
          name: 'AccessDeniedException',
        });
      },
      states: {},
    });
    expect(r.lines).toEqual([]);
    expect(String(r.debug.mock.calls[0]![0])).toContain('AccessDeniedException');
    expect(String(r.debug.mock.calls[0]![0])).not.toContain('secret-role');
  });

  it('an alias naming an unusable key is not offered for deletion', async () => {
    const r = await run({
      describe: () => ({ KeyMetadata: { ...HMAC, KeyState: 'PendingDeletion' } }),
      states: {},
    });
    expect(r.lines).toEqual([]);
  });

  it('makes no call against an AWS Emulator target', async () => {
    setAwsEndpointOverrideSource(() => ({ endpoint: 'http://localhost:4566' }) as never);
    const describe = vi.fn();
    const r = await run({ describe, states: {} });
    expect(describe).not.toHaveBeenCalled();
    expect(r.lines).toEqual([]);
  });
});
