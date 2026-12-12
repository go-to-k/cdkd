/**
 * Where a hand-measured row and the registry-wide change-set measurement
 * (go-to-k/cdkd#8099) both cover a path, the hand row wins: it was measured on
 * the type itself, often at execution, and lists the schema's whole member
 * set. The committed data agrees on every overlap, so this pins the rule with
 * tables that disagree.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { encodePathTrie } from '../../../src/provisioning/path-trie.js';

// `AWS::SQS::Queue` is in both hand lists (CFN_ENFORCED_TYPES,
// CFN_ENFORCED_NESTED_UNDECLARED_TYPES); `AWS::Measured::Only` is in neither.
vi.mock('../../../src/provisioning/nested-required.generated.js', async () => {
  const { encodePathTrie: encode } = await import('../../../src/provisioning/path-trie.js');
  return {
    NESTED_REQUIRED: new Map([['AWS::SQS::Queue', new Map([['Tags', ['Key', 'Value']]])]]),
    NESTED_REQUIRED_IN_COMBINATORS: new Map(),
    NESTED_REQUIRED_IN_ORPHANS: new Map(),
    CFN_REFUSED_NESTED_REQUIRED: new Map([
      [
        'AWS::SQS::Queue',
        encode([
          ['Tags', ['Key']],
          ['Extra', ['E']],
        ]),
      ],
      ['AWS::Measured::Only', encode([['Cfg', ['A']]])],
    ]),
  };
});
vi.mock('../../../src/provisioning/closed-object-members.generated.js', async () => {
  const { encodePathTrie: encode } = await import('../../../src/provisioning/path-trie.js');
  return {
    CLOSED_OBJECT_MEMBERS: new Map([['AWS::SQS::Queue', JSON.stringify({ Tags: ['Key', 'Value'] })]]),
    CFN_REFUSED_CLOSED_OBJECT_MEMBERS: new Map([
      [
        'AWS::SQS::Queue',
        encode([
          ['Tags', ['Key']],
          ['Extra', ['E']],
        ]),
      ],
      ['AWS::Measured::Only', encode([['Cfg', ['A']]])],
    ]),
  };
});

const { enforcedNestedRequired } = await import('../../../src/provisioning/nested-required.js');
const { enforcedClosedObjects } = await import('../../../src/provisioning/nested-undeclared-properties.js');

describe('hand rows win over measured rows (#8099)', () => {
  it('nested required: the hand list at a shared path, measured rows elsewhere', () => {
    expect(enforcedNestedRequired('AWS::SQS::Queue')).toEqual(
      new Map([
        ['Tags', ['Key', 'Value']],
        ['Extra', ['E']],
      ])
    );
    expect(enforcedNestedRequired('AWS::Measured::Only')).toEqual(new Map([['Cfg', ['A']]]));
  });

  it('closed objects: the hand member list at a shared path, measured rows elsewhere', () => {
    expect(enforcedClosedObjects('AWS::SQS::Queue')).toEqual(
      new Map([
        ['Tags', new Set(['Key', 'Value'])],
        ['Extra', new Set(['E'])],
      ])
    );
    expect(enforcedClosedObjects('AWS::Measured::Only')).toEqual(new Map([['Cfg', new Set(['A'])]]));
  });

  it('decodes what the generator encodes (the mocks use the real encoder)', () => {
    expect(encodePathTrie([['A.B', 1]])).toBe('{"A":{"B":{"$":1}}}');
  });
});
