/** go-to-k/cdkd#9604: a NoEcho leaf is sent as text, and an attribute may return the number. */
import { describe, expect, it } from 'vite-plus/test';
import { numberSpellings } from '../../../src/deployment/scalar-coerce.js';
import { echoesNoEchoLeaf } from '../../../src/deployment/secret-redaction.js';

const numbers = numberSpellings(['Pin'], { Pin: 123456 }, new Map([['Pin', '0123456']]));
const at = (value: unknown, ...coordinate: Array<string | number>) => ({ coordinate, value });

describe('an attribute that echoes a NoEcho leaf', () => {
  it.each<[string, ReturnType<typeof at>, unknown, boolean]>([
    ['the same text', at('s3cret', 'Value'), 's3cret', true],
    ['another text', at('s3cret', 'Value'), 'other', false],
    ['the number of the same-named property', at('4711', 'Value'), 4711, true],
    ['the number of a padded text there', at('0004711', 'Value'), 4711, true],
    ['the boolean of the same-named property', at('true', 'Value'), true, true],
    ['another number there', at('4711', 'Value'), 4712, false],
    ['a count beside a nested text', at('2', 'Value', 0, 'Id'), 2, false],
    ['a boolean beside a nested text', at('true', 'Value', 'On'), true, false],
    ['a number an older cdkd recorded, as text', at(4711, 'Value', 'Pin'), '4711', true],
    ['a NoEcho Number, nested, as its number', at('0123456', 'Value', 'Pin'), 123456, true],
    ['a NoEcho Number, nested, as its given text', at(123456, 'Value', 'Pin'), '0123456', true],
    ['an object in another key order', at({ a: 1, b: 2 }, 'Value'), { b: 2, a: 1 }, true],
    ['another object', at({ a: 1 }, 'Value'), { a: 2 }, false],
    ['nothing sent', at(undefined, 'Value'), undefined, false],
  ])('%s', (_what, leaf, attribute, echoed) => {
    expect(echoesNoEchoLeaf(leaf, 'Value', attribute, numbers)).toBe(echoed);
  });

  it('knows each value of a list of numbers, and none of a public one', () => {
    const listed = numberSpellings(['Pins'], { Pins: [4711, 4712], Port: 8080 }, new Map());
    expect([...listed.keys()]).toEqual(['4711', '4712']);
  });
});
