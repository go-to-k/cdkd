/** go-to-k/cdkd#7270: the deploy's lazy MAC key creation and the retire notes. */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { kmsSend, stsSend } = vi.hoisted(() => ({ kmsSend: vi.fn(), stsSend: vi.fn() }));

vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kms')>();
  return {
    ...actual,
    KMSClient: vi.fn(function (this: { send: unknown; destroy: unknown }) {
      this.send = kmsSend;
      this.destroy = () => undefined;
    }),
  };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(function (this: { send: unknown; destroy: unknown }) {
      this.send = stsSend;
      this.destroy = () => undefined;
    }),
  };
});

import { NoEchoValueMacs } from '../../../src/deployment/noecho-value-macs.js';
import { passedSecretMacEntriesFor } from '../../../src/deployment/deploy-engine/noecho-macs.js';
import {
  ensureNoEchoMacKeyForDeploy,
  resetNoEchoMacKeyCreations,
  wasNoEchoMacKeyUsed,
} from '../../../src/deployment/noecho-mac-key.js';
import {
  noEchoMacKeyArnsOf,
  noEchoMacKeyDeleteCommand,
  noEchoMacKeyRetireNotes,
  resetNoEchoMacKeyRetireNotes,
} from '../../../src/deployment/noecho-mac-key-retire.js';

const ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const OTHER = 'arn:aws:kms:us-east-1:123456789012:key/99999999-2222-3333-4444-555555555555';
const mac = (arn: string) => `kms-hmac-sha256:${arn}:${Buffer.from('m').toString('base64')}`;

beforeEach(() => {
  resetNoEchoMacKeyCreations();
  resetNoEchoMacKeyRetireNotes();
  stsSend.mockImplementation(async () => ({
    Account: '123456789012',
    Arn: 'arn:aws:sts::123456789012:assumed-role/r/s',
  }));
  kmsSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'DescribeKeyCommand':
        throw Object.assign(new Error('x'), { name: 'NotFoundException' });
      case 'CreateKeyCommand':
        return { KeyMetadata: { KeyId: 'k', Arn: ARN } };
      case 'CreateAliasCommand':
        return {};
      default:
        throw new Error(`unexpected ${command.constructor.name}`);
    }
  });
});

describe('ensureNoEchoMacKeyForDeploy', () => {
  it('creates one key per account and region for the whole process', async () => {
    const report = vi.fn();
    const [a, b] = await Promise.all([
      ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report }),
      ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report }),
    ]);
    expect(a).toEqual({ status: 'created', keyArn: ARN });
    expect(b).toBe(a);
    const ops = kmsSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);
    expect(ops.filter((op) => op === 'CreateKeyCommand')).toHaveLength(1);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('another caller identity of the same account asks again; the same one shares', async () => {
    const callers = ['arn:aws:sts::123456789012:assumed-role/a/s', 'arn:aws:sts::123456789012:assumed-role/b/s'];
    let n = 0;
    stsSend.mockImplementation(async () => ({ Account: '123456789012', Arn: callers[n++ % 2] }));
    kmsSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeKeyCommand') {
        throw Object.assign(new Error('x'), { name: 'NotFoundException' });
      }
      throw Object.assign(new Error('x'), { name: 'AccessDeniedException' });
    });
    await ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report: vi.fn() }); // a
    await ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report: vi.fn() }); // b
    await ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report: vi.fn() }); // a again
    const ops = kmsSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);
    // a's refusal is not served to b, and a's own is not asked twice.
    expect(ops.filter((op) => op === 'CreateKeyCommand')).toHaveLength(2);
  });

  it('another region creates its own', async () => {
    await ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report: vi.fn() });
    await ensureNoEchoMacKeyForDeploy({ region: 'eu-west-1', report: vi.fn() });
    const ops = kmsSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);
    expect(ops.filter((op) => op === 'CreateKeyCommand')).toHaveLength(2);
  });

  it('a refused creation is reported once and not retried by the other stacks of the run', async () => {
    kmsSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeKeyCommand') {
        throw Object.assign(new Error('x'), { name: 'NotFoundException' });
      }
      throw Object.assign(new Error('arn:aws:iam::123456789012:role/secret-role'), {
        name: 'AccessDeniedException',
      });
    });
    const report = vi.fn();
    expect((await ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report })).status).toBe('failed');
    expect((await ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report })).status).toBe('failed');
    expect(report).toHaveBeenCalledTimes(1);
    const line = String(report.mock.calls[0]![0]);
    expect(line).toContain('AccessDeniedException from kms:CreateKey');
    expect(line).toContain('kms:CreateKey');
    expect(line).not.toContain('secret-role');
  });

  it('a failed identity lookup creates nothing and names the error only', async () => {
    stsSend.mockImplementation(async () => {
      throw Object.assign(new Error('arn:aws:iam::123456789012:role/secret-role'), { name: 'ExpiredToken' });
    });
    const report = vi.fn();
    expect((await ensureNoEchoMacKeyForDeploy({ region: 'us-east-1', report })).status).toBe('failed');
    expect(kmsSend).not.toHaveBeenCalled();
    expect(String(report.mock.calls[0]![0])).toContain('ExpiredToken from sts:GetCallerIdentity');
    expect(String(report.mock.calls[0]![0])).not.toContain('secret-role');
  });
});

describe('NoEchoValueMacs creates the key through ensureNoEchoMacKeyForDeploy by default', () => {
  it('a provisioning caller finding no key creates it and logs the creation at info', async () => {
    let created = false;
    kmsSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      switch (command.constructor.name) {
        case 'DescribeKeyCommand':
          throw Object.assign(new Error('x'), { name: 'NotFoundException' });
        case 'CreateKeyCommand':
          created = true;
          return { KeyMetadata: { KeyId: 'k', Arn: ARN } };
        case 'CreateAliasCommand':
          return {};
        default:
          throw new Error(`unexpected ${command.constructor.name}`);
      }
    });
    const info = vi.fn();
    const macs = await new NoEchoValueMacs({
      region: 'us-east-1',
      binding: () => 'b',
      values: { A: 'value-a' },
      parameters: new Set(['A']),
      logger: { debug: vi.fn(), info },
      client: () => ({
        send: async () => {
          if (!created) throw Object.assign(new Error('x'), { name: 'NotFoundException' });
          return { KeyId: ARN, Mac: new Uint8Array([1, 2, 3]) };
        },
        destroy: () => undefined,
      }),
    }).macs({ createKey: true });
    expect(macs?.get('A')?.keyArn).toBe(ARN);
    // The key the run made MACs with is recorded as in use (the deploy-end notice's guard).
    expect(wasNoEchoMacKeyUsed(ARN)).toBe(true);
    expect(info.mock.calls.map((c) => String(c[0]))).toEqual([
      'Created the NoEcho value MAC key alias/cdkd-noecho-mac in us-east-1',
    ]);
  });
});

describe('a run that makes MACs records the key as in use', () => {
  it('the first round, with the key already there', async () => {
    expect(wasNoEchoMacKeyUsed(ARN)).toBe(false);
    await new NoEchoValueMacs({
      region: 'us-east-1',
      binding: () => 'b',
      values: { A: 'value-a' },
      parameters: new Set(['A']),
      logger: { debug: vi.fn(), info: vi.fn() },
      client: () => ({
        send: async () => ({ KeyId: ARN, Mac: new Uint8Array([1]) }),
        destroy: () => undefined,
      }),
    }).macs();
    expect(wasNoEchoMacKeyUsed(ARN)).toBe(true);
  });
});

describe('passedSecretMacEntriesFor (a nested child\'s passed-secret parameters)', () => {
  it('asks for the MACs as a provisioning caller, so a missing key is created', async () => {
    const macs = vi.fn(async () => undefined);
    await passedSecretMacEntriesFor(
      {
        noEchoRun: {
          passedSecretMacEntries: new Map(),
          passedSecretParameters: new Set(['Pw']),
          noEchoMacs: { macs },
        },
      } as never,
      'R',
      { passedSecretBinding: async () => ({ fingerprint: 'f', parameters: ['Pw'] }) } as never,
      { Value: 'f' }
    );
    expect(macs).toHaveBeenCalledWith({ createKey: true });
  });
});

describe('the retire notes', () => {
  const state = (...arns: string[]) => ({
    resources: Object.fromEntries(
      arns.map((arn, i) => [`R${i}`, { noEchoValueMacs: { Body: { P: mac(arn) } } }])
    ),
  });

  it('reads the key ARNs of every record, orphans and superseded copies included', () => {
    expect(
      noEchoMacKeyArnsOf({
        resources: { A: { noEchoValueMacs: { K: { P: mac(ARN), 'cdkd:inputs': { fingerprint: 'x' } } } } },
        orphans: [{ state: { noEchoValueMacs: { K: { P: mac(OTHER) } } } }],
        supersededResources: [{ state: { noEchoValueMacs: { K: { P: 'malformed' } } } }],
      })
    ).toEqual(new Set([ARN, OTHER]));
    expect(noEchoMacKeyArnsOf({ resources: { A: {} } })).toEqual(new Set());
  });

  const source = (states: Record<string, unknown>, regions: Record<string, string> = {}) => ({
    list: vi.fn(async () =>
      Object.keys(states).map((stackName) => ({ stackName, region: regions[stackName] ?? 'us-east-1' }))
    ),
    read: vi.fn(async (name: string) => {
      const value = states[name];
      if (value instanceof Error) throw value;
      return value as never;
    }),
  });
  const notes = (destroyed: ReturnType<typeof state>, src: ReturnType<typeof source>, debug = vi.fn()) =>
    noEchoMacKeyRetireNotes(destroyed, 'us-east-1', src, debug);

  it('the last user of a key: its schedule-key-deletion command, once per process', async () => {
    // B uses the key in another region only: not a user here.
    const src = source({ A: state(), B: state(ARN) }, { B: 'eu-west-1' });
    const [note, ...rest] = await notes(state(ARN, ARN), src);
    expect(rest).toEqual([]);
    expect(note).toContain(ARN);
    expect(note).toContain(
      `aws kms schedule-key-deletion --key-id ${ARN} --pending-window-in-days 7 --region us-east-1`
    );
    expect(note).toContain('another state bucket or prefix');
    expect(src.read).toHaveBeenCalledTimes(1);
    expect(await notes(state(ARN), source({}))).toEqual([]);
  });

  it('a key another stack still uses says nothing; a key gone from every stack does', async () => {
    const [note, ...rest] = await notes(state(ARN, OTHER), source({ A: state(OTHER) }));
    expect(rest).toEqual([]);
    expect(note).toContain(ARN);
    expect(note).not.toContain(OTHER);
  });

  it('a stack with no MACs lists nothing at all', async () => {
    const src = source({ A: state(ARN) });
    expect(await notes(state(), src)).toEqual([]);
    expect(src.list).not.toHaveBeenCalled();
  });

  it('an unreadable state file or a failed listing withholds the note', async () => {
    const debug = vi.fn();
    expect(await notes(state(ARN), source({ A: new Error('newer schema') }), debug)).toEqual([]);
    const failing = source({});
    failing.list.mockImplementation(async () => {
      throw Object.assign(new Error('arn:aws:iam::123456789012:role/secret-role'), { name: 'AccessDenied' });
    });
    expect(await notes(state(ARN), failing, debug)).toEqual([]);
    const lines = debug.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('AccessDenied');
    expect(lines.join('\n')).not.toContain('secret-role');
  });

  it.each([
    'arn:aws:kms:us-east-1:123456789012:key/x; rm -rf ~',
    'arn:aws:kms:us-east-1:123456789012:alias/cdkd-noecho-mac',
    'arn:aws:kms:$(id):123456789012:key/abc',
    '--profile=attacker',
  ])('renders no command for a value that is not a plain key ARN: %s', async (arn) => {
    expect(noEchoMacKeyDeleteCommand(arn)).toBeUndefined();
    expect(await notes(state(arn), source({}))).toEqual([]);
  });

  it('takes the command region from the ARN, partitions included', () => {
    expect(
      noEchoMacKeyDeleteCommand('arn:aws-us-gov:kms:us-gov-west-1:123456789012:key/abc-def')
    ).toContain('--region us-gov-west-1');
  });
});
