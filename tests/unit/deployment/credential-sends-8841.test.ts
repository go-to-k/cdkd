/**
 * go-to-k/cdkd#8841: a completed in-place update proves a held credential copy's holder off it only
 * when its provider declared it wrote the holder's position whole AND the value it sent there MACs
 * unequal to the held credential (or is absent). An undeclared write, a pathless holder, another
 * type, and every key a provider or cdkd left unsent prove nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const macCalls = vi.hoisted(() => [] as Array<{ attribute: string; value: string; op: unknown }>);
vi.mock('../../../src/deployment/rotated-credential-macs.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    matchCredentialMac: vi.fn(async (op: unknown, attribute: string, value: string) => {
      macCalls.push({ attribute, value, op });
      return value === 'K2' ? 'equal' : value === 'ERR' ? Promise.reject(new Error('kms')) : 'differs';
    }),
  };
});

import { recordCompletedSend, sentOver } from '../../../src/deployment/deploy-engine/credential-sends.js';
import { recordUnsentCredentialUpdates } from '../../../src/deployment/create-only-credential-reads.js';

const TYPE = 'AWS::Lambda::Function';
const POS = ['Environment', 'Variables', 'K'];

function holderOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    logicalId: 'Fn',
    resourceType: TYPE,
    physicalId: 'fn-1',
    attribute: 'SecretAccessKey',
    path: POS,
    properties: ['Environment'],
    ...over,
  };
}

function engineWith(holders: object[], options: { kept?: Set<string>; held?: boolean } = {}) {
  const entry = {
    logicalId: 'Key',
    supersededAt: 1,
    state: { resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAOLD', properties: {} },
    heldForCredentialReaders: {
      macs: { SecretAccessKey: 'kms-hmac-sha256:mac' },
      binding: { stackName: 'S', region: 'us-east-1', logicalId: 'Key' },
      holders,
    },
  };
  return {
    replacementRun: {
      completedSends: undefined as Map<string, unknown> | undefined,
      heldEntriesCache: undefined,
      supersededHost: { supersededResources: options.held === false ? [] : [entry] },
    },
    noEchoRun: {
      noEchoMacKept: new Map(options.kept === undefined ? [] : [['Fn', options.kept]]),
    },
    logger: { debug: vi.fn(), info: vi.fn() },
  };
}

const sentWith = (k: unknown) => ({ Environment: { Variables: k === undefined ? {} : { K: k } } });

function record(
  engine: ReturnType<typeof engineWith>,
  wrote: string[][] | undefined,
  sent: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  resourceType = TYPE
): void {
  recordCompletedSend(
    engine as never,
    'S',
    'Fn',
    resourceType,
    'fn-1',
    { ...(wrote !== undefined && { wroteWholeValuesAt: wrote }), ...extra },
    sent
  );
}

const ID = { logicalId: 'Fn', physicalId: 'fn-1', resourceType: TYPE };

beforeEach(() => {
  macCalls.length = 0;
});

describe('the completed-send ledger (#8841)', () => {
  it('proves a positioned holder whose sent value MACs unequal, MACing it with the hold', async () => {
    const h = holderOf();
    const engine = engineWith([h]);
    record(engine, [['Environment']], sentWith('K3'));
    expect(await sentOver(engine as never, h, ID)).toBe(true);
    expect(macCalls).toHaveLength(1);
    expect(macCalls[0]).toMatchObject({
      attribute: 'SecretAccessKey',
      value: 'K3',
      op: { logicalId: 'Key', physicalId: 'AKIAOLD', newCredentialMacBinding: { logicalId: 'Key' } },
    });
  });

  it('a write that re-sends the held credential proves nothing', async () => {
    const h = holderOf();
    const engine = engineWith([h]);
    record(engine, [['Environment']], sentWith('K2'));
    expect(await sentOver(engine as never, h, ID)).toBe(false);
  });

  it('a value absent at the written position proves the holder off, with no KMS call', async () => {
    const h = holderOf();
    const engine = engineWith([h]);
    record(engine, [['Environment']], sentWith(undefined));
    expect(await sentOver(engine as never, h, ID)).toBe(true);
    expect(macCalls).toEqual([]);
  });

  it.each([
    ['a failed MAC', 'ERR'],
    ['a non-string value', 7],
    ['an empty value', ''],
  ])('%s proves nothing', async (_label, value) => {
    const h = holderOf();
    const engine = engineWith([h]);
    record(engine, [['Environment']], sentWith(value));
    expect(await sentOver(engine as never, h, ID)).toBe(false);
  });

  it('a holder with no position is never proven by a write', async () => {
    const h = holderOf({ path: undefined });
    const engine = engineWith([h]);
    record(engine, [['Environment']], sentWith('K3'));
    expect(await sentOver(engine as never, h, ID)).toBe(false);
    expect(macCalls).toEqual([]);
  });

  it('requires the same physical id and resource type', async () => {
    const other = holderOf({ physicalId: 'fn-2' });
    const project = holderOf({ resourceType: 'AWS::CodeBuild::Project' });
    const engine = engineWith([other, project]);
    record(engine, [['Environment']], sentWith('K3'));
    expect(await sentOver(engine as never, other, { ...ID, physicalId: 'fn-2' })).toBe(false);
    expect(
      await sentOver(engine as never, project, { ...ID, resourceType: 'AWS::CodeBuild::Project' })
    ).toBe(false);
  });

  it('takes no MAC for a holder of another type on the same id', () => {
    const engine = engineWith([holderOf({ resourceType: 'AWS::CodeBuild::Project' })]);
    record(engine, [['Environment']], sentWith('K3'));
    expect(macCalls).toEqual([]);
  });

  it('a position is proven only by a write at it or an ancestor', async () => {
    const at = holderOf();
    const sibling = holderOf({ path: ['Environment', 'Variables', 'U'] });
    const engine = engineWith([at, sibling]);
    record(engine, [['Environment', 'Variables', 'K']], sentWith('K3'));
    expect(await sentOver(engine as never, at, ID)).toBe(true);
    expect(await sentOver(engine as never, sibling, ID)).toBe(false);
  });

  it('an absent declaration proves nothing, and builds no ledger', async () => {
    const h = holderOf();
    const engine = engineWith([h]);
    record(engine, undefined, sentWith('K3'));
    expect(await sentOver(engine as never, h, ID)).toBe(false);
    expect(engine.replacementRun.completedSends).toBeUndefined();
  });

  it('records nothing, and calls no KMS, on a deploy with no held entry', () => {
    const engine = engineWith([holderOf()], { held: false });
    record(engine, [['Environment']], sentWith('K3'));
    expect(engine.replacementRun.completedSends).toBeUndefined();
    expect(macCalls).toEqual([]);
  });

  it('never accepts a nested stack row as a proof', async () => {
    const h = holderOf({ resourceType: 'AWS::CloudFormation::Stack' });
    const engine = engineWith([h]);
    record(engine, [['Environment']], sentWith('K3'), {}, 'AWS::CloudFormation::Stack');
    expect(
      await sentOver(engine as never, h, { ...ID, resourceType: 'AWS::CloudFormation::Stack' })
    ).toBe(false);
  });

  it.each([
    ['a key the provider kept (NoEcho MAC kept)', { kept: new Set(['Environment']) }, undefined],
    ['a #8832 approved unsent key', {}, new Set(['Environment'])],
  ])('subtracts %s', async (_label, options, approved) => {
    const h = holderOf();
    const engine = engineWith([h], options);
    if (approved !== undefined) {
      recordUnsentCredentialUpdates(engine as never, 'S', new Map([['Fn', approved]]));
    }
    record(engine, [['Environment']], sentWith('K3'));
    expect(await sentOver(engine as never, h, ID)).toBe(false);
  });

  it.each([
    ['a key left unsettled', { leftUnsettled: ['Environment'] }],
    ['a withheld path', { withheld: [{ path: 'Environment.Variables', reason: 'r' }] }],
  ])('subtracts %s (from the result)', async (_label, result) => {
    const h = holderOf();
    const engine = engineWith([h]);
    record(engine, [['Environment']], sentWith('K3'), result);
    expect(await sentOver(engine as never, h, ID)).toBe(false);
  });
});
