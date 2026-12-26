/**
 * A run killed at each of its writes, then the next deploys: `R` reads what `P` makes of a secret,
 * and `Z` reads `R`. The killed run is a deploy, its own rollback, or a later `cdkd rollback`.
 */
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1 }));
const PRINTED = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const print = (text: string): void => void PRINTED.push(String(text));
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(['setLevel', 'debug', 'info'].map((name) => [name, vi.fn()])),
    warn: print,
    error: print,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        return {
          SecretString:
            input.SecretId === 'db'
              ? ['', 'alphaalpha-alphaone', 'deltadelta-deltaone'][version]
              : 'gammagamma-gammaone',
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { GRANDCHILD_PATH, secretSplitHarness, type Harness } from './_secret-split-harness.js';

const SECRET_TEXT = /alphaalpha|alphaone|deltadelta|deltaone|gammagamma|gammaone|noechovalue/;
const REFERENCE = '{{resolve:secretsmanager:db}}';
const PIECE = (at: number): object => ({ 'Fn::Select': [at, { 'Fn::Split': ['-', REFERENCE] }] });
interface Row {
  kind: 'piece' | 'rotated' | 'reference' | 'token' | 'noEcho';
  shape: 'flat' | 'one' | 'two' | 'parameter' | 'passed';
  killed: 'the deploy' | 'its own rollback' | 'a later rollback';
}
const SHAPES: Record<Row['kind'], readonly Row['shape'][]> = {
  piece: ['flat', 'one', 'two', 'parameter', 'passed'],
  rotated: ['flat', 'one', 'two', 'parameter', 'passed'],
  reference: ['flat', 'one', 'two', 'parameter', 'passed'],
  token: ['flat', 'one', 'two', 'parameter'],
  noEcho: ['flat', 'one', 'two'],
};
const rows: Row[] = (Object.keys(SHAPES) as Row['kind'][]).flatMap((kind) =>
  SHAPES[kind].flatMap((shape) =>
    (['the deploy', 'its own rollback', 'a later rollback'] as const)
      // cdkd cannot read the earlier NoEcho value again to put it back.
      .filter((killed) => kind !== 'noEcho' || killed !== 'a later rollback')
      .map((killed) => ({ kind, shape, killed }))
  )
);

const getAtt = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const parameter = (Value: unknown, Description = 'a'): { Properties: Record<string, unknown> } =>
  ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Value, Description },
  }) as never;
const nested = (child: object, Parameters: object = {}, rest: object = {}): object => ({
  Type: 'AWS::CloudFormation::Stack',
  ...rest,
  Properties: {
    TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
    Parameters,
  },
});

function producer(kind: Row['kind'], edited: boolean): readonly [object, string] {
  const text = edited ? 'b' : 'a';
  switch (kind) {
    case 'piece':
      return [parameter(PIECE(edited ? 1 : 0), text), 'Url'];
    case 'rotated':
      return [parameter(REFERENCE, text), 'Url'];
    case 'reference':
      return [parameter(edited ? REFERENCE.replace('db', 'db2') : REFERENCE, text), 'Url'];
    case 'token':
      return [{ Type: 'AWS::SQS::Queue', Properties: { Pw: PIECE(0), Rev: text } }, 'Url'];
    case 'noEcho':
      return [{ Type: 'Custom::X', Properties: { ServiceToken: 't', Rev: text } }, 'Url'];
  }
}

type Templates = [CloudFormationTemplate, CloudFormationTemplate?, CloudFormationTemplate?];
function templates({ kind, shape }: Row, edited: boolean): Templates {
  const [P, name] = producer(kind, edited);
  const Z = parameter(getAtt('R', 'Url'));
  const W = (...DependsOn: string[]): object => ({
    ...parameter('w', edited ? 'b' : 'a'),
    DependsOn,
  });
  const inner = { Resources: { P }, Outputs: { O: { Value: getAtt('P', name) } } };
  const over = parameter(getAtt('Child', 'Outputs.O'));
  const all = (...each: object[]): Templates => each as never;
  if (shape === 'flat') {
    return all({ Resources: { P, R: parameter(getAtt('P', name)), Z, W: W('R', 'Z') } });
  }
  if (shape === 'one') {
    return all({ Resources: { Child: nested(inner), R: over, Z, W: W('R', 'Z') } }, inner);
  }
  if (shape === 'two') {
    const Metadata = { 'aws:asset:path': GRANDCHILD_PATH };
    const middle = {
      Resources: { Child: nested(inner, {}, { Metadata }) },
      Outputs: { O: { Value: getAtt('Child', 'Outputs.O') } },
    };
    const top = { Resources: { Child: nested(middle), R: over, Z, W: W('R', 'Z') } };
    return all(top, middle, inner);
  }
  if (shape === 'parameter') {
    const child = {
      Parameters: { V: { Type: 'String' } },
      Resources: { R: parameter({ Ref: 'V' }), Z },
    };
    const Child = nested(child, { V: getAtt('P', name) });
    return all({ Resources: { P, Child, W: W('Child') } }, child);
  }
  const child = {
    Parameters: { V: { Type: 'String', NoEcho: true } },
    Resources: { P: parameter({ Ref: 'V' }), R: parameter(getAtt('P', 'Url')), Z },
  };
  const V = (P as { Properties: Record<string, unknown> }).Properties['Value'];
  return all({ Resources: { Child: nested(child, { V }), W: W('Child') } }, child);
}

const url = (value: unknown): string => `https://${String(value)}@h`;

/** Runs the row and kills it at that write. */
async function killedRun(row: Row, at: number) {
  STORE.current = 1;
  const h: Harness = secretSplitHarness();
  h.readsBack = true;
  let calls = 0;
  let returned = '';
  h.echo = (sent) => {
    if ('Pw' in sent) return { Url: (returned = `${url(sent['Pw'])}?t=${(calls += 1)}`) };
    return { ...sent, ...(typeof sent['Value'] === 'string' && { Url: url(sent['Value']) }) };
  };
  h.noEchoData = (sent) =>
    'Rev' in sent ? { Url: (returned = url(`noechovalue-${String(sent['Rev'])}`)) } : undefined;
  const deploy = async (edited: boolean, options: Record<string, unknown> = {}): Promise<string> => {
    const [top, child, grandchild] = templates(row, edited);
    let error = '';
    try {
      await h.deploy(top, options, child, grandchild);
    } catch (thrown) {
      for (let e = thrown as Error | undefined; e; e = e.cause as Error | undefined) {
        error += `${e.message}\n`;
      }
    }
    return error;
  };
  expect(await deploy(false)).toBe('');
  if (row.kind === 'rotated') STORE.current = 2;
  const later = row.killed === 'a later rollback';
  if (row.killed !== 'the deploy') h.refused.add('W');
  if (!later) h.killedAtWrite = at;
  await deploy(true, { noRollback: later });
  if (later) {
    h.killedAtWrite = at;
    await h.rollback().catch(() => undefined);
  }
  const killed = h.wasKilled();
  delete h.killedAtWrite;
  h.refused.clear();
  const wanted = (): string =>
    row.kind === 'token' || row.kind === 'noEcho' ? returned : url(h.live.get('P')!['Value']);
  return { h, killed, deploy, wanted };
}

it.each(rows)('$kind, $shape: $killed', async (row) => {
  for (let at = 1; at < 60; at++) {
    const { h, killed, deploy, wanted } = await killedRun(row, at);
    const errors: string[] = [];
    PRINTED.length = 0;
    for (let i = 0; i < 4; i++) errors.push(await deploy(row.killed !== 'a later rollback'));
    const where = `killed at write ${at}`;
    expect(errors.at(-1), where).toBe('');
    const [R, Z] = ['R', 'Z'].map((id) => h.live.get(id)!['Value']);
    // A NoEcho value cannot be read again: the run then says which reader may be behind.
    const said = row.kind === 'noEcho' && /\bR\b/.test(PRINTED.join('\n') + errors.join('\n'));
    if (!said) {
      expect(R, where).toBe(wanted());
      expect(Z, where).toBe(url(R));
    }
    expect(JSON.stringify([...h.states]), where).not.toMatch(SECRET_TEXT);
    if (!killed) return;
  }
  expect.unreachable('the run has fewer writes');
});
