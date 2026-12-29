import { describe, expect, it } from 'vite-plus/test';
import { redactForState } from '../../../src/deployment/secret-redaction.js';
import { MIRRORED_TOP_LEVEL_VALUES } from '../../../src/provisioning/mirrored-values.js';

/**
 * AWS reads one value back under two properties and the template declares one of them, so a secret
 * too short to find by value was stored in plain text at the other (go-to-k/cdkd#9684).
 */

type Bag = Record<string, unknown>;
const REFERENCE = '{{resolve:secretsmanager:db:SecretString:user}}';
const ROWS = Object.entries(MIRRORED_TOP_LEVEL_VALUES).flatMap(([type, parents]) =>
  Object.entries(parents).flatMap(([parent, members]) =>
    Object.entries(members).map(([member, top]) => [`${type} ${top} ~ ${parent}.${member}`, type, parent, member, top] as const)
  )
);

describe.each(ROWS)('%s', (_name, type, parent, member, top) => {
  const bag = (at: string | undefined, copy: string | undefined): Bag => ({
    ...(at !== undefined && { [top]: at }),
    [parent]: { Kept: 'k', ...(copy !== undefined && { [member]: copy }) },
  });
  const store = (read: Bag, source: Bag, resourceType: string | undefined = type) =>
    redactForState(read, { provenance: 'state-baseline', secrets: new Map(), source, resourceType });

  it.each([
    ['a whole value', 'sa', REFERENCE],
    ['a part of a value', 'x-sa-y', `x-${REFERENCE}-y`],
  ])('stores no short secret at the spelling left out: %s', (_what, plain, declared) => {
    const read = bag(plain, plain);
    for (const source of [bag(declared, undefined), bag(undefined, declared)]) {
      expect(store(read, source)).toEqual(bag(declared, declared));
    }
    expect(read).toEqual(bag(plain, plain));
  });

  it('makes no value of a missing or null one', () => {
    for (const plain of ['undefined', 'null']) {
      expect(store({ [top]: plain }, { [top]: REFERENCE })).toEqual({ [top]: REFERENCE });
      const read = { [top]: null, ...bag(undefined, plain) };
      expect(store(read, bag(undefined, REFERENCE))).toEqual({ [top]: null, ...bag(undefined, REFERENCE) });
    }
  });

  it('keeps another value, a declared one, and a value no secret holds', () => {
    expect(store(bag('sa', 'other'), bag(REFERENCE, undefined))).toEqual(bag(REFERENCE, 'other'));
    expect(store(bag('sa', 'sa'), bag(REFERENCE, 'sa'))).toEqual(bag(REFERENCE, 'sa'));
    expect(store(bag('sa', 'sa'), bag('sa', undefined))).toEqual(bag('sa', 'sa'));
    expect(store(bag('sa', 'sa'), bag(REFERENCE, undefined), 'AWS::Other::Type')).toEqual(bag(REFERENCE, 'sa'));
  });
});
