/**
 * go-to-k/cdkd#8841: what a completed in-place update declared it wrote whole, which proves a held
 * credential copy's holder off it. An undeclared write proves nothing, and every key a provider or
 * cdkd left unsent is subtracted.
 */
import { describe, it, expect } from 'vite-plus/test';
import { recordCompletedSend, sentOver } from '../../../src/deployment/deploy-engine/credential-sends.js';
import { recordUnsentCredentialUpdates } from '../../../src/deployment/create-only-credential-reads.js';

const HELD = {
  logicalId: 'Key',
  supersededAt: 1,
  state: { resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAOLD', properties: {} },
  heldForCredentialReaders: { macs: {}, holders: [] },
};

const engineWith = (kept?: Set<string>, held = true) => ({
  replacementRun: {
    completedSends: undefined as Map<string, unknown> | undefined,
    supersededHost: { supersededResources: held ? [HELD] : [] },
  },
  noEchoRun: { noEchoMacKept: new Map(kept === undefined ? [] : [['Param', kept]]) },
});

const record = (
  engine: ReturnType<typeof engineWith>,
  wrote: string[][] | undefined,
  extra: Record<string, unknown> = {},
  resourceType = 'AWS::SSM::Parameter'
): void =>
  recordCompletedSend(engine as never, 'S', 'Param', resourceType, '/app/k', {
    ...(wrote !== undefined && { wroteWholeValuesAt: wrote }),
    ...extra,
  });

const holder = (over: Record<string, unknown> = {}) => ({
  logicalId: 'Param',
  physicalId: '/app/k',
  properties: ['Value'],
  ...over,
});

describe('the completed-send ledger (#8841)', () => {
  it('proves a holder whose every property the write declared written whole, on the same physical id only', () => {
    const engine = engineWith();
    record(engine, [['Value'], ['Tier']]);
    expect(sentOver(engine as never, holder())).toBe(true);
    expect(sentOver(engine as never, holder({ physicalId: '/app/other' }))).toBe(false);
    expect(sentOver(engine as never, holder({ properties: ['Value', 'Description'] }))).toBe(false);
    expect(sentOver(engine as never, holder({ logicalId: 'Other' }))).toBe(false);
  });

  it('an absent declaration proves nothing (unknown is no proof)', () => {
    const engine = engineWith();
    record(engine, undefined, { sentTopLevelKeys: ['Value'] });
    expect(sentOver(engine as never, holder())).toBe(false);
    expect(engine.replacementRun.completedSends).toBeUndefined();
  });

  it('records nothing, and builds no map, on a deploy with no held entry', () => {
    const engine = engineWith(undefined, false);
    record(engine, [['Value']]);
    expect(engine.replacementRun.completedSends).toBeUndefined();
  });

  it('never accepts a nested stack row as a proof', () => {
    const engine = engineWith();
    record(engine, [['Value']], {}, 'AWS::CloudFormation::Stack');
    expect(sentOver(engine as never, holder())).toBe(false);
  });

  it('never proves a holder with no keys or no physical id', () => {
    const engine = engineWith();
    record(engine, [['Value']]);
    expect(sentOver(engine as never, holder({ properties: [] }))).toBe(false);
    expect(sentOver(engine as never, holder({ properties: undefined }))).toBe(false);
    expect(sentOver(engine as never, holder({ physicalId: undefined }))).toBe(false);
  });

  it('a recorded position is proven only by a write at it or an ancestor', () => {
    const engine = engineWith();
    record(engine, [['Variables', 'T']]);
    const at = (path: string[]) => holder({ path, properties: ['Variables'] });
    expect(sentOver(engine as never, at(['Variables', 'T']))).toBe(true);
    expect(sentOver(engine as never, at(['Variables', 'T', 'Inner']))).toBe(true);
    expect(sentOver(engine as never, at(['Variables', 'U']))).toBe(false);
    // A write under one member never proves the whole property.
    expect(sentOver(engine as never, holder({ properties: ['Variables'] }))).toBe(false);
  });

  it.each([
    ['a key the provider kept (NoEcho MAC kept)', engineWith(new Set(['Value'])), undefined],
    ['a #8832 approved unsent key', engineWith(), new Set(['Value'])],
  ])('subtracts %s', (_label, engine, approved) => {
    if (approved !== undefined) recordUnsentCredentialUpdates(engine, 'S', new Map([['Param', approved]]));
    record(engine, [['Value'], ['Tier']]);
    expect(sentOver(engine as never, holder())).toBe(false);
    expect(sentOver(engine as never, holder({ properties: ['Tier'] }))).toBe(true);
  });

  it.each([
    ['a key left unsettled', { leftUnsettled: ['Value'] }],
    ['a withheld path', { withheld: [{ path: 'Value.Inner', reason: 'r' }] }],
  ])('subtracts %s (from the result)', (_label, result) => {
    const engine = engineWith();
    record(engine, [['Value'], ['Tier']], result);
    expect(sentOver(engine as never, holder())).toBe(false);
    expect(sentOver(engine as never, holder({ properties: ['Tier'] }))).toBe(true);
  });
});
