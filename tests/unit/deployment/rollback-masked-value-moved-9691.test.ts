import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));

import {
  classifyRollbackOp,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::Custom9691::Template';
const KEY = 'arn:aws:kms:us-east-1:111122223333:key/k1';
const mac = (value: string, key = KEY): string =>
  `kms-hmac-sha256:${key}:${Buffer.from(value).toString('base64')}`;
const text = (value: string): string => `sha256:${value}`;
const inputs = (value: string, of: string): string => `inputs-sha256:${value}+${text(of)}`;

interface Sent {
  text?: string;
  inputs?: string;
  macs?: Record<string, string>;
}

const record = (sent: Sent, properties: Record<string, unknown>): ResourceState =>
  ({
    physicalId: 'r-1',
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    noEchoLeaves: [['Data', 'UserData']],
    ...(sent.text !== undefined && { maskedPropertyFingerprints: { Data: text(sent.text) } }),
    ...(sent.inputs !== undefined && {
      maskedPropertyInputFingerprints: { Data: inputs(sent.inputs, sent.text ?? '') },
    }),
    ...(sent.macs !== undefined && { noEchoValueMacs: { Data: sent.macs } }),
  }) as ResourceState;

const masked = { Name: 'n', Data: { Kind: 'k', UserData: '***' } };
const opOf = (previous: ResourceState) => ({
  logicalId: 'R',
  changeType: 'UPDATE' as const,
  resourceType: TYPE,
  physicalId: 'r-1',
  wasReplaced: false,
  properties: masked,
  previousState: previous,
});
const verdict = (before: Sent, now: Sent, properties: Record<string, unknown> = masked) =>
  classifyRollbackOp(opOf(record(before, properties)), { R: record(now, properties) }, new Set());

const values: Record<'text' | 'inputs' | 'macs', { one: Sent; other: Sent }> = {
  text: { one: { text: 'a' }, other: { text: 'b' } },
  inputs: { one: { text: 'a', inputs: '1' }, other: { text: 'a', inputs: '2' } },
  macs: { one: { macs: { Tok: mac('old') } }, other: { macs: { Tok: mac('new') } } },
};

describe('a completed update whose records compare equal under the mask', () => {
  describe.each(Object.entries(values))('evidence: %s', (_kind, { one, other }) => {
    it('is reverted where both records hold it and it differs', () => {
      expect(verdict(one, other)).toBe('revert');
      expect(verdict(other, one)).toBe('revert');
    });
    it('is already reverted where it is equal', () => {
      expect(verdict(one, one)).toBe('skip-already-done');
    });
    it('is already reverted where only one record holds it', () => {
      expect(verdict(one, {})).toBe('skip-already-done');
      expect(verdict({}, other)).toBe('skip-already-done');
    });
    it('is already reverted where no property holds a mask', () => {
      expect(verdict(one, other, { Name: 'n', Data: { Kind: 'k' } })).toBe('skip-already-done');
    });
  });

  it('takes one moved parameter of several, and none from another MAC key', () => {
    const both = (a: string, b: string): Sent => ({ macs: { A: mac(a), B: mac(b) } });
    expect(verdict(both('1', '2'), both('1', '3'))).toBe('revert');
    expect(
      verdict({ macs: { A: mac('1') } }, { macs: { A: mac('2', KEY.replace('k1', 'k2')) } })
    ).toBe('skip-already-done');
  });
});

describe('replaying it', () => {
  const replay = async (live: Record<string, unknown>) => {
    const provider = {
      create: vi.fn(),
      delete: vi.fn(),
      update: vi.fn(async () => ({ physicalId: 'r-1' })),
      readCurrentState: vi.fn(async () => structuredClone(live)),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider }) },
      recordEvent: () => {},
    } as unknown as RollbackExecutorContext;
    const { one, other } = values.macs;
    const op = opOf(record({ ...one, text: 'a' }, masked));
    const state = { R: record({ ...other, text: 'a' }, masked) };
    const result = await replayRollback([op], state, 'S', ctx);
    return { provider, result, state, op };
  };

  it('fails without sending where AWS does not return the value', async () => {
    const { provider, result, state } = await replay({ Name: 'n' });
    expect(result.failures).toBe(1);
    expect(provider.update).not.toHaveBeenCalled();
    expect(state.R.noEchoValueMacs).toEqual({ Data: { Tok: mac('new') } });
  });

  it('leaves the value AWS holds, and a resumed run does not replay it', async () => {
    const { result, state, op } = await replay({ Name: 'n', Data: { Kind: 'k', UserData: 'live-value-9691' } });
    expect(result.failures).toBe(0);
    expect(JSON.stringify(state)).not.toContain('live-value-9691');
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-already-done');
  });
});
