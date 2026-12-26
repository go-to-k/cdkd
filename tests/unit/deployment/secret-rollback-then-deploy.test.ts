/**
 * A deploy that fails, a rollback (whole, or cut short at any write), then a deploy: a mark for a
 * secret that may still be owed never fails that deploy, and no reader stays behind without being
 * named.
 */
import { expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));
const ROTATED = vi.hoisted(() => 'deltadelta-deltaone');
const WARNED = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (text: string) => void WARNED.push(text),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        const rotated = VALUES[input.SecretId] === ROTATED && input.VersionId?.endsWith('1') !== true;
        return {
          SecretString: VALUES[input.SecretId] === ROTATED && !rotated ? 'alphaalpha-alphaone' : VALUES[input.SecretId],
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${rotated ? 2 : 1}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message?: Uint8Array } }): Promise<unknown> {
      if (command.input.Message === undefined) {
        throw Object.assign(new Error('no key'), { name: 'NotFoundException' });
      }
      if (KMS.down) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'k').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { secretSplitHarness } from './_secret-split-harness.js';

Object.assign(VALUES, { db: 'alphaalpha-alphaone', other: 'bravobravo-bravotwo' });

type Which = 'db' | 'other';
type Stack = readonly [parent: object, child?: object];

const attr = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const ssm = (Value: unknown, Description = 'a', DependsOn?: string[]): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
  ...(DependsOn && { DependsOn }),
});
const custom = (More: string): object => ({
  Type: 'Custom::Token',
  Properties: { ServiceToken: 'arn:f', Which: VALUES[More]!.slice(0, 5), More },
});
const noEcho = (w: Which): object => ({
  Parameters: { S: { Type: 'String', NoEcho: true, Default: VALUES[w]! } },
});
const reference = (w: Which): string => `{{resolve:secretsmanager:${w}}}`;
const piece = (at: number, from: unknown = reference('db')): object => ({
  'Fn::Select': [at, { 'Fn::Split': ['-', from] }],
});
const errorText = (error: unknown): string => {
  const texts: string[] = [];
  for (let at = error as Error | undefined; at; at = at.cause as Error | undefined) texts.push(at.message);
  return texts.join(' <- ');
};

/** Resources beside `P` and its readers: the update that fails comes last. */
const last = (w: Which): object => ssm(w, 'a', ['R', 'Z']);
const flat =
  (P: (w: Which) => unknown, R: object, parameters: (w: Which) => object = () => ({})) =>
  (w: Which): Stack => [
    { ...parameters(w), Resources: { P: ssm(P(w)), R: ssm(R), Z: ssm(attr('R', 'Value')), W: last(w) } },
  ];
const nested =
  (output: string, given: (w: Which) => unknown, parameters?: (w: Which) => object) =>
  (w: Which): Stack => [
    {
      ...parameters?.(w),
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://s3.amazonaws.com/b/a.json', Parameters: { In: given(w) } },
        },
        R: ssm(attr('Child', 'Outputs.O')),
        Z: ssm(attr('R', 'Value')),
        W: last(w),
      },
    },
    {
      Parameters: { In: { Type: 'String', ...(parameters && { NoEcho: true }) } },
      Resources: { P: ssm({ Ref: 'In' }) },
      Outputs: { O: { Value: attr('P', output) } },
    },
  ];
const besidePublic =
  (reader: (w: Which) => object) =>
  (w: Which): Stack => [{ Resources: { P: custom(w), R: reader(w), Z: ssm('z'), W: last(w) } }];
const at = (w: Which): number => (w === 'db' ? 1 : 0);

const CASES: Record<string, (w: Which) => Stack> = {
  'a NoEcho parameter, a URL of it': flat(() => ({ Ref: 'S' }), attr('P', 'Url'), noEcho),
  'a NoEcho parameter, its nested alias': nested('Alias', () => ({ Ref: 'S' }), noEcho),
  'a NoEcho parameter, a nested URL of it': nested('Url', () => ({ Ref: 'S' }), noEcho),
  'a custom resource, beside a public edit': besidePublic((w) => ssm(attr('P', 'Secret'), w)),
  'a custom resource, a public tag': besidePublic((w) => ({
    Type: 'AWS::Lambda::Function',
    Properties: { Role: 'r', Tags: { a: attr('P', 'Secret'), b: w } },
  })),
  'a reference, a nested URL of it': nested('Url', reference),
  'a piece, a nested URL of it': nested('Url', (w) => piece(at(w))),
  'a piece, a URL of it': flat((w) => piece(at(w)), attr('P', 'Url')),
  'a piece the reader joins': (w) => [
    {
      Resources: {
        P: ssm(reference('db')),
        R: ssm(w === 'db' ? piece(1, attr('P', 'Value')) : { 'Fn::Join': ['', ['moved/', piece(1, attr('P', 'Value'))]] }, w),
        Z: ssm('z'),
        W: last(w),
      },
    },
  ],
};
const FAILURES = ['W refused', 'W lost', 'R refused', 'R lost', 'P refused', 'P lost'];
const HOWS = ['automatic', 'command', 'revert failed', 'automatic then command', ...Array.from({ length: 8 }, (_, n) => `killed at write ${n + 1}`)];
const ROWS = Object.keys(CASES)
  .flatMap((name) =>
    [true, false].flatMap((kms) =>
      [true, false].flatMap((readsBack) =>
        FAILURES.flatMap((failure) =>
          HOWS.flatMap((how) => (['db', 'other'] as const).map((next) => ({ name, kms, readsBack, failure, how, next })))
        )
      )
    )
  )
  .filter((_, n) => n % 7 === 0);

/** `P`'s own update timed out and `Secret` of an unchanged custom resource cannot be read again. */
const isUnseenCustomResource = (row: (typeof ROWS)[number]): boolean =>
  row.name.startsWith('a custom resource') && row.failure === 'P lost';

const refusedRows: string[] = [];

it.each(ROWS)('$name, KMS $kms, read back $readsBack, $failure, $how, then $next', async (row) => {
  const { name, kms, readsBack, failure, how, next } = row;
  const harness = () => {
    const h = secretSplitHarness();
    h.echo = (p) =>
      'Value' in p ? { ...p, Alias: p['Value'], Url: `https://h/${String(p['Value'])}` } : p;
    h.noEchoData = (p) => ({ Secret: VALUES[String(p['More'])] });
    return h;
  };
  const h = harness();
  h.readsBack = readsBack;
  const deploy = async (w: Which, options: object = {}, on = h): Promise<string> => {
    WARNED.length = 0;
    const [parent, child] = CASES[name]!(w);
    try {
      await on.deploy(parent as CloudFormationTemplate, { captureObservedState: true, ...options }, child as CloudFormationTemplate);
      return '';
    } catch (error) {
      return errorText(error);
    }
  };
  const rollback = (options: object): Promise<void> => h.rollback(options).catch(() => undefined);
  KMS.down = false;
  const wanted = harness();
  expect(await deploy(next, {}, wanted)).toBe('');
  expect(await deploy('db')).toBe('');
  KMS.down = !kms;

  const [id, kind] = failure.split(' ') as [string, string];
  const fault = kind === 'lost' ? h.appliedThenFailed : h.refused;
  fault.add(id);
  await deploy('other', { noRollback: !how.startsWith('automatic') });
  fault.clear();
  const write = /write (\d+)/.exec(how)?.[1];
  if (write !== undefined) {
    h.killedAtWrite = Number(write);
    await rollback({ revertFailed: true });
    delete h.killedAtWrite;
  }
  if (how !== 'automatic') {
    await rollback(write !== undefined || how === 'revert failed' ? { revertFailed: true } : {});
  }

  for (let deployed = 0; deployed < 2; deployed++) {
    const error = await deploy(next);
    if (error !== '' && deployed === 0) refusedRows.push(`${name}, read back ${String(readsBack)}`);
    const behind = ['P', 'R', 'Z'].filter(
      (r) => JSON.stringify(h.live.get(r)) !== JSON.stringify(wanted.live.get(r))
    );
    const said = [error, ...WARNED].join('\n');
    if (error === '' && !isUnseenCustomResource(row)) {
      expect(behind.filter((r) => !new RegExp(`\\b${r}\\b`).test(said)), said).toEqual([]);
    }
    expect(JSON.stringify([...h.live.values()])).not.toContain('***');
  }
}, 20_000);

it('only a value nothing can read again beside a public edit fails the deploy', () => {
  expect([...new Set(refusedRows)].sort()).toEqual([
    'a custom resource, a public tag, read back false',
    'a custom resource, beside a public edit, read back false',
  ]);
});
