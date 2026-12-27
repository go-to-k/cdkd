/** The rules that decide whether a secret moved, each on the one input that needs it. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const TEXT = vi.hoisted(() => ({ verdict: 'same' }));
vi.mock('../../../src/deployment/masked-property-fingerprints.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  valueTextVerdict: async () => TEXT.verdict,
}));

import { noteChildOutputs } from '../../../src/deployment/deploy-engine/output-generations.js';
import { dropReadersOfARewrite } from '../../../src/deployment/deploy-engine/owed-readers.js';
import {
  secretMovesOf,
  type SecretMove,
  type SentVerdict,
} from '../../../src/deployment/deploy-engine/sent-verdicts.js';
import { mustSendHeld } from '../../../src/deployment/deploy-engine/update/record-unsent.js';
import { noteFreshSecretEcho } from '../../../src/deployment/intrinsic-resolver/getatt/secret-echo.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { withRepeatedPropertiesMasked } from '../../../src/deployment/secret-redaction/repeated-property.js';
import type { ResourceState } from '../../../src/types/state.js';

const record = (rest: object = {}): ResourceState =>
  ({ physicalId: 'id', resourceType: 'AWS::X::Y', properties: {}, ...rest }) as ResourceState;

describe('what an output of a nested stack did since the row above was saved', () => {
  const verdictOf = (was: string, is: string): SentVerdict => {
    const secretsRun = {
      sentVerdicts: new Map<string, SentVerdict>(),
      unsentProven: new Set<string>(),
      unsentUnproven: new Set<string>(),
      childOutputGenerations: new Map(),
      missedOutputMoves: new Map(),
      attributeMoves: new Map(),
    };
    noteChildOutputs(
      { secretsRun } as never,
      'Child',
      { propertyChanges: [] } as never,
      record({ attributes: { 'Outputs.O': '***' }, nestedOutputGenerations: { O: was } }),
      { 'Outputs.O': 'now' },
      { outputGenerations: { O: is } } as never,
      false
    );
    return secretsRun.sentVerdicts.get('Child')!;
  };
  const of = (was: string, is: string): [SecretMove | undefined, SecretMove | undefined] => {
    const { keys, rewritten } = verdictOf(was, is);
    return [keys.get('Outputs.O'), rewritten.get('Outputs.O')];
  };

  it.each([
    ['the same generation', 'a', 'a', 'same', undefined],
    ['another one', 'a', 'b', 'moved', undefined],
    ['one that proves nothing', 'a', 'unproven:b', 'unknown', undefined],
    ['written another way, its secrets kept', 'a', 'rewritten:b:a', 'moved', 'same'],
    ['written another way, not proven', 'a', 'rewritten-unproven:b:a', 'moved', 'unknown'],
    ['written another way after a move this row missed', 'a', 'rewritten:c:b', 'moved', undefined],
    ['the generation of an earlier rewrite', 'rewritten:b:a', 'rewritten:b:a', 'same', undefined],
    ['a rewrite of a rewrite', 'rewritten:b:a', 'rewritten:c:b', 'moved', 'same'],
  ])('%s', (_name, was, is, move, rotation) => {
    expect(of(was, is)).toEqual([move, rotation]);
  });
});

describe('a resource AWS already holds the secrets of', () => {
  const held = {
    moves: ['same'] as SecretMove[],
    byMac: false,
    resources: {},
    template: { Resources: {} },
    conditions: undefined,
  };
  const after = (failed: object[]): object => ({
    replacementRun: { ccCreateSegments: [{ failedOperations: failed }] },
  });
  it.each([
    ['is not sent', [], false],
    ['is sent after its own failed update', [{ logicalId: 'P', changeType: 'UPDATE' }], true],
    ['is not sent after its own failed create', [{ logicalId: 'P', changeType: 'CREATE' }], false],
    ['is not sent after the failed update of another', [{ logicalId: 'Q', changeType: 'UPDATE' }], false],
  ])('%s', (_name, failed, sent) => {
    expect(mustSendHeld(after(failed) as never, 'P', held)).toBe(sent);
  });
});

it.each([
  [undefined, 'unknown'],
  ['unknown', 'unknown'],
  ['moved', 'moved'],
])('a value nothing proves, marked %s, moved: %s', (mark, expected) => {
  const moves = secretMovesOf(
    ['Value'],
    record(mark === undefined ? {} : { secretResends: { Value: { move: mark } } }),
    {
      kept: new Set(),
      unproven: new Set(['Value']),
      provenSame: new Set(),
      versionMoveOf: () => 'same',
      movedAsWritten: () => false,
      sameTextAsRecorded: () => true,
      provenMoved: () => false,
    }
  );
  expect(moves.get('Value')).toBe(expected);
});

describe('the readers of a producer that is only written another way', () => {
  beforeEach(() => {
    TEXT.verdict = 'same';
  });
  const left = async (rotation: SecretMove): Promise<string | undefined> => {
    const owedReaders = new Map([['P', new Map([['R', new Map([['Value', 'moved']])]])]]);
    await dropReadersOfARewrite(
      {
        secretsRun: {
          owedReaders,
          missedOutputMoves: new Map(),
          sentVerdicts: new Map([['P', { rewritten: new Map([['Value', rotation]]) }]]),
        },
      } as never,
      'P',
      { R: record({ properties: { Value: '***' } }) },
      {
        Resources: {
          R: { Type: 'AWS::X::Y', Properties: { Value: { 'Fn::GetAtt': ['P', 'Value'] } } },
        },
      } as never,
      undefined,
      () => undefined
    );
    return owedReaders.get('P')?.get('R')?.get('Value');
  };
  it.each([
    ['same', undefined],
    ['unknown', 'unknown'],
    ['moved', 'moved'],
  ] as const)('a secret that is %s leaves the mark %s', async (rotation, mark) => {
    expect(await left(rotation)).toBe(mark);
  });
  it('keeps the mark of a reader written another way too', async () => {
    TEXT.verdict = 'moved';
    expect(await left('same')).toBe('moved');
  });
});

describe('an attribute under another name than the property that holds the secret', () => {
  const SECRET = 'alphaalpha-alphaone';
  const carried = (physicalId: string): Map<string, string> => {
    const bag = new Map<string, string>();
    noteFreshSecretEcho(
      new IntrinsicFunctionResolver('us-east-1'),
      'P',
      'Handle',
      SECRET,
      {
        resources: { P: record({ physicalId, properties: { Name: '{{resolve:secretsmanager:db}}' } }) },
        recordedSecretValues: bag,
        producerSecrets: () => new Map([[SECRET, '{{resolve:secretsmanager:db}}']]),
        producerTemplateProperties: () => ({ Name: '{{resolve:secretsmanager:db}}' }),
      } as never,
      undefined
    );
    return bag;
  };
  it('is a secret of its reader', () => {
    expect([...carried('p-1').keys()]).toEqual([SECRET]);
  });
  it('is left to the name rules where the physical id holds it', () => {
    expect([...carried(`stack-${SECRET}-1`).keys()]).toEqual([]);
  });
});

it.each([
  ['in order', ['public-one', 'before-the-rotation'], ['public-one', '***']],
  ['reversed', ['before-the-rotation', 'public-one'], ['***', 'public-one']],
])('a list AWS returns %s hides the secret of before a rotation', (_name, held, stored) => {
  const properties = { List: ['public-one', '***'] };
  const raw = record({ properties: { List: ['public-one', 'sent-secret'] }, attributes: { List: held } });
  const masked = withRepeatedPropertiesMasked(raw, { ...raw, properties });
  expect(masked.attributes).toEqual({ List: stored });
});
