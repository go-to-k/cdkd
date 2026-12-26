/**
 * go-to-k/cdkd#9438: a nested stack is handed a value its parent's deploy resolved from a secret.
 * However the child reads it (directly, built into text, beside an inline read of the same secret)
 * and however deep, neither `cdkd deploy` nor `cdkd diff --recursive` takes the read for text an
 * earlier cdkd sent, and the two agree on what changes. Generated over every source the parent
 * hands the value from, every way the child reads it, and every depth. The other direction, text an
 * earlier cdkd did send through a nested stack's parameter, is `diff-held-reference-upgrade-9209`'s.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-secrets-manager', async (actual) =>
  (await import('./_held-reference-doubles.js')).secretsManagerModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { resetDoubles } from './_held-reference-doubles.js';
import { SECRET, type Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const QUEUE: Bag = {
  Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: { QueueName: SECRET } } },
};

/** What the parent's row gives the parameter `P`. */
const SOURCES: Record<string, { row: unknown; parent: Bag }> = {
  'the reference itself': { row: SECRET, parent: {} },
  'built around it': { row: { 'Fn::Join': ['-', ['q', SECRET]] }, parent: {} },
  'a parameter holding it': {
    row: { Ref: 'Held' },
    parent: { Parameters: { Held: { Type: 'String', Default: SECRET } } },
  },
  'a resource named from it': { row: { Ref: 'Queue' }, parent: QUEUE },
  'an attribute of a resource named from it': {
    row: { 'Fn::GetAtt': ['Topic', 'TopicArn'] },
    parent: { Resources: { Topic: { Type: 'AWS::SNS::Topic', Properties: { TopicName: SECRET } } } },
  },
};

const P = { Ref: 'P' };
/** How the reader reads `P`: its properties, beside `Other`. */
const READS: Record<string, Bag> = {
  directly: { Value: P },
  'built into text': { Value: { 'Fn::Join': ['', ['x-', P]] } },
  'directly, beside the secret inline': { Value: P, Description: SECRET },
  'directly, beside the secret in Tags': { Value: P, Tags: { Name: SECRET } },
  'built, beside the secret inline': {
    Value: { 'Fn::Sub': ['x-${V}', { V: P }] },
    Description: { 'Fn::Join': ['', ['d-', SECRET]] },
  },
};

/** Reads only an ARN can take: the part after the account, as `Arn.extractResourceName` reads it. */
const NAME = { 'Fn::Select': [5, { 'Fn::Split': [':', P] }] };
const ARN_READS: Record<string, Bag> = {
  'split out of the ARN': { Value: NAME },
  'split out of the ARN, beside the secret inline': { Value: NAME, Description: SECRET },
};
const ATTRIBUTE = 'an attribute of a resource named from it';
/** The stack between them splits the name out of what it was handed, and hands that on. */
const SPLIT_ABOVE = 'from a stack above that split it out';

const DEPTHS = [1, 2];

/** `depth` nested stacks, the last holding the reader; each level passes `P` and `Other` on. */
function templateOf(w: World, source: string, read: string, depth: number, other: string): Bag {
  const parameters = { P: { Type: 'String' }, N: { Type: 'String' }, Other: { Type: 'String' } };
  const reads = read === SPLIT_ABOVE ? { Value: { Ref: 'N' } } : (READS[read] ?? ARN_READS[read]);
  let level: Bag = {
    Parameters: parameters,
    Resources: {
      Reader: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/r', Type: 'String', ...reads } },
      Plain: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Name: '/o', Type: 'String', Value: { Ref: 'Other' } },
      },
    },
  };
  for (let at = depth; at > 1; at--) {
    level = {
      Parameters: parameters,
      Resources: {
        Inner: w.nested(level, { P, N: read === SPLIT_ABOVE ? NAME : 'n', Other: { Ref: 'Other' } }),
      },
    };
  }
  const { row, parent } = SOURCES[source]!;
  return {
    ...parent,
    Resources: {
      ...(parent['Resources'] as Bag | undefined),
      Child: w.nested(level, { P: row, N: 'n', Other: other }),
    },
  };
}

const leafIds = (ids: readonly string[]): string[] =>
  ids.filter((id) => !/\/(Child|Inner)$/.test(id)).map((id) => id.slice(id.lastIndexOf('/') + 1));

beforeEach(() => resetDoubles());

const CASES = Object.keys(SOURCES).flatMap((source) =>
  [...Object.keys(READS), ...(source === ATTRIBUTE ? Object.keys(ARN_READS) : [])].flatMap((read) =>
    DEPTHS.map((depth) => ({ source, read, depth }))
  ).concat(source === ATTRIBUTE ? [{ source, read: SPLIT_ABOVE, depth: 2 }] : [])
);

/** What a reader created beside its source records, the next deploy writes again, once (#9441). */
const rewrittenOnce = (source: string, read: string): string[] =>
  source === ATTRIBUTE && !/beside/.test(read) ? ['Reader'] : [];

describe('a nested stack reading a value its parent resolved from a secret (#9438)', () => {
  it('covers every source, read and depth', () => {
    expect(CASES).toHaveLength((5 * 5 + 2) * 2 + 1);
  });

  it.each(CASES)('$source, read $read, at depth $depth', async ({ source, read, depth }) => {
    const w = new World();
    const first = templateOf(w, source, read, depth, 'one');
    expect(await w.deploy(first)).toBeUndefined();
    // A reader created in the deploy that creates its source keeps what that deploy read; the next
    // writes the record a long-lived stack holds, read from the source's record. The diff says so.
    const afterCreate = await w.diff(first);
    expect(await w.deploy(first)).toBeUndefined();
    const leaves = (): string[] => w.sent.map((s) => s.id).filter((id) => !['Child', 'Inner'].includes(id));
    expect(leaves()).toEqual(rewrittenOnce(source, read));
    expect(leafIds(afterCreate.changed)).toEqual(leaves());

    // Nothing changed: the diff shows nothing, and the deploy sends nothing.
    expect((await w.diff(first)).changed).toEqual([]);
    expect(await w.deploy(first)).toBeUndefined();
    expect(w.sent).toEqual([]);

    // Only `Other` changes: the child runs, and only the resource reading it is sent, as the diff says.
    const second = templateOf(w, source, read, depth, 'two');
    const preview = await w.diff(second);
    expect(preview.text).not.toMatch(/sent again|may hold the text|holds the text/);
    expect(leafIds(preview.changed)).toEqual(['Plain']);
    expect(await w.deploy(second)).toBeUndefined();
    expect(leaves()).toEqual(['Plain']);
  });
});
