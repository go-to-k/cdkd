/**
 * go-to-k/cdkd#8841: what a completed in-place update sent, which proves a held credential copy's
 * holder off it. Every key a provider or cdkd left unsent is subtracted.
 */
import { describe, it, expect } from 'vite-plus/test';
import { recordCompletedSend, sentAll } from '../../../src/deployment/deploy-engine/credential-sends.js';
import { recordUnsentCredentialUpdates } from '../../../src/deployment/create-only-credential-reads.js';

const engineWith = (kept?: Set<string>) => ({
  replacementRun: { completedSends: new Map() },
  noEchoRun: { noEchoMacKept: new Map(kept === undefined ? [] : [['Param', kept]]) },
});

describe('the completed-send ledger (#8841)', () => {
  it('proves a holder whose every key the write sent, on the same physical id only', () => {
    const engine = engineWith();
    recordCompletedSend(engine as never, 'S', 'Param', '/app/k', new Set(['Value', 'Tier']), undefined);
    expect(sentAll(engine as never, 'Param', '/app/k', ['Value'])).toBe(true);
    expect(sentAll(engine as never, 'Param', '/app/other', ['Value'])).toBe(false);
    expect(sentAll(engine as never, 'Param', '/app/k', ['Value', 'Description'])).toBe(false);
    expect(sentAll(engine as never, 'Other', '/app/k', ['Value'])).toBe(false);
  });

  it('never proves a holder with no keys or no physical id', () => {
    const engine = engineWith();
    recordCompletedSend(engine as never, 'S', 'Param', '/app/k', new Set(['Value']), undefined);
    expect(sentAll(engine as never, 'Param', '/app/k', [])).toBe(false);
    expect(sentAll(engine as never, 'Param', '/app/k', undefined)).toBe(false);
    expect(sentAll(engine as never, 'Param', undefined, ['Value'])).toBe(false);
  });

  it.each([
    ['a key the provider kept (NoEcho MAC kept)', engineWith(new Set(['Value'])), undefined, undefined],
    ['an unchanged write-only secret path', engineWith(), new Set(['Value.Inner']), undefined],
    ['a #8832 approved unsent key', engineWith(), undefined, new Set(['Value'])],
  ])('subtracts %s', (_label, engine, writeOnly, approved) => {
    if (approved !== undefined) recordUnsentCredentialUpdates(engine, 'S', new Map([['Param', approved]]));
    recordCompletedSend(engine as never, 'S', 'Param', '/app/k', new Set(['Value', 'Tier']), writeOnly);
    expect(sentAll(engine as never, 'Param', '/app/k', ['Value'])).toBe(false);
    expect(sentAll(engine as never, 'Param', '/app/k', ['Tier'])).toBe(true);
  });

  it.each([
    ['a key the provider did not write', { sentTopLevelKeys: ['Tier'] }],
    ['a key left unsettled', { leftUnsettled: ['Value'] }],
    ['a withheld path', { withheld: [{ path: 'Value.Inner', reason: 'r' }] }],
  ])('subtracts %s (from the result)', (_label, result) => {
    const engine = engineWith();
    recordCompletedSend(engine as never, 'S', 'Param', '/app/k', new Set(['Value', 'Tier']), undefined, result);
    expect(sentAll(engine as never, 'Param', '/app/k', ['Value'])).toBe(false);
    expect(sentAll(engine as never, 'Param', '/app/k', ['Tier'])).toBe(true);
  });
});
