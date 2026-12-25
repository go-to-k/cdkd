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
    expect(moved.name('Env', 'v')).toBe(true);
    expect(moved.name('Env', 'C')).toBe(true);
    expect(moved.name('Env', 'b')).toBe(false);
    expect(moved.name('Env', '***')).toBe(false);
    expect(moved.name('Other', 'v')).toBe(false);
  });

  it('withholds only copies while the member stands at its place', () => {
    const moved = testOf({ Env: { A: '***' }, Pin: '***' }, { Env: { A: 'secret' }, Pin: 'q7Z' });
    expect(moved.name('Env', 'new')).toBe(false);
    expect(moved.name('Other', 'x-secret-y')).toBe(true);
    expect(moved.name('Other', 'q7Z')).toBe(true);
    expect(moved.name('Other', 'x-q7Z')).toBe(false);
  });

  it('takes a public name for no secret, though a masked member has the same value', () => {
    const publicTokens = new Set(['us-east-1']);
    const live = { A: 'us-east-1', B: 'us-east-1', C: 'q7Z' };
    const moved = testOf({ A: '***' }, live, { publicTokens });
    expect(moved.value(['B'], 'us-east-1')).toBe(false);
    expect(moved.name('A', 'us-east-1-x')).toBe(false);
    const resolved = testOf({ A: REF }, live, { publicTokens, resolved: { A: 'us-east-1' } });
    expect(resolved.value(['B'], 'us-east-1')).toBe(false);
    expect(testOf({ A: '***' }, live).value(['B'], 'us-east-1')).toBe(true);
  });

  it('takes an empty, null or public text for no secret', () => {
    for (const held of ['', null, 'b', {}]) {
      const moved = testOf({ Env: { A: '***', B: 'b' } }, { Env: { A: held, C: 'v' } });
      expect(moved.name('Env', 'v'), JSON.stringify(held)).toBe(true);
    }
  });

  it('knows a masked number, and a member AWS still masks', () => {
    expect(testOf({ E: { A: '***' } }, { E: { A: 80514 } }).name('E', 'n-80514')).toBe(true);
    expect(testOf({ E: { A: '***' } }, { E: { A: '***' } }).name('E', 'v')).toBe(false);
  });

  it('says nothing of a property AWS did not return, or of a path it never returns', () => {
    expect(testOf({ Env: { A: '***' } }, {}).name('Env', 'v')).toBe(false);
    const baseline = { Env: { A: '***' } };
    const live = { Env: { C: 'v' } };
    expect(testOf(baseline, live, { neverRead: [['Env', 'A']] }).name('Env', 'v')).toBe(false);
    expect(testOf(baseline, live, { neverRead: [['Env', 'B']] }).name('Env', 'v')).toBe(true);
  });

  it('looks for the resolved value of a reference, also a short one that moved', () => {
    const baseline = { Env: { A: REF } };
    const resolved = { Env: { A: 'q7Z' } };
    expect(testOf(baseline, { Env: { B: 'w q7Z' } }, { resolved }).name('Env', 'w q7Z')).toBe(true);
    expect(testOf(baseline, { Env: { A: 'q7Z' } }, { resolved }).name('Env', 'new')).toBe(false);
  });

  it('finds the value of a reference where no other pass looks', () => {
    const moved = testOf({ Env: { A: REF, B: 'b' } }, { Env: { A: 'secret', B: 'b' } });
    expect(moved.value(['Env', 'C'], 'secret')).toBe(true);
    expect(moved.name('Env', 'x-secret')).toBe(true);
    // A longer text is masked at the value alone.
    expect(moved.value(['Env', 'C'], 'x-secret')).toBe(false);
    expect(moved.value(['Env', 'A'], 'secret')).toBe(false);
    expect(moved.value(['Env', 'C'], REF)).toBe(false);
  });

  it('withholds a new text once the place of a reference is empty', () => {
    expect(testOf({ Env: { A: REF } }, { Env: { C: 'old' } }).value(['Env', 'C'], 'old')).toBe(true);
    // An object there is no value that left.
    expect(testOf({ Env: { A: REF } }, { Env: { A: {}, C: 'v' } }).value(['Env', 'C'], 'v')).toBe(
      false
    );
  });

  it('leaves a property to the pass that finds its secrets by their place', () => {
    const moved = testOf({ D: { A: '***' } }, { D: { B: 'v' } }, { placed: new Set(['D']) });
    expect(moved.name('D', 'v')).toBe(false);
  });

  it('takes a mask AWS returns for no new text', () => {
    expect(testOf({ Env: { A: REF } }, { Env: { B: '***' } }).value(['Env', 'B'], '***')).toBe(false);
  });

  describe('in a list', () => {
    it('pairs only an item of the same members, so it learns the right value', () => {
      const added = { L: [{ S: 'x', T: 't' }, { S: 'q7Z' }] };
      expect(testOf({ L: [{ S: '***' }] }, added).value(['M'], 'q7Z')).toBe(true);
      expect(testOf({ L: [['***']] }, { L: [['x', 't'], ['q7Z']] }).value(['M'], 'q7Z')).toBe(true);
    });

    it('takes an unchanged public item for no secret', () => {
      const baseline = { L: [{ S: 'b' }, { S: '***' }] };
      expect(testOf(baseline, { L: [{ S: 'b' }, { S: 'v' }] }).name('L', 'new')).toBe(false);
    });

    it('finds the item after a reorder, and after an edit beside the secret', () => {
      const baseline = { L: [{ N: 'a' }, { N: 'b', S: '***' }] };
      expect(testOf(baseline, { L: [{ N: 'b', S: 'v' }, { N: 'a' }] }).name('L', 'new')).toBe(false);
      expect(testOf(baseline, { L: [{ N: 'a' }, { N: 'new', S: 'v' }] }).name('L', 'new')).toBe(
        false
      );
      expect(testOf(baseline, { L: [{ N: 'a' }, { N: 'b', T: 'v' }] }).name('L', 'v')).toBe(true);
    });

    it('counts a public item the snapshot masks as public', () => {
      const properties = { L: ['***', 'b'], M: 'm' };
      const baseline = { L: ['***', '***'], M: 'm' };
      expect(testOf(baseline, { L: ['v', 'b'] }, { properties }).name('L', 'new')).toBe(false);
      expect(testOf(baseline, { L: ['b'] }, { properties }).name('L', 'v')).toBe(true);
    });

    it('sees that one of two secrets is gone', () => {
      expect(testOf({ L: ['***', '***'] }, { L: ['v'] }).name('L', 'w')).toBe(true);
      expect(testOf({ L: ['***', '***'] }, { L: ['v', 'u'] }).name('L', 'w')).toBe(false);
      expect(testOf({ L: ['***'] }, { L: 'v' }).name('L', 'v')).toBe(true);
    });
  });
});

describe('withMovedSecretsMasked', () => {
  const baseline = { Env: { A: '***', B: 'b' } };
  const masked = (live: Bag, own: Bag = baseline) => {
    const paths: (string | number)[][] = [];
    return {
      bag: withMovedSecretsMasked(live, testOf(own, live), (path) => paths.push(path)),
      paths,
    };
  };

  it('masks a text at its place, and the object around a key name', () => {
    const own = { Env: { ...baseline.Env, List: [{ B: 'b' }] } };
    expect(masked({ Env: { B: 'b', List: [{ B: 'v' }] } }, own)).toEqual({
      bag: { Env: { B: 'b', List: [{ B: '***' }] } },
      paths: [['Env', 'List', 0, 'B']],
    });
    expect(masked({ Env: { B: 'b', v: 'b' } })).toEqual({ bag: { Env: '***' }, paths: [['Env']] });
  });

  it('returns the bag itself where nothing moved, and keeps the secret at its place', () => {
    const live = { Env: { A: 'v', B: 'b' } };
    expect(masked(live)).toEqual({ bag: live, paths: [] });
    expect(masked(live).bag).toBe(live);
  });
});
