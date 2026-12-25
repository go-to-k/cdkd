import { describe, expect, it } from 'vite-plus/test';
import {
  movedSecretTest,
  withMovedSecretsMasked,
  type MovedSecretRecord,
} from '../../../src/deployment/secret-redaction/moved-secret.js';
import { secretReferenceTest } from '../../../src/deployment/secret-redaction/off-template-echo.js';

type Bag = Record<string, unknown>;
const REF = '{{resolve:secretsmanager:app:SecretString:k}}';
const testOf = (baseline: Bag, live: Bag, more: Partial<MovedSecretRecord> = {}) =>
  movedSecretTest({ baseline, properties: baseline, ...more }, live, secretReferenceTest());

describe('movedSecretTest', () => {
  it('withholds every new text of a property whose masked member is gone', () => {
    const moved = testOf({ Env: { A: '***', B: 'b' }, Other: 'o' }, { Env: { C: 'v', B: 'b' } });
    expect(moved.text('Env', 'v')).toBe(true);
    expect(moved.text('Env', 'C')).toBe(true);
    expect(moved.text('Env', 'b')).toBe(false);
    expect(moved.text('Env', '***')).toBe(false);
    expect(moved.text('Other', 'v')).toBe(false);
  });

  it('withholds only copies while the member stands at its place', () => {
    const moved = testOf({ Env: { A: '***' }, Pin: '***' }, { Env: { A: 'secret' }, Pin: 'q7Z' });
    expect(moved.text('Env', 'new')).toBe(false);
    expect(moved.text('Other', 'x-secret-y')).toBe(true);
    expect(moved.text('Other', 'q7Z')).toBe(true);
    expect(moved.text('Other', 'x-q7Z')).toBe(false);
  });

  it('takes an empty, null or public text for no secret', () => {
    for (const held of ['', null, 'b', {}]) {
      const moved = testOf({ Env: { A: '***', B: 'b' } }, { Env: { A: held, C: 'v' } });
      expect(moved.text('Env', 'v'), JSON.stringify(held)).toBe(true);
    }
  });

  it('knows a masked number, and a member AWS still masks', () => {
    expect(testOf({ E: { A: '***' } }, { E: { A: 80514 } }).text('E', 'n-80514')).toBe(true);
    expect(testOf({ E: { A: '***' } }, { E: { A: '***' } }).text('E', 'v')).toBe(false);
  });

  it('says nothing of a property AWS did not return, or of a path it never returns', () => {
    expect(testOf({ Env: { A: '***' } }, {}).text('Env', 'v')).toBe(false);
    const baseline = { Env: { A: '***' } };
    const live = { Env: { C: 'v' } };
    expect(testOf(baseline, live, { neverRead: [['Env', 'A']] }).text('Env', 'v')).toBe(false);
    expect(testOf(baseline, live, { neverRead: [['Env', 'B']] }).text('Env', 'v')).toBe(true);
  });

  it('looks for the resolved value of a reference, also a short one that moved', () => {
    const baseline = { Env: { A: REF } };
    const resolved = { Env: { A: 'q7Z' } };
    expect(testOf(baseline, { Env: { B: 'w q7Z' } }, { resolved }).text('Env', 'w q7Z')).toBe(true);
    expect(testOf(baseline, { Env: { A: 'q7Z' } }, { resolved }).text('Env', 'new')).toBe(false);
  });

  it('leaves a property to the pass that finds its secrets by their place', () => {
    const moved = testOf({ D: { A: '***' } }, { D: { B: 'v' } }, { placed: new Set(['D']) });
    expect(moved.text('D', 'v')).toBe(false);
  });

  describe('in a list', () => {
    it('finds the item after a reorder, and after an edit beside the secret', () => {
      const baseline = { L: [{ N: 'a' }, { N: 'b', S: '***' }] };
      expect(testOf(baseline, { L: [{ N: 'b', S: 'v' }, { N: 'a' }] }).text('L', 'new')).toBe(false);
      expect(testOf(baseline, { L: [{ N: 'a' }, { N: 'new', S: 'v' }] }).text('L', 'new')).toBe(
        false
      );
      expect(testOf(baseline, { L: [{ N: 'a' }, { N: 'b', T: 'v' }] }).text('L', 'v')).toBe(true);
    });

    it('counts a public item the snapshot masks as public', () => {
      const properties = { L: ['***', 'b'], M: 'm' };
      const baseline = { L: ['***', '***'], M: 'm' };
      expect(testOf(baseline, { L: ['v', 'b'] }, { properties }).text('L', 'new')).toBe(false);
      expect(testOf(baseline, { L: ['b'] }, { properties }).text('L', 'v')).toBe(true);
    });

    it('sees that one of two secrets is gone', () => {
      expect(testOf({ L: ['***', '***'] }, { L: ['v'] }).text('L', 'w')).toBe(true);
      expect(testOf({ L: ['***', '***'] }, { L: ['v', 'u'] }).text('L', 'w')).toBe(false);
      expect(testOf({ L: ['***'] }, { L: 'v' }).text('L', 'v')).toBe(true);
    });
  });
});

describe('withMovedSecretsMasked', () => {
  const baseline = { Env: { A: '***', B: 'b' } };
  it('masks a text at its place, and the object around a key name', () => {
    const live = { Env: { B: 'b', List: [{ B: 'v' }] } };
    const own = { Env: { ...baseline.Env, List: [{ B: 'b' }] } };
    expect(withMovedSecretsMasked(live, testOf(own, live))).toEqual({
      bag: { Env: { B: 'b', List: [{ B: '***' }] } },
      paths: [['Env', 'List', 0, 'B']],
    });
    const named = { Env: { B: 'b', v: 'b' } };
    expect(withMovedSecretsMasked(named, testOf(baseline, named))).toEqual({
      bag: { Env: '***' },
      paths: [['Env']],
    });
  });

  it('returns the bag itself where nothing moved', () => {
    const live = { Env: { A: 'v', B: 'b' } };
    expect(withMovedSecretsMasked(live, testOf(baseline, live)).bag).toBe(live);
  });
});
