import { describe, expect, it } from 'vite-plus/test';
import {
  clearSecretsIn,
  movedSecretTest,
  propertiesWithMovedSecrets,
  listedSecretsIn,
  recordedProperty,
  type MovedSecretRecord,
} from '../../../src/deployment/secret-redaction/moved-secret.js';
import {
  maskOffTemplateEchoes,
  secretReferenceTest,
} from '../../../src/deployment/secret-redaction/off-template-echo.js';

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

  it.each<[string, boolean]>([
    [`{"S":[{"A":"${REF}"}]}`, false],
    [`{"S":[{"A":"${REF}"},{"A":"***"}]}`, true],
    [`{"S":[{"A":"${REF}"},{"A":"{{resolve:secretsmanager:other:SecretString:k}}"}]}`, true],
  ])('a document declared as one text, %s: withholds a new text in its list: %s', (declared, isWithheld) => {
    const baseline = { Doc: { S: [{ A: REF }] } };
    const live = { Doc: { S: [{ A: 'the-value' }, { A: 'by-hand' }] } };
    const resolved = { Doc: { S: [{ A: 'the-value' }] } };
    const moved = testOf(baseline, live, { properties: { Doc: declared }, resolved });
    expect(moved.value(['Doc', 'S', 1, 'A'], 'by-hand')).toBe(isWithheld);
    expect(moved.isLost('Doc')).toBe(false);
    expect(moved.value(['Doc', 'S', 1, 'A'], 'x-the-value')).toBe(true);
  });

  it('finds a known value that is no valid text', () => {
    const value = 'broken-\ud800-text';
    const moved = testOf({ Env: { A: REF } }, { Env: { A: value } }, { resolved: { Env: { A: value } } });
    expect(moved.value(['Env', 'B'], 'as-is')).toBe(false);
  });

  it('shows a text in a list that holds a common value of a reference there', () => {
    const live = { L: [{ Id: 'a', V: 'true' }, { Id: 'b', V: 'is true' }] };
    const resolved = { L: [{ Id: 'a', V: 'true' }] };
    const moved = testOf({ L: [{ Id: 'a', V: REF }] }, live, { resolved });
    expect(moved.value(['L', 1, 'V'], 'is true')).toBe(false);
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

  it('matches a path AWS never returns to each item of a list, and to all below it', () => {
    const baseline = { L: [{ C: { S: '***' }, T: 't' }] };
    const live = { L: [{ C: { D: 'd' }, T: 't' }] };
    for (const path of [['L', '*', 'C', 'S'], ['L', 'C', 'S'], ['L', '*', 'C'], ['L']]) {
      expect(testOf(baseline, live, { neverRead: [path] }).name('L', 'd'), String(path)).toBe(false);
    }
    for (const path of [['L', '*', 'C', 'T'], ['L', 'C', '*', 'S'], ['*', 'C', 'S'], []]) {
      expect(testOf(baseline, live, { neverRead: [path] }).name('L', 'd'), String(path)).toBe(true);
    }
  });

  it('takes a value many settings share for no copy, but misses it at its place', () => {
    for (const held of ['true', 'False', 80, '443']) {
      const moved = testOf({ Env: { A: '***' } }, { Env: { A: held }, Flag: held });
      expect(moved.value(['Flag'], held), String(held)).toBe(false);
    }
    const flag = testOf({ A: REF }, { A: 'true' }, { resolved: { A: 'true' } });
    expect(flag.value(['B'], 'true')).toBe(false);
    expect(testOf({ Env: { A: '***' } }, { Env: { B: 'true' } }).name('Env', 'true')).toBe(true);
    expect(testOf({ A: '***' }, { A: '8080' }).value(['B'], '8080')).toBe(true);
  });

  it('withholds a common value once it left its place', () => {
    for (const value of ['739', 'true']) {
      const resolved = { Env: { A: value } };
      const moved = testOf({ Env: { A: REF } }, { Env: { B: `w ${value}` } }, { resolved });
      expect(moved.name('Env', `k-${value}`), value).toBe(true);
      expect(moved.value(['Env', 'B'], `w ${value}`), value).toBe(true);
      expect(moved.name('Env', 'public'), value).toBe(false);
    }
  });

  it('withholds only the value of a resolved reference that left its place', () => {
    const baseline = { Env: { A: REF }, L: [{ S: REF }] };
    const resolved = { Env: { A: 'q7Z' }, L: [{ S: 'q7Z' }] };
    const moved = testOf(baseline, { Env: { B: 'x' }, L: [{ T: 't' }] }, { resolved });
    for (const key of ['Env', 'L']) {
      expect(moved.name(key, 'public')).toBe(false);
      expect(moved.name(key, 'w q7Z')).toBe(true);
      expect(moved.isLost(key)).toBe(false);
    }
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
      // The new name can be the secret, and what stands beside it a new text.
      expect(testOf(baseline, { L: [{ N: 'a' }, { N: 'new', S: 'v' }] }).name('L', 'new')).toBe(true);
      expect(testOf(baseline, { L: [{ N: 'a' }, { N: 'b', T: 'v' }] }).name('L', 'v')).toBe(true);
    });

    it('reads an item by its name, though another one could be it', () => {
      for (const id of ['Name', 'Key', 'Id']) {
        const baseline = { L: [{ [id]: 'a', S: 'b' }, { [id]: 'c', S: '***' }] };
        const live = { L: [{ [id]: 'a', S: 'new' }, { [id]: 'c', T: 1 }] };
        expect(testOf(baseline, live).isLost('L'), id).toBe(true);
      }
    });

    it('takes a public text for no secret after a reorder and an edit of each item', () => {
      const baseline = { L: [{ S: 'b', T: 1 }, { S: '***', T: 1 }] };
      const live = { L: [{ S: 'v', T: 2 }, { S: 'b', T: 2 }] };
      expect(testOf(baseline, live).isLost('L')).toBe(false);
      expect(testOf(baseline, live).value(['M'], 'v')).toBe(true);
    });

    it('learns each item that may be the secret, and masks only what AWS returned there', () => {
      const moved = testOf({ L: ['b', '***'] }, { L: ['new', 'b', 'v'] });
      expect(moved.value(['M'], 'v')).toBe(true);
      expect(listedSecretsIn({ L: ['new', 'b', 'v'] }, moved)).toEqual([['L', 0], ['L', 2]]);
      expect(listedSecretsIn({ L: ['b', '***'], M: 'v' }, moved)).toEqual([]);
      const known = testOf({ L: ['b', REF] }, { L: ['b', 'v'] });
      expect(listedSecretsIn({ L: ['b', 'v'] }, known)).toEqual([['L', 1]]);
    });

    it('knows a public member the snapshot masks beside a member AWS filled in', () => {
      const properties = { L: [{ S: 'b' }, { S: '***', P: 'p' }] };
      const baseline = { L: [{ S: '***', D: 1 }, { S: '***', P: '***', D: 1 }] };
      const live = { L: [{ S: 'b', D: 2 }, { S: 'v', P: 'p', D: 1 }] };
      expect(testOf(baseline, live, { properties }).isLost('L')).toBe(false);
      const same = { L: [{ S: '***', D: 1 }, { S: '***', D: 1 }] };
      const own = { L: [{ S: 'b' }, { S: '***' }] };
      const edited = { L: [{ S: 'b', D: 2 }, { S: 'v', D: 2 }] };
      expect(testOf(same, edited, { properties: own }).isLost('L')).toBe(false);
    });

    const masked = (live: Bag, properties: Bag, bag: Bag, proven: (string | number)[][] = []) =>
      testOf(properties, live).publicTextsMaskedIn(bag, proven);

    it('gives back a text the template declares there in clear', () => {
      const all = { L: ['***', '***'] };
      const own = { L: ['b', '***'] };
      expect(masked({ L: ['v', 'b'] }, own, all)).toEqual([{ coordinate: ['L', 1], value: 'b' }]);
      // One of the two may be the secret with the same value.
      expect(masked({ L: ['b', 'b'] }, own, all)).toEqual([]);
      // A bag in another order than AWS returned tells no place.
      expect(masked({ L: [{ P: 'q', S: 'b' }] }, { L: [{ S: 'b' }] }, { L: [{ P: 'p', S: '***' }] })).toEqual([]);
      expect(masked({ M: 'b' }, { M: 'b' }, { M: '***' })).toEqual([]);
    });

    it('gives back a text the snapshot holds only while nothing else in the list is new', () => {
      const properties = { L: [{ Id: 'a', S: '***' }] };
      const baseline = { L: [{ Id: 'a', S: '***' }, { Id: 'n', S: 'old' }] };
      const bag = { L: [{ Id: 'a', S: '***' }, { Id: 'n', S: '***' }] };
      const given = (a: unknown, n: string, proven: (string | number)[][] = []) => {
        const live = { L: [{ Id: 'a', S: a }, { Id: 'n', S: n }] };
        return testOf(baseline, live, { properties }).publicTextsMaskedIn(bag, proven);
      };
      const old = [{ coordinate: ['L', 1, 'S'], value: 'old' }];
      expect(given('v', 'old')).toEqual(old);
      expect(given('true', 'old')).toEqual(old);
      expect(given('old', 'v')).toEqual([{ coordinate: ['L', 0, 'S'], value: 'old' }]);
      expect(given('v', 'old', [['L', 1, 'S']])).toEqual([]);
      for (const [a, n] of [['v', 'new'], [undefined, 'old']] as const) {
        expect(given(a, n), `${a}, ${n}`).toEqual([]);
      }
    });

    it('is unsure of a list once anything else in it changed', () => {
      const baseline = { L: [{ Id: 'a', S: 'b', T: 5 }, { Id: 'c', S: '***', T: 5 }] };
      const isLost = (...items: unknown[]): boolean => testOf(baseline, { L: items }).isLost('L');
      const [a, c] = [baseline.L[0]!, { Id: 'c', S: 'v', T: 5 }];
      expect(isLost(a, c)).toBe(false);
      expect(isLost(c, a)).toBe(false);
      expect(isLost(a, { ...c, T: 9 })).toBe(false);
      expect(isLost({ ...a, S: 'v' }, { ...c, S: 'new' })).toBe(true);
      expect(isLost({ ...a, C: 'v' }, { ...c, S: 'new' })).toBe(true);
      expect(isLost(a, c, { Id: 'd', S: 'new', T: 5 })).toBe(true);
      expect(isLost(a, { ...c, Id: 'v' })).toBe(true);
      expect(isLost({ ...a, S: 'new' })).toBe(true);
      expect(isLost(c)).toBe(true);
    });

    it('drops the recorded place of a text it gives back, and keeps one it cannot prove public', () => {
      const saved = (properties: Bag, readback: Bag, bag: Bag, previous: (string | number)[][]) =>
        maskOffTemplateEchoes({
          bag,
          readback,
          properties,
          previous,
          moved: { snapshot: undefined, neverRead: [] },
        });
      const texts = { L: ['***', '***'] };
      const given = saved({ L: ['b', '***'] }, { L: ['b', 'v'] }, texts, [['L', 0]]);
      expect(given.bag).toEqual({ L: ['b', '***'] });
      expect(given.leaves).not.toContainEqual(['L', 0]);
      const own = { L: [{ Id: 'a', S: '***' }] };
      const live = { L: [{ Id: 'a', S: 'v' }, { Id: 'n', S: 'old' }] };
      const items = { L: [{ Id: 'a', S: '***' }, { Id: 'n', S: '***' }] };
      // An item the template does not declare may show the secret at its member.
      expect(saved(own, live, items, []).bag).toEqual({ L: [{ Id: 'a', S: '***' }, { Id: 'n', S: '***' }] });
    });

    it.each<[string, Bag, Bag, Partial<MovedSecretRecord>, string[], string[]]>([
      ['its secret removed', { L: [{ S: '***' }, { S: 'b' }] }, { L: [{ S: 'b' }] }, {}, ['L'], []],
      [
        'one of two equal texts new, without a snapshot',
        { L: [{ S: '***' }, { S: 'b', C: 'a' }, { C: 'a' }] },
        { L: [{ S: 'v' }, { S: 'b', C: 'a' }, { C: 'w' }] },
        { isTemplate: true },
        [],
        [],
      ],
      [
        'a member AWS added where another item declares it',
        { L: [{ S: '***' }, { S: 'b', C: 'a' }] },
        { L: [{ S: 'v', C: 'w' }, { S: 'b', C: 'a' }] },
        { isTemplate: true },
        [],
        [],
      ],
      [
        'a secret at a member AWS added to another item',
        { L: [{ S: '***' }, { C: 'a' }] },
        { L: [{ S: 'v' }, { C: 'a', S: 'w' }] },
        { isTemplate: true },
        [],
        ['L'],
      ],
      ...(
        [
          ['Added', true, true],
          ['TTL', true, true],
          ['s3BackupMode', true, true],
          ['S3Config', true, true],
          ['mode', false, true],
          ['max-size', false, true],
          ['my-key-9', false, false],
          ['Has space', false, false],
        ] as const
      ).flatMap(([name, isMember, isKey]) =>
        ([['a structure', 'Name', isMember], ['a map', 'the-name', isKey]] as const).map(
          ([where, own, isTaken]): [string, Bag, Bag, Partial<MovedSecretRecord>, string[], string[]] => [
            `the new name ${name} in ${where}`,
            { L: [{ S: '***', [own]: 'b' }] },
            { L: [{ S: 'v', [own]: 'b', [name]: 5 }] },
            { isTemplate: true },
            isTaken ? [] : ['L'],
            [],
          ]
        )
      ),
      ['a new name in a list with a snapshot', { L: [{ S: '***', Name: 'b' }] }, { L: [{ S: 'v', Name: 'b', Added: 5 }] }, {}, ['L'], []],
      ['fewer texts than masks', { L: ['***', '***', '***'] }, { L: ['v', 'a'] }, { properties: { L: ['***', 'a', 'b'] } }, ['L'], []],
      ['the declared text at the place of a secret changed, without a snapshot', { L: ['***', 'a'] }, { L: ['v', 'w'] }, { isTemplate: true }, ['L'], []],
      ['a declared text in another case, without a snapshot', { L: ['***', 'A.b'] }, { L: ['v', 'a.B.'] }, { isTemplate: true }, [], []],
      ['one of two equal texts new', { L: ['***', 'a', 'a'] }, { L: ['v', 'a', 'w'] }, {}, ['L'], []],
      [
        'an item more, at members the snapshot masks',
        { L: [{ S: '***', A: '***' }, { A: '***' }] },
        { L: [{ S: 'v', A: 'x' }, { A: 'y' }, { A: 5 }] },
        { properties: { L: [{ S: '***' }] } },
        ['L'],
        [],
      ],
      [
        'as many items, at members the snapshot masks',
        { L: [{ S: '***', A: '***' }, { A: '***' }] },
        { L: [{ S: 'v', A: 'x' }, { A: 'y' }] },
        { properties: { L: [{ S: '***' }] } },
        [],
        ['L'],
      ],
      [
        'a secret only the record names',
        { L: [{ S: '***', N: 'n' }] },
        { L: [{ S: 'v', N: 'w' }] },
        { properties: { M: 'm' }, maskedLeaves: [['L', 0, 'S']] },
        ['L'],
        [],
      ],
      ['declared as one secret, empty', { L: ['***'] }, { L: [] }, { properties: { L: '***' } }, ['L'], []],
      ['a resolved reference beside a mask', { L: [REF, '***'] }, { L: ['v', 'm'] }, { resolved: { L: ['v', '***'] } }, [], []],
    ])('judges a list with %s', (_name, baseline, live, more, unsure, filled) => {
      const moved = testOf(baseline, live, more);
      expect([moved.unsureKeys(), moved.filledKeys()]).toEqual([unsure, filled]);
    });

    it.each<[string, Bag, Bag, (string | number)[][], (string | number)[][]]>([
      ['its place', { M: { T: '***', B: 'b' } }, { M: { T: '42', B: 'b' } }, [], [['M', 'T']]],
      ['its place in a list', { L: ['***', 'b'] }, { L: ['42', 'b'] }, [], [['L', 0]]],
      ['a copy', { T: '***', N: 'n' }, { T: 'old-secret', N: 'x-old-secret' }, [], [['T'], ['N']]],
      ['a recorded place', { M: 'm' }, { M: 'm', R: { T: 'old', B: 'b' } }, [['R', 'T']], [['R', 'T']]],
      ['nothing', { T: '***', N: 'n' }, { T: '***', N: 'by hand' }, [], []],
    ])('finds a secret an old snapshot holds in clear: %s', (_name, properties, snapshot, maskedLeaves, found) => {
      expect(clearSecretsIn(snapshot, { properties, maskedLeaves }, secretReferenceTest())).toEqual(found);
    });

    it('finds the texts at the member of a secret that the template does not declare in clear', () => {
      const find = (properties: Bag, snapshot: Bag, more: Bag = {}) =>
        clearSecretsIn(snapshot, { properties, placed: new Set(['Placed']), ...more }, secretReferenceTest());
      const properties = { L: [{ S: '***', N: 'a' }, { S: REF }], P: [{ N: 'a' }], Placed: ['***'] };
      const snapshot = {
        L: [{ S: 'moved', N: 'a' }, { S: '***', N: 'own', C: 5 }, { S: REF }],
        P: [{ N: 'other' }],
        Placed: ['v'],
        M: 'm',
      };
      expect(find(properties, snapshot)).toEqual([['L', 0, 'S']]);
      // The item of the same name shows the mask, so the text of another item is none.
      const named = { L: [{ Key: 'a', Value: 'x' }, { Key: 'b', Value: '***' }] };
      const added = { Key: 'auto', Value: 'by-policy' };
      expect(find(named, { L: [...named.L, added] })).toEqual([]);
      expect(find(named, { L: [{ Key: 'a', Value: '***' }, { Key: 'b', Value: 'v' }] })).toEqual([['L', 1, 'Value']]);
      expect(find(named, { L: [{ Key: 'a', Value: 'x' }, added] })).toEqual([['L', 1, 'Value']]);
      // A place an earlier version found by its value says nothing of the texts beside it.
      const beside = { P: [{ N: 'a', C: '***' }, { N: 'b', C: 'public' }] };
      expect(find({ P: [{ N: 'a' }] }, beside, { maskedLeaves: [['P', 0, 'C']] })).toEqual([]);
    });

    it('names a property only where a changed list has several candidates', () => {
      const moved = testOf({ L: ['b', '***'], M: '***' }, { L: ['new', 'b', 'v'], M: 'm' });
      expect(moved.unsureKeys()).toEqual(['L']);
      const known = testOf({ L: ['b', REF] }, { L: ['new', 'b', 'v'] }, { resolved: { L: ['b', 'v'] } });
      expect(known.unsureKeys()).toEqual([]);
      expect([known.name('L', 'new'), known.value(['L', 0], 'v')]).toEqual([false, true]);
    });

    it('takes no mask of a snapshot for a secret where the template declares none', () => {
      const properties = { L: [{ C: { S: '***' } }], M: 'm' };
      const baseline = { L: [{ C: { S: '***', Scope: '***' } }], M: '***', N: { A: '***' } };
      const live = { L: [{ C: { S: 'v', Scope: 'openid' } }], M: 'new', N: { B: 'c' } };
      const moved = testOf(baseline, live, { properties });
      // Yet the snapshot does not tell what it masks there, so the text stays masked.
      expect(moved.isFoundInList(['L', 0, 'C', 'Scope'], 'openid')).toBe(true);
      expect(moved.filledKeys()).toEqual(['L']);
      expect(moved.isFoundInList(['L', 0, 'C', 'S'], 'v')).toBe(true);
      expect(['L', 'M', 'N'].map((key) => moved.isLost(key))).toEqual([false, false, false]);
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

describe('propertiesWithMovedSecrets', () => {
  const baseline = { Env: { A: '***', B: 'b', List: [{ B: 'b' }] }, Pin: 'p' };
  const found = (live: Bag) => propertiesWithMovedSecrets(live, testOf(baseline, live));

  it('names the property of a text, of a list item and of a key name', () => {
    expect(found({ Env: { B: 'b', List: [{ B: 'v' }] }, Pin: 'p' })).toEqual(['Env']);
    expect(found({ Env: { B: 'v' } })).toEqual(['Env']);
    expect(found({ Env: { B: 'b', v: 'b' } })).toEqual(['Env']);
  });

  it('names none where nothing moved, and none for the secret at its place', () => {
    expect(found({ Env: { A: 'v', B: 'b' }, Pin: 'other' })).toEqual([]);
    expect(found({ Env: { B: 'b' } })).toEqual([]);
  });
});

describe('recordedProperty', () => {
  it('leaves out what a read never returns', () => {
    const baseline = { L: [{ S: '***', T: 't' }], M: 'm' };
    const neverRead = [['L', '*', 'S'], ['M']];
    expect(recordedProperty('L', { baseline, neverRead })).toEqual([{ T: 't' }]);
    expect(recordedProperty('L', { baseline })).toEqual(baseline.L);
    expect(recordedProperty('M', { baseline, neverRead })).toBe('m');
    expect(recordedProperty('N', { baseline })).toBeUndefined();
  });
});
