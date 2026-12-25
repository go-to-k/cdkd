import { describe, it, expect } from 'vite-plus/test';
import { previousAsSent } from '../../../src/deployment/resent-updates.js';

const previous = (recorded: unknown, attempted: unknown, desired: unknown): unknown =>
  previousAsSent(
    { P: recorded },
    { P: desired },
    { attempted: attempted === undefined ? {} : { P: attempted }, keys: new Set(['P']) }
  )['P'];

describe('what an earlier failed update may have left, as the previous side (go-to-k/cdkd#9326)', () => {
  it('is what that update sent where the template is back at the record', () => {
    expect(previous(1, 2, 1)).toBe(2);
    expect(previous(['a'], ['a', 'b'], ['a'])).toEqual(['a', 'b']);
    expect(previous('x', undefined, 'x')).toBeUndefined();
  });

  it.each<[string, unknown, unknown, unknown, unknown]>([
    ['a scalar', 1, 2, 3, 1],
    ['a member only the failed update had', ['u1'], ['u1', 'u2'], ['u1', 'u3'], ['u1', 'u2']],
    ['a member the template now declares', ['u1'], ['u1', 'u2'], ['u2'], ['u1']],
    ['a list the record lacks', undefined, ['u2'], ['u3'], ['u2']],
    [
      'an entry known by its key',
      [{ Key: 'a', Value: '1' }],
      [{ Key: 'a', Value: '2' }, { Key: 'b', Value: '1' }],
      [{ Key: 'a', Value: '3' }],
      [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '1' }],
    ],
    [
      'a rule with no key',
      [{ CidrIp: '10.0.0.0/8' }],
      [{ CidrIp: '0.0.0.0/0' }],
      [{ CidrIp: '10.1.0.0/16' }],
      [{ CidrIp: '10.0.0.0/8' }, { CidrIp: '0.0.0.0/0' }],
    ],
    ['a map', { a: 1 }, { a: 2, b: 1, c: 1 }, { a: 3, c: 2 }, { a: 1, b: 1 }],
    ['another shape', 'x', ['y'], 'z', 'x'],
  ])('on a third template, keeps the record and adds what only it had: %s', (_why, recorded, attempted, desired, expected) => {
    expect(previous(recorded, attempted, desired)).toEqual(expected);
  });

  it('changes nothing without a failed update', () => {
    const bag = { P: 1 };
    expect(previousAsSent(bag, { P: 1 }, undefined)).toBe(bag);
  });
});
