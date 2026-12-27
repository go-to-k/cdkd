/**
 * A physical name or ARN built from a secret is public. However it reaches a reader, no deploy may
 * replace the reader because of it.
 */
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vite-plus/test';
const O = vi.hoisted(() => ({ states: new Map<string, unknown>(), reads: 0, sm: 0 }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(['setLevel', 'debug', 'info', 'warn', 'error'].map((n) => [n, vi.fn()])),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/deployment/intrinsic-resolver/stack-state.js', async (actual) => ({
  ...(await actual<object>()),
  getCrossAccountStackState: async (_r: string, name: string) => {
    O.reads++;
    const state = O.states.get(name);
    return state ? { state: structuredClone(state), etag: 'e' } : null;
  },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string } }) => {
        O.sm++;
        return {
          SecretString: 'alphaalpha-alphaone',
          ARN: `arn:${input.SecretId}`,
          VersionId: '00000000-0000-4000-8000-000000000001',
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';
await loadProviderClasses();
const REF = '{{resolve:secretsmanager:db}}';
const cut = (i: number, d: string, v: unknown) => ({ 'Fn::Select': [i, { 'Fn::Split': [d, v] }] });
const get = (id: string, a: string) => ({ 'Fn::GetAtt': [id, a] });
const join = (...v: unknown[]) => ({ 'Fn::Join': ['', v] });
const nested = (child: object, Parameters?: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'), ...(Parameters && { Parameters }) },
});
const mk = (): Harness => {
  const h = secretSplitHarness();
  h.readsBack = true;
  h.physicalIdOf = ({ QueueName: q, BucketName: b, FunctionName: f }) =>
    f !== undefined ? undefined : q !== undefined ? `https://sqs.us-east-1.amazonaws.com/123456789012/${String(q)}` : b !== undefined ? String(b) : undefined;
  h.echo = ({ QueueName: q, BucketName: b }) =>
    q !== undefined ? { Arn: `arn:aws:sqs:us-east-1:123456789012:${String(q)}`, QueueName: q } : b !== undefined ? { Arn: `arn:aws:s3:::${String(b)}` } : {};
  return h;
};
async function dep(h: Harness, stack: string, t: object, child?: object) {
  h.stack = stack; h.sent.length = 0;
  try { await h.deploy(structuredClone(t) as never, {}, child as never); return h.sent.join(','); }
  catch (e) { let s = ''; for (let a = e as Error | undefined; a; a = a.cause as Error) s += a.message.slice(0, 160) + ' | '; return 'ERR ' + s + h.sent.join(','); }
}
async function list(h: Harness, stack: string, t: object, child?: object) {
  h.stack = stack;
  try {
    const { changes, outputs } = await h.diff(structuredClone(t) as never, child as never);
    return [...[...changes].filter(([, c]) => c.changeType !== 'NO_CHANGE').map(([i, c]) => i + (c.propertyChanges?.some((p) => p.requiresReplacement) ? '!' : '')), ...outputs].join(',');
  } catch (e) { return 'ERR ' + (e as Error).message.slice(0, 160); }
}
const FORMS: Record<string, (v: unknown) => unknown> = { whole: (v) => v, piece: (v) => cut(0, '-', v), joined: (v) => join('app-', v) };
const TYPES = { bucket: ['AWS::S3::Bucket', 'BucketName'], queue: ['AWS::SQS::Queue', 'QueueName'] } as const;
const READS: Record<string, [unknown, (v: unknown) => unknown]> = {
  Ref: [{ Ref: 'N' }, (v) => v], Arn: [get('N', 'Arn'), (v) => v],
  cutRef: [{ Ref: 'N' }, (v) => cut(0, '-', v)], cutArn: [get('N', 'Arn'), (v) => cut(5, ':', v)],
  cutArn0: [get('N', 'Arn'), (v) => cut(0, '-', cut(5, ':', v))], inJoin: [get('N', 'Arn'), (v) => join(v, '/*')],
  name: [get('N', 'QueueName'), (v) => v],
};
const READERS: Record<string, (v: unknown, d: string) => object> = {
  inplace: (v, d) => ({ Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: v, Description: d } }),
  createonly: (v, d) => ({ Type: 'AWS::DataSync::LocationS3', Properties: { S3BucketArn: v, S3Config: { BucketAccessRoleArn: 'arn:aws:iam::1:role/r' }, Tags: [{ Key: 'k', Value: d }] } }),
};

/** Neither the producer nor the reader can deploy, before this rule as after it. */
const cannotDeploy = (type: string, read: string, route: string, form: string): boolean =>
  type === 'queue' && read === 'name' && route === 'nested' && form !== 'whole';

const ROWS = (['bucket', 'queue'] as const).flatMap((type) =>
  Object.keys(FORMS).flatMap((form) =>
    Object.keys(READS)
      .filter((read) => type === 'queue' || read !== 'name')
      .map((read) => ({ type, form, read }))
  )
);
it.each(ROWS)('$type, a $form secret, read by $read', { timeout: 60_000 }, async (row) => {
  const { type, form, read } = row;
  const [node, of] = READS[read]!;
  for (const passed of [false, true])
    for (const route of ['same', 'nested', 'import', 'output'])
      for (const reader of Object.keys(READERS)) {
        if ((passed && route !== 'nested') || cannotDeploy(type, read, route, form)) continue;
        const name = `${passed ? 'passed, ' : ''}${route}, ${reader}`;
        const h = mk();
        const Parameters = passed ? { Parameters: { In: { Type: 'String' } } } : {};
        const secret = FORMS[form]!(passed ? { Ref: 'In' } : REF);
        const N = { Type: TYPES[type][0], Properties: { [TYPES[type][1]]: secret } };
        const run = async (d: string, extra: object = {}): Promise<string> => {
          const R = (from: unknown) => ({ R: READERS[reader]!(of(from), d), ...extra });
          if (route === 'same') return dep(h, 'q', { Resources: { N, ...R(node) } });
          if (route === 'nested') {
            const child = { ...Parameters, Resources: { N }, Outputs: { O: { Value: node } } };
            const Child = nested(child, passed ? { In: REF } : undefined);
            return dep(h, 'q', { Resources: { Child, ...R(get('Child', 'Outputs.O')) } }, child);
          }
          const isImport = route === 'import';
          const O = { Value: node, ...(isImport && { Export: { Name: 'o' } }) };
          const produced = await dep(h, 'q', { Resources: { N }, Outputs: { O } });
          const from = isImport
            ? { 'Fn::ImportValue': 'o' }
            : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
          return `${produced};${await dep(h, 'c', { Resources: R(from) })}`;
        };
        const F = {
          F: {
            Type: 'AWS::SSM::Parameter',
            DependsOn: 'R',
            Properties: { Type: 'String', Value: 'f' },
          },
        };
        expect(await run('a'), name).not.toContain('ERR');
        // A value that a producer shows as a reference may be sent once more, never replaced.
        expect(await run('a'), `${name}: unchanged`).toMatch(/^;?(update R)?$/);
        expect(await run('a'), `${name}: unchanged again`).toMatch(/^;?$/);
        expect(await run('b'), `${name}: another property edited`).toMatch(/^;?update R$/);
        h.refused.add('F');
        const failed = await run('c', F);
        h.refused.clear();
        expect(failed, `${name}: rolled back`).toContain('refused by AWS');
        expect(failed, `${name}: rolled back`).toMatch(/update R,update R$/);
        expect(await run('b'), `${name}: after the rollback`).toMatch(/^;?$/);
      }
});

const RUNS_AGAIN = (['queue', 'bucket'] as const).flatMap((type) =>
  Object.keys(FORMS).flatMap((form) =>
    Object.keys(READERS).map((reader) => ({ type, form, reader }))
  )
);
it.each(RUNS_AGAIN)(
  'the ARN of a $type named with a $form NoEcho value, a nested stack that runs again, $reader',
  async ({ type, form, reader }) => {
    const h = mk();
    const run = (d: string, x: string): Promise<string> => {
      const child = {
        Parameters: { In: { Type: 'String', NoEcho: true } },
        Resources: {
          X: READERS['inplace']!(x, 'x'),
          N: { Type: TYPES[type][0], Properties: { [TYPES[type][1]]: FORMS[form]!({ Ref: 'In' }) } },
        },
        Outputs: { O: { Value: get('N', 'Arn') } },
      };
      const Pw = { Type: 'String', NoEcho: true, Default: 'pwpwpwpw-pwone' };
      const Child = nested(child, { In: { Ref: 'Pw' } });
      const R = READERS[reader]!(get('Child', 'Outputs.O'), d);
      return dep(h, 'q', { Parameters: { Pw }, Resources: { Child, R } }, child);
    };
    expect(await run('a', 'v')).toBe('create X,create N,create R');
    expect(await run('a', 'v')).toBe('');
    expect(await run('a', 'w')).toBe('update X');
    expect(await run('b', 'w')).toBe('update R');
    expect(await run('b', 'y')).toBe('update X');
    expect(await run('b', 'y')).toBe('');
    const state = h.states.get('q') as { resources: Record<string, { properties: unknown }> };
    expect(state.resources['R']!.properties).toEqual(h.live.get('R'));
  }
);
