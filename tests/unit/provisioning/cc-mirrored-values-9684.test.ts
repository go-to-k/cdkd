import { describe, expect, it, vi } from 'vite-plus/test';
import { MIRRORED_TOP_LEVEL_VALUES } from '../../../src/provisioning/mirrored-values.js';
import { MIRRORED_VALUE_WINNER } from '../../../src/provisioning/cc-mirrored-values.js';
import { withCcReadBackExclusiveKeyRemovals } from '../../../src/provisioning/cc-read-back-exclusive-keys.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * AWS reads one value back under two properties, and Cloud Control applies a patch to that read. An
 * update that writes one spelling must take the old value away from the other, or AWS may keep it.
 */

type Bag = Record<string, unknown>;
const ROWS = Object.entries(MIRRORED_TOP_LEVEL_VALUES).flatMap(([type, parents]) =>
  Object.entries(parents).flatMap(([parent, members]) =>
    Object.entries(members).map(([member, source]) => ({ type, parent, member, source }))
  )
);

describe.each(ROWS.map((row) => [`${row.type} ${row.source} ~ ${row.parent}.${row.member}`, row] as const))('%s', (_name, { type, parent, member, source }) => {
  const live: Bag = { [source]: 'old', [parent]: { Kept: 'k', [member]: 'old' } };
  const set = (path: string, value: unknown = 'new'): JsonPatchOp => ({ op: 'replace', path, value });
  const run = async (patch: JsonPatchOp[], desired: Bag, model: Bag | 'unread' = live) => {
    const read = vi.fn(async () => (model === 'unread' ? undefined : model));
    const out = await withCcReadBackExclusiveKeyRemovals(type, patch, desired, read);
    return { added: out.slice(patch.length), same: out === patch, reads: read.mock.calls.length };
  };
  const top: Bag = { [source]: 'new', [parent]: { Kept: 'k' } };
  const nested: Bag = { [parent]: { Kept: 'k', [member]: 'new' } };
  const copy = `/${parent}/${member}`;
  const topWins = MIRRORED_VALUE_WINNER[type] === 'top';
  const [desired, writes, stale] = topWins
    ? [nested, [[set(copy)], [set(`/${parent}`, nested[parent])]], `/${source}`]
    : [top, [[set(`/${source}`)]], copy];

  it('takes the old value away from the spelling AWS prefers', async () => {
    for (const patch of writes) {
      expect((await run(patch, desired)).added).toEqual([{ op: 'remove', path: stale }]);
    }
  });

  it('leaves a model that lacks the old value, or could not be read', async () => {
    const lacks = topWins ? { [parent]: { [member]: 'old' } } : { [source]: 'old' };
    const same = { [source]: 'new', [parent]: { [member]: 'new' } };
    for (const model of [lacks, same, 'unread'] as const) {
      expect((await run(writes[0]!, desired, model)).added).toEqual([]);
    }
  });

  it('refuses to send where the model must be read and cannot be', async () => {
    const read = vi.fn(async () => {
      throw new Error('unread');
    });
    await expect(
      withCcReadBackExclusiveKeyRemovals(type, writes[0]!, desired, read)
    ).rejects.toThrow('unread');
    // The value did not change, so an update of another member goes out as before.
    expect(
      await withCcReadBackExclusiveKeyRemovals(type, writes[0]!, desired, read, undefined, desired)
    ).toEqual(writes[0]);
    const stopped = async () => {
      throw new InterruptedWaitError('stopped');
    };
    await expect(
      withCcReadBackExclusiveKeyRemovals(type, writes[0]!, desired, stopped, undefined, desired)
    ).rejects.toThrow('stopped');
  });

  it.runIf(topWins)('a revert removes a top-level value only the live model holds', async () => {
    const revert = (keys: string[]) =>
      withCcReadBackExclusiveKeyRemovals(
        type,
        writes[1]!,
        { ...nested, [source]: 'by hand' },
        async () => ({ [source]: 'by hand', [parent]: { [member]: 'by hand' } }),
        { desiredFromAwsReadback: true, declaredSetProperties: new Set(keys) }
      );
    expect(await revert([parent])).toEqual([...writes[1]!, { op: 'remove', path: stale }]);
    expect(await revert([parent, source])).toEqual(writes[1]);
  });

  it('reads nothing where AWS takes the written value, or the patch leaves the pair alone', async () => {
    const both = { [source]: 'new', [parent]: { [member]: 'new' } };
    const removal: JsonPatchOp = { op: 'remove', path: stale };
    for (const [patch, wanted] of [
      [topWins ? [set(`/${source}`)] : [set(copy)], topWins ? top : nested],
      [[...writes[0]!, removal], desired],
      ...(topWins
        ? []
        : [[[set(`/${source}`), { op: 'remove', path: `/${parent}` }], { [source]: 'new' }]]),
      [[set(`/${source}`), set(copy)], both],
      [[set('/Other')], desired],
      [[{ op: 'remove', path: `/${source}` }], { [parent]: { Kept: 'k' } }],
    ] as [JsonPatchOp[], Bag][]) {
      expect(await run(patch, wanted)).toEqual({ added: [], same: true, reads: 0 });
    }
  });
});

it('the spelling AWS takes is the one measured, for every mirrored type', () => {
  expect(MIRRORED_VALUE_WINNER).toEqual({
    'AWS::Cognito::UserPool': 'member',
    'AWS::DMS::Endpoint': 'top',
  });
  expect(Object.keys(MIRRORED_VALUE_WINNER).sort()).toEqual(Object.keys(MIRRORED_TOP_LEVEL_VALUES).sort());
});
