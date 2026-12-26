/**
 * A handler returns other text around the same secret each time it runs. A rollback runs it once
 * more, so its readers hold what an earlier call returned, and two masks look alike. Every way to
 * read it x the rollback that undoes the edit x where the reader stands: the deploys after it
 * leave each reader with what the producer returned last.
 */
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ reads: 0 }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async () => {
        STORE.reads += 1;
        return {
          SecretString: 'alphaalpha-alphaone',
          ARN: 'arn:db',
          VersionId: '00000000-0000-4000-8000-000000000001',
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const REFERENCE = '{{resolve:secretsmanager:db}}';
const GIVEN = {
  piece: { 'Fn::Select': [0, { 'Fn::Split': ['-', REFERENCE] }] },
  whole: REFERENCE,
};
const cut = (delimiter: string, index: number, value: unknown): object => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
/** What the reader is written as over the value read, and the text that gives. */
const READS = {
  bare: [(v: unknown) => v, (t: string) => t],
  join: [(v: unknown) => ({ 'Fn::Join': ['', ['x=', v, ';']] }), (t: string) => `x=${t};`],
  sub: [(v: unknown) => ({ 'Fn::Sub': ['y:${V}/', { V: v }] }), (t: string) => `y:${t}/`],
  base64: [(v: unknown) => ({ 'Fn::Base64': v }), (t: string) => Buffer.from(t).toString('base64')],
  joinedBase64: [
    (v: unknown) => ({ 'Fn::Base64': { 'Fn::Join': ['', ['x=', v]] } }),
    (t: string) => Buffer.from(`x=${t}`).toString('base64'),
  ],
  cutSecret: [(v: unknown) => cut('//', 1, v), (t: string) => t.split('//')[1]!],
  cutPublic: [(v: unknown) => cut('?t=', 1, v), (t: string) => t.split('?t=')[1]!],
  cutOfJoin: [
    (v: unknown) => cut('//', 1, { 'Fn::Join': ['', ['x=', v, ';']] }),
    (t: string) => `x=${t};`.split('//')[1]!,
  ],
} as const;
interface Row {
  given: keyof typeof GIVEN;
  read: keyof typeof READS;
  place: 'flat' | 'output' | 'parameter' | 'stack';
  undone: 'deploy' | 'later' | 'revertFailed';
  refused: 'R' | 'W';
  type: string;
}
type Pair = readonly [CloudFormationTemplate, CloudFormationTemplate?];
const parameter = (Value: unknown, Description: string): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const nested = (child: object, Parameters: object): object => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: {
    TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
    Parameters,
  },
});

function templates(row: Row, text: string): Pair {
  const readerText = row.refused === 'R' ? text : 'a';
  const C = { Type: row.type, Properties: { ServiceToken: 't', Pw: GIVEN[row.given], Rev: text } };
  const over = READS[row.read][0];
  const W = (DependsOn: string[]): object => ({ ...parameter('w', text), DependsOn });
  const made = { 'Fn::GetAtt': ['C', 'CS'] };
  const out = (...pair: object[]): Pair => pair as unknown as Pair;
  if (row.place === 'flat') {
    return out({ Resources: { C, R: parameter(over(made), readerText), W: W(['R']) } });
  }
  if (row.place === 'output') {
    const child = { Resources: { C }, Outputs: { O: { Value: made } } };
    const R = parameter(over({ 'Fn::GetAtt': ['Child', 'Outputs.O'] }), readerText);
    return out({ Resources: { Child: nested(child, {}), R, W: W(['R']) } }, child);
  }
  if (row.place === 'parameter') {
    const child = {
      Parameters: { V: { Type: 'String' } },
      Resources: { R: parameter(over({ Ref: 'V' }), readerText) },
    };
    return out({ Resources: { C, Child: nested(child, { V: made }), W: W(['Child']) } }, child);
  }
  return out({ Resources: { C, W: W(['C']) }, Outputs: { O: { Value: made } } });
}
const consumer = (row: Row): Pair =>
  [
    {
      Resources: {
        R: parameter(
          READS[row.read][0]({ 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } }),
          'a'
        ),
      },
    },
  ] as unknown as Pair;

const rows: Row[] = (['piece', 'whole'] as const).flatMap((given) =>
  (Object.keys(READS) as Row['read'][]).flatMap((read) =>
    (['flat', 'output', 'parameter', 'stack'] as const).flatMap((place) =>
      (['deploy', 'later', 'revertFailed'] as const).flatMap((undone) =>
        (place === 'stack' ? (['W'] as const) : (['R', 'W'] as const)).map((refused) => ({
          type: 'AWS::SQS::Queue',
          given,
          read,
          place,
          undone,
          refused,
        }))
      )
    )
  )
);

async function deploy(h: Harness, stack: string, [template, child]: Pair, options = {}): Promise<void> {
  h.stack = stack;
  await h.deploy(template, options, child);
}

it.each(rows)(
  '$given read by $read in $place, undone by $undone, $refused refused',
  async (row) => {
    const h = secretSplitHarness();
    let calls = 0;
    let returned = '';
    h.echo = (sent) => {
      if (!('Pw' in sent)) return sent;
      calls += 1;
      returned = `pg://${String(sent['Pw'])}@h?t=token${calls}`;
      return { CS: returned };
    };
    const base = templates(row, 'a');
    const held = (): unknown => h.live.get('R')!['Value'];
    const settle = async (): Promise<void> => {
      await deploy(h, 'q', base);
      if (row.place === 'stack') await deploy(h, 'c', consumer(row));
    };
    await settle();
    expect(held()).toBe(READS[row.read][1](returned));
    h.refused.add(row.refused);
    await expect(
      deploy(h, 'q', templates(row, 'b'), { noRollback: row.undone !== 'deploy' })
    ).rejects.toThrow();
    if (row.undone !== 'deploy') {
      await h.rollback({ revertFailed: row.undone === 'revertFailed' }).catch(() => undefined);
    }
    h.refused.clear();
    if (row.place !== 'stack') {
      // A diff reads no secret, and shows the reader that the deploy sends.
      h.stack = 'q';
      const { changes, child } = await h.diff(...base);
      const shown = [...changes, ...(child?.changes ?? [])].some(
        ([id, change]) => id === 'R' && change.changeType !== 'NO_CHANGE'
      );
      await deploy(h, 'q', base);
      expect(shown).toBe(h.sent.some((write) => write.endsWith(' R')));
    }
    await settle();
    await settle();
    expect(held()).toBe(READS[row.read][1](returned));
    expect(JSON.stringify([...h.states])).not.toMatch(/alphaalpha|YWxwaGFhbHBoY/);
    // Then nothing moves any more, and an unchanged deploy reads no secret, except to compare an
    // output built from one: once.
    const compares = row.place === 'stack';
    const reads = STORE.reads;
    await settle();
    expect(h.sent).toEqual([]);
    expect(STORE.reads - reads).toBeLessThanOrEqual(compares ? 1 : 0);
  }
);
