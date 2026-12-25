/**
 * What a producer's property is written from changes its source, and a reader takes the property
 * back through an attribute of any name. Whatever the source was, the reader ends with what a new
 * stack gets, no record holds the secret, and an unchanged redeploy sends nothing.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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
        VersionId: '00000000-0000-4000-8000-000000000001',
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
import { getLogger } from '../../../src/utils/logger.js';
import { PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';

Object.assign(VALUES, {
  db: 'alphaalpha-alphaone',
  other: 'bravobravo-bravotwo',
  beside: 'gammagamma-gammaone',
});
const reference = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
type Which = 'db' | 'other';

interface Written {
  value: unknown;
  parameters?: object;
  resources?: object;
}
const parameter = (Default: string, NoEcho?: true): Written => ({
  value: { Ref: 'In' },
  parameters: { In: { Type: 'String', Default, ...(NoEcho && { NoEcho }) } },
});
const PUBLIC = { db: 'plainplain-plainone', other: 'clearclear-cleartwo' };
const SOURCES = {
  'a parameter': (which: Which) => parameter(PUBLIC[which]),
  'a NoEcho parameter': (which: Which) => parameter(VALUES[which]!, true),
  'a parameter holding a reference': (which: Which) => parameter(reference(which)),
  'a literal': (which: Which): Written => ({ value: `lit${PUBLIC[which]}` }),
  'a reference': (which: Which): Written => ({ value: reference(which) }),
  'custom resource data': (which: Which): Written => ({
    value: { 'Fn::GetAtt': ['C', 'Secret'] },
    resources: { C: { Type: 'Custom::Token', Properties: { ServiceToken: 'arn:f', Which: which } } },
  }),
};
type Source = keyof typeof SOURCES;
const names = Object.keys(SOURCES) as Source[];
const isPublic = (source: Source): boolean =>
  source === 'a parameter' || source === 'a literal';

const select = (index: number, delimiter: string, value: unknown): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const PRODUCED = {
  'the value': (value: unknown) => value,
  'a piece of it': (value: unknown) => select(1, '-', value),
  'the value beside a secret': (value: unknown) => ({
    'Fn::Join': ['-', [value, reference('beside')]],
  }),
};
type Produced = keyof typeof PRODUCED;
const READERS = {
  whole: (read: unknown) => read,
  piece: (read: unknown) => select(0, '-', read),
  Join: (read: unknown) => ({ 'Fn::Join': ['/', ['pre', read]] }),
  Sub: (read: unknown) => ({ 'Fn::Sub': ['pre/${V}', { V: read }] }),
  Base64: (read: unknown) => ({ 'Fn::Base64': read }),
};
type Reader = keyof typeof READERS;
const ATTRIBUTES = ['Value', 'Alias', 'Url'];

interface Row {
  kms: boolean;
  produced: Produced;
  attribute: string;
  reader: Reader;
}
const rows: Row[] = [true, false].flatMap((kms) =>
  (Object.keys(PRODUCED) as Produced[]).flatMap((produced) =>
    ATTRIBUTES.flatMap((attribute) =>
      (Object.keys(READERS) as Reader[]).map((reader) => ({ kms, produced, attribute, reader }))
    )
  )
);
/** A producer is sent the text of a reference a parameter holds, which is no secret. */
const showsPublic = (source: Source, produced: Produced): boolean =>
  isPublic(source) || (source === 'a parameter holding a reference' && produced === 'the value');
/** The text of a reference is cut before it is resolved, and this one has no such piece. */
const written = (source: Source, produced: Produced): boolean =>
  !(source === 'a parameter holding a reference' && produced === 'a piece of it');

const ssm = (value: unknown): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value: value },
});
const templateOf = (row: Row, source: Source, which: Which): CloudFormationTemplate => {
  const { value, parameters, resources } = SOURCES[source](which);
  const read = READERS[row.reader]({ 'Fn::GetAtt': ['P', row.attribute] });
  return {
    ...(parameters && { Parameters: parameters }),
    Resources: { ...resources, P: ssm(PRODUCED[row.produced](value)), R: ssm(read) },
    Outputs: { O: { Value: read } },
  } as unknown as CloudFormationTemplate;
};
const started = (kms: boolean): Harness => {
  const h = secretSplitHarness();
  h.readsBack = true;
  h.echo = (properties) => ({
    ...properties,
    ...('Value' in properties && {
      Alias: properties['Value'],
      Url: `https://x/${String(properties['Value'])}`,
    }),
  });
  h.noEchoData = (properties) => ({ Secret: VALUES[String(properties['Which'])] });
  KMS.down = !kms;
  return h;
};
const live = (h: Harness, id = 'R'): unknown => h.live.get(id)!['Value'];
const SECRET_TEXT = Object.values(VALUES)
  .flatMap((value) => [value, ...value.split('-')])
  .flatMap((text) => [text, Buffer.from(text).toString('base64').slice(0, 8)]);
const leaks = (h: Harness): string[] => {
  const found: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (SECRET_TEXT.some((text) => value.includes(text))) found.push(path);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) walk(child, `${path}.${key}`);
    }
  };
  walk(h.states.get(PARENT)!.resources, 'resources');
  walk(h.states.get(PARENT)!.outputs, 'outputs');
  return found;
};

describe('a producer whose property is written from another source', () => {
  it.each(rows)('$produced, $attribute read $reader, KMS $kms', async (row) => {
    const problems: string[] = [];
    for (const from of names) {
      if (!written(from, row.produced)) continue;
      for (const to of names) {
        if (!written(to, row.produced)) continue;
        const at = `${from} -> ${to}`;
        const step = async (name: string, run: () => Promise<void>): Promise<boolean> => {
          try {
            await run();
          } catch (error) {
            problems.push(`${at}: ${name}: ${String((error as Error).cause ?? error).slice(0, 160)}`);
            return false;
          }
          return true;
        };
        const options = { captureObservedState: true };
        const fresh = started(row.kms);
        await fresh.deploy(templateOf(row, to, 'other'), options);
        const h = started(row.kms);
        if (!(await step('create', () => h.deploy(templateOf(row, from, 'db'), options)))) continue;
        problems.push(...leaks(h).map((path) => `${at}: first deploy: ${path} in the clear`));
        if (!(await step('same', () => h.deploy(templateOf(row, from, 'db'), options)))) continue;
        if (row.kms && h.sent.length > 0) problems.push(`${at}: resent ${h.sent.join()}`);
        if (!(await step('change', () => h.deploy(templateOf(row, to, 'other'), options)))) continue;
        // No table lists `Alias` and `Url`, so public text that moved is seen by the next deploy.
        const nextDeploy =
          row.attribute !== 'Value' && isPublic(from) && showsPublic(to, row.produced);
        if (live(h) !== live(fresh) && !nextDeploy) {
          problems.push(`${at}: R holds ${String(live(h))}`);
        }
        problems.push(...leaks(h).map((path) => `${at}: ${path} in the clear`));
        await step('after', () => h.deploy(templateOf(row, to, 'other'), options));
        if (live(h) !== live(fresh)) problems.push(`${at}: later R holds ${String(live(h))}`);
      }
    }
    // TABLE
    if (process.env.TABLE_OUT) (await import('node:fs')).appendFileSync(process.env.TABLE_OUT, [...new Set(problems)].map((x) => `${row.kms ? 'K' : 'k'} ${row.produced}|${row.attribute}|${row.reader}| ${x}\n`).join(''));
    expect([...new Set(problems)]).toEqual([]);
  });
});
