import { describe, expect, it } from 'vite-plus/test';
import { customWriterRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';

/**
 * go-to-k/cdkd#9522, #9523: over every recorded shape of a drifted key, every place a writer can
 * sit and whether its call names the key, --revert keeps the key off exactly when a custom
 * resource that may own it exists and the template does not declare it.
 */
const ID = 'res-physical-id';
const KEY = 'SomeSetting';
const SHAPES: ReadonlyArray<[string, { value?: unknown }, boolean]> = [
  ['absent', {}, true],
  ['null', { value: null }, true],
  ['empty list', { value: [] }, true],
  ['empty object', { value: {} }, true],
  ['zero', { value: 0 }, false],
  ['empty string', { value: '' }, false],
  ['false', { value: false }, false],
  ['a default word', { value: 'Disabled' }, false],
];
const PLACES = [
  'depends, this stack',
  'names it, siblings of another stack',
  'names it, custom resources of another stack',
  'names it, this stack, no dependency',
  'another stack, names something else',
  'a helper type that writes nothing',
  'another stack, holds a masked value',
] as const;
const OWNING: ReadonlySet<(typeof PLACES)[number]> = new Set([
  'depends, this stack',
  'names it, siblings of another stack',
  'names it, custom resources of another stack',
]);

function build(place: (typeof PLACES)[number], namesKey: boolean, shape: { value?: unknown }, declared: boolean) {
  const call = place.includes('masked')
    ? '***'
    : JSON.stringify({ target: place.includes('something else') ? 'other-id' : ID, ...(namesKey && { [KEY]: 'v' }) });
  const writer = {
    resourceType: place.startsWith('a helper') ? 'Custom::S3AutoDeleteObjects' : 'Custom::AWS',
    physicalId: 'w',
    properties: { Create: call },
    attributes: {},
    dependencies: place.startsWith('depends') || place.startsWith('a helper') ? ['R'] : [],
  };
  const resource = {
    resourceType: 'AWS::Some::Thing',
    physicalId: ID,
    properties: declared ? { [KEY]: 'declared' } : {},
    attributes: {},
    dependencies: [],
    observedProperties: 'value' in shape ? { [KEY]: shape.value } : {},
  };
  const own = place.includes('this stack') || place.startsWith('a helper') ? { W: writer } : {};
  const cross = place.includes('another stack')
    ? place.includes('custom resources')
      ? { siblings: {}, unreadableWriterStacks: [], customResourceWriters: { W: writer } }
      : { siblings: { W: writer }, unreadableWriterStacks: [] }
    : undefined;
  return { state: { resources: { R: resource, ...own } }, crossStackWriters: cross } as never;
}

describe('custom-resource revert guard over its input space (#9522, #9523)', () => {
  const outcome = { logicalId: 'R', changes: [{ path: KEY, stateValue: 'a', awsValue: 'b' }] };
  let cases = 0;
  for (const [shapeLabel, shape, recordedUnset] of SHAPES) {
    for (const place of PLACES) {
      for (const namesKey of [false, true]) {
        for (const declared of [false, true]) {
          cases++;
          const expected =
            !declared &&
            (OWNING.has(place) ? recordedUnset || namesKey : place.includes('masked') && recordedUnset);
          it(`${shapeLabel} / ${place} / names key ${namesKey} / declared ${declared}`, () => {
            const refusal = customWriterRevertRefusal(outcome, build(place, namesKey, shape, declared));
            expect(refusal !== undefined).toBe(expected);
          });
        }
      }
    }
  }
  it('walks every case', () => {
    expect(cases).toBe(SHAPES.length * PLACES.length * 4);
  });
});
