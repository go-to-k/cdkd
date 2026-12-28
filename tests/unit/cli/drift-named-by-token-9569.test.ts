import { describe, expect, it } from 'vite-plus/test';
import {
  customWriterRevertRefusal,
  otherStackTypesNaming,
} from '../../../src/cli/commands/drift/revert-sibling.js';

/**
 * go-to-k/cdkd#9569: over every form of an id, every text around it and both entry points, a record
 * of another stack names the resource exactly when the id stands on its own there.
 */
const IDS: ReadonlyArray<[string, { physicalId: string; attributes?: Record<string, string> }, string]> = [
  ['one letter', { physicalId: 'a' }, 'a'],
  ['a short name', { physicalId: 'api' }, 'api'],
  ['a name with joiners', { physicalId: 'my-api_v2' }, 'my-api_v2'],
  ['a FIFO name', { physicalId: 'orders.fifo' }, 'orders.fifo'],
  ['a path', { physicalId: '/app/orders' }, '/app/orders'],
  ['an ARN', { physicalId: 'x1x1', attributes: { Arn: 'arn:aws:sns:us-east-1:1:api' } }, 'arn:aws:sns:us-east-1:1:api'],
  ['the end of an ARN', { physicalId: 'x1x1', attributes: { Arn: 'arn:aws:sns:us-east-1:1:api' } }, 'api'],
  ['a joiner at the end of a URL', { physicalId: 'https://sqs.us-east-1.amazonaws.com/1/_' }, '_'],
  ['the end of a URL', { physicalId: 'https://sqs.us-east-1.amazonaws.com/1/api' }, 'api'],
];
const APART = ['', ' ', '"', '/', ':', '=', ',', '.', '|', '(', '\n'];
const BEFORE_APART = [...APART, '\\n', '\\t', '\\u002F', '\\x2f', '%2F', '%3A', 'word%2f', '%252F', '%25253a', '$252F'];
const AFTER_APART = [...APART, '\\n', '%2F', '%252F', '*'];
const JOINED = ['x', 'Z', '7', '-', '_'];

const named = (record: (typeof IDS)[number][1], text: string, resourceType = 'AWS::Some::Thing'): boolean[] => {
  const writer = {
    resourceType: 'Custom::AWS',
    physicalId: 'w',
    properties: { Create: { deep: [text] } },
    attributes: {},
    dependencies: [],
  };
  const report = {
    state: {
      resources: {
        R: { resourceType, properties: {}, attributes: {}, dependencies: [], observedProperties: {}, ...record },
      },
    },
    crossStackWriters: { siblings: { W: writer }, unreadableWriterStacks: [] },
  } as never;
  const outcome = { logicalId: 'R', changes: [{ path: 'K', stateValue: 'a', awsValue: 'b' }] };
  return [
    customWriterRevertRefusal(outcome, report) !== undefined,
    otherStackTypesNaming(report, 'R').has('Custom::AWS'),
  ];
};

describe('a record names a resource only by a whole id (#9569)', () => {
  it.each(IDS)('%s standing on its own', (_, record, id) => {
    for (const before of BEFORE_APART) {
      for (const after of AFTER_APART) {
        expect(named(record, `${before}${id}${after}`), JSON.stringify([before, after])).toEqual([true, true]);
      }
    }
  });

  it.each(IDS)('%s inside a longer name', (_, record, id) => {
    for (const joined of JOINED) {
      expect(named(record, ` ${id}${joined} `), `then ${joined}`).toEqual([false, false]);
      // A path opens with its own separator, and an ARN still ends in its name.
      const apart = /^(?:[^A-Za-z0-9_-]|arn:)/.test(id);
      expect(named(record, ` ${joined}${id} `), `after ${joined}`).toEqual([apart, apart]);
    }
  });

  it('finds a whole id after one inside a longer name', () => {
    expect(named({ physicalId: 'api' }, 'my-api-prod,api')).toEqual([true, true]);
  });

  it('takes no wildcard at the end of an ARN for a name', () => {
    const Arn = 'arn:aws:logs:us-east-1:1:log-group:/app/x:*';
    const group = { physicalId: '/app/x', attributes: { Arn } };
    expect(named(group, '{"Resource":"*"}')).toEqual([false, false]);
    expect(named(group, `{"Resource":"${Arn}"}`)).toEqual([true, true]);
  });

  it('folds the case of an IAM name only', () => {
    expect(named({ physicalId: 'MyRole' }, 'role/myrole', 'AWS::IAM::Role')).toEqual([true, true]);
    expect(named({ physicalId: 'MyRole' }, 'role/myrole2', 'AWS::IAM::Role')).toEqual([false, false]);
    expect(named({ physicalId: 'MyRole' }, 'role/myrole')).toEqual([false, false]);
  });

  it('still counts a masked value as naming every resource', () => {
    expect(named({ physicalId: 'api' }, '***')).toEqual([true, true]);
  });
});
