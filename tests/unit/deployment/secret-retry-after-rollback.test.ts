/**
 * After a rollback, a retry may refuse a reader only where AWS holds another value for it than the
 * template asks. A sample of every combination: each run also deploys the same template three times.
 */
import { expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));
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
      send: async (command: { input: { SecretId: string } }) => ({
        SecretString: VALUES[command.input.SecretId],
        ARN: `arn:${command.input.SecretId}`,
        VersionId: `00000000-0000-4000-8000-000000000001`,
      }),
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

const FIRST = 'alphaalpha-alphaone';
Object.assign(VALUES, { db: FIRST, other: 'bravobravo-bravotwo' });
type Stack = readonly [parent: object, child?: object];
const reference = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
const attr = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const ssm = (Value: unknown, Description = 'a', DependsOn?: string[]): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
  ...(DependsOn && { DependsOn }),
});
const custom = (Which: string): object => ({
  Type: 'Custom::Token',
  Properties: { ServiceToken: 'arn:f', Which },
});
const child = (edit: string, In: unknown): object => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: `https://s3.amazonaws.com/b/${edit}.json`, Parameters: { In } },
});
const noEchoParameter = (name: string, which: string): object => ({
  Parameters: { [name]: { Type: 'String', NoEcho: true, Default: VALUES[which]! } },
});
const NO_ECHO = { Parameters: { In: { Type: 'String', NoEcho: true } } };
const PLAIN = { Parameters: { In: { Type: 'String' } } };
const firstPart = (value: unknown): object => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', value] }] });

/** Where the secret comes from, and which expression reads it. */
const SOURCES: Record<
  string,
  { read: object; value: (which: string) => string; stack: (which: string, readers: object) => Stack }
> = {
  'a NoEcho parameter': {
    read: { Ref: 'S' },
    value: (which) => VALUES[which]!,
    stack: (which, readers) => [{ ...noEchoParameter('S', which), Resources: readers }],
  },
  'a NoEcho parameter, inside a nested stack': {
    read: { Ref: 'In' },
    value: (which) => VALUES[which]!,
    stack: (which, readers) => [
      { ...noEchoParameter('S', which), Resources: { Child: child(which, { Ref: 'S' }) } },
      { ...NO_ECHO, Resources: readers },
    ],
  },
  'a custom resource': {
    read: attr('P', 'Secret'),
    value: (which) => VALUES[which]!,
    stack: (which, readers) => [{ Resources: { P: custom(which), ...readers } }],
  },
  'a custom resource, inside a nested stack': {
    read: attr('P', 'Secret'),
    value: (which) => VALUES[which]!,
    stack: (which, readers) => [
      { Resources: { Child: child(which, 'public') } },
      { ...PLAIN, Resources: { P: custom(which), ...readers } },
    ],
  },
  'an attribute under another name': {
    read: attr('P', 'Url'),
    value: (which) => `https://h/${VALUES[which]!}`,
    stack: (which, readers) => [{ Resources: { P: ssm(reference(which)), ...readers } }],
  },
  'a piece of a whole secret': {
    read: attr('P', 'Url'),
    value: (which) => `https://h/${which === 'db' ? VALUES['db']! : VALUES['db']!.split('-')[0]!}`,
    stack: (which, readers) => [
      {
        Resources: {
          P: ssm(which === 'db' ? reference('db') : firstPart(reference('db'))),
          ...readers,
        },
      },
    ],
  },
  'an attribute under another name, of a reference, inside a nested stack': {
    read: attr('P', 'Url'),
    value: (which) => `https://h/${VALUES[which]!}`,
    stack: (which, readers) => [
      { Resources: { Child: child(which, 'public') } },
      { ...PLAIN, Resources: { P: ssm(reference(which)), ...readers } },
    ],
  },
  'a piece of a reference, inside a nested stack': {
    read: firstPart(attr('P', 'Alias')),
    value: (which) => VALUES[which]!.split('-')[0]!,
    stack: (which, readers) => [
      { Resources: { Child: child(which, 'public') } },
      { ...PLAIN, Resources: { P: ssm(reference(which)), ...readers } },
    ],
  },
  "a nested stack's NoEcho parameter": {
    read: attr('Child', 'Outputs.O'),
    value: (which) => VALUES[which]!,
    stack: (which, readers) => [
      { ...noEchoParameter('S', which), Resources: { Child: child('a', { Ref: 'S' }), ...readers } },
      { ...NO_ECHO, Resources: { P: ssm({ Ref: 'In' }) }, Outputs: { O: { Value: attr('P', 'Value') } } },
    ],
  },
  "a nested stack's custom resource": {
    read: attr('Child', 'Outputs.O'),
    value: (which) => VALUES[which]!,
    stack: (which, readers) => [
      { Resources: { Child: child(which, 'public'), ...readers } },
      { ...PLAIN, Resources: { P: custom(which) }, Outputs: { O: { Value: attr('P', 'Secret') } } },
    ],
  },
};
const SHAPES: Record<string, { of: (read: object) => unknown; value: (value: string) => string }> = {
  whole: { of: (read) => read, value: (value) => value },
  base64: { of: (read) => ({ 'Fn::Base64': read }), value: (v) => Buffer.from(v).toString('base64') },
  joined: { of: (read) => ({ 'Fn::Join': ['', ['token-', read]] }), value: (value) => `token-${value}` },
};
/** What stops the deploy of the new template, and how it is rolled back. */
const EVENTS = ['W refused', 'R refused', 'R lost', 'P refused'];
const ROLLBACKS = ['automatic', 'command', 'revert failed'];
const NEXT = ['the new template', 'the original template'];

const cross = <A, B>(as: readonly A[], bs: readonly B[]): Array<A & B> =>
  as.flatMap((a) => bs.map((b) => ({ ...a, ...b })));
const each = <K extends string, V>(key: K, values: readonly V[]): Array<Record<K, V>> =>
  values.map((value) => ({ [key]: value }) as Record<K, V>);
const ROWS = cross(
  cross(
    cross(each('source', Object.keys(SOURCES)), each('shape', Object.keys(SHAPES))),
    cross(cross(each('kms', [true, false]), each('readsBack', [true, false])), each('edited', [true, false]))
  ),
  cross(cross(each('event', EVENTS), each('how', ROLLBACKS)), each('next', NEXT))
).filter((row, at) => !(row.event === 'P refused' && row.source.startsWith('a NoEcho')) && at % 11 === 0);

it.each(ROWS)(
  'after a rollback only a reader that holds another value is refused: $source, $shape, KMS $kms, read back $readsBack, reader edited $edited, $event, $how, $next',
  async (row) => {
    const { source, shape, event, how, next } = row;
    VALUES['db'] = FIRST;
    KMS.down = !row.kms;
    const h = secretSplitHarness();
    h.readsBack = row.readsBack;
    h.echo = (properties) =>
      'Value' in properties
        ? { ...properties, Alias: properties['Value'], Url: `https://h/${String(properties['Value'])}` }
        : properties;
    h.noEchoData = (properties) => ({ Secret: VALUES[String(properties['Which'])] });
    const { read, value, stack } = SOURCES[source]!;
    const { of, value: shaped } = SHAPES[shape]!;
    const template = (which: string): Stack =>
      stack(which, {
        R: ssm(of(read), row.edited ? which : 'a'),
        Z: ssm(attr('R', 'Value')),
        W: ssm('public', which, ['R', 'Z']),
      });
    const tried = async (act: () => Promise<void>): Promise<string> => {
      WARNED.length = 0;
      try {
        await act();
        return '';
      } catch (error) {
        const texts: string[] = [];
        for (let at = error as Error | undefined; at; at = at.cause as Error | undefined) {
          texts.push(at.message);
        }
        return texts.join(' <- ');
      }
    };
    const run = (which: string, options: object = {}): Promise<string> => {
      const [parent, nested] = template(which);
      return tried(() =>
        h.deploy(
          parent as CloudFormationTemplate,
          { captureObservedState: true, ...options },
          nested as CloudFormationTemplate
        )
      );
    };
    expect(await run('db')).toBe('');
    const [id, what] = event.split(' ') as [string, string];
    const fault = what === 'lost' ? h.appliedThenFailed : h.refused;
    fault.add(id);
    const failed = await run('other', { noRollback: how !== 'automatic' });
    expect(failed).not.toBe('');
    fault.clear();
    if (how !== 'automatic') {
      await tried(() => h.rollback(how === 'command' ? {} : { revertFailed: true }));
    }
    const which = next === 'the new template' ? 'other' : 'db';
    const right = shaped(value(which));
    const behind = (): string[] => ['R', 'Z'].filter((r) => h.live.get(r)?.['Value'] !== right);
    for (let deploys = 0; deploys < 3; deploys++) {
      const held = behind();
      const error = await run(which);
      expect(error === '' || held.length > 0, `refused although AWS holds the value: ${error}`).toBe(true);
      if (error === '' && source.includes('of a reference')) expect(behind()).toEqual([]);
      // Without the key for its MAC, a NoEcho parameter is sent on every deploy, as on main.
      if (error === '' && deploys > 0 && (row.kms || !source.includes('NoEcho parameter'))) {
        expect(h.sent).toEqual([]);
      }
      const state = JSON.stringify([...h.states.values(), h.journal, ...h.journals]);
      for (const secret of [FIRST, VALUES['other']!]) expect(state).not.toContain(secret);
    }
  }
);
