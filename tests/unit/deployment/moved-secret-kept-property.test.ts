import { describe, expect, it } from 'vite-plus/test';
import { maskOffTemplateEchoes } from '../../../src/deployment/secret-redaction/off-template-echo.js';

type Bag = Record<string, unknown>;

/** A re-read of a property in which the masked `T` left its place. */
const reread = (properties: Bag, snapshot: Bag | undefined, live: Bag, more: Bag = {}) => {
  const { maskedLeaves, ...input } = more;
  const { bag, leaves, kept } = maskOffTemplateEchoes({
    bag: live,
    readback: live,
    properties,
    moved: { snapshot, neverRead: [], maskedLeaves },
    ...input,
  });
  return { bag, leaves, kept };
};

describe('a property left as recorded', () => {
  const live = { Own: { Z: 'moved', L: [{ N: 'b', X: 'echo' }, { N: 'a' }] }, M: 'new' };
  const snapshot = { Own: { T: '***', L: [{ N: 'a' }, { N: 'b', X: '***' }] }, M: 'm' };

  it('takes the snapshot with its own list order, and the others as read', () => {
    const properties = { Own: { T: '***' }, M: 'm' };
    const previous = [['Own', 'L', 0, 'X']];
    const maskedLeaves = [['Own', 'L', 1, 'X'], ['M', 'gone']];
    expect(reread(properties, snapshot, live, { previous, maskedLeaves })).toEqual({
      // The names in the list are no declared texts, so they are masked as in a first snapshot.
      bag: { Own: { T: '***', L: [{ N: '***' }, { N: '***', X: '***' }] }, M: 'new' },
      leaves: [['Own', 'L', 0, 'N'], ['Own', 'L', 1, 'N'], ['Own', 'L', 1, 'X']],
      kept: ['Own'],
    });
  });

  it('masks what AWS returned for a function that no deploy resolved, and keeps no such function', () => {
    const url = { 'Fn::Join': ['', ['db://', '***', '@h']] };
    const properties = { Url: url, L: [{ N: 'a', Url: url }] };
    const read = { Url: 'db://the-secret@h', L: [{ N: 'a', Url: 'db://the-secret@h' }] };
    expect(reread(properties, undefined, read)).toMatchObject({
      bag: { Url: '***', L: [{ N: 'a', Url: '***' }] },
      kept: [],
    });
  });

  it('takes the template where there is no snapshot, and nothing where neither has it', () => {
    const properties = { Own: { T: '***' }, M: 'm' };
    expect(reread(properties, undefined, live).bag).toEqual({ Own: { T: '***' }, M: 'new' });
    const copied = { Own: { T: 'the-secret' }, D: 'is the-secret', M: 'm' };
    expect(reread(properties, undefined, copied)).toMatchObject({ bag: { M: 'm' } });
    expect(JSON.stringify(reread(properties, undefined, copied).bag['D'] ?? '')).not.toContain(
      'the-secret'
    );
  });

  it('takes the template of an import, as an older snapshot may hold a new secret in clear', () => {
    const properties = { Own: { T: '***', New: '***' } };
    const older = { Own: { T: '***', New: 'in-clear', L: [{ N: 'a' }, { N: 'b', X: '***' }] } };
    const prior = [{ properties: { Own: { T: '***', New: 'in-clear' } }, observedProperties: older }];
    const maskedLeaves = [['Own', 'L', 1, 'X']];
    const { bag, leaves } = reread(properties, older, live, { unsent: true, prior, maskedLeaves });
    expect(bag['Own']).toEqual(properties.Own);
    expect(leaves.filter((at) => at.includes(1))).toEqual([]);
  });
});
