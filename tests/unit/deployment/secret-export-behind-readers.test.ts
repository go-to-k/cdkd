/**
 * A stack `q` exports an attribute that is built from a secret, and `c` imports it: which edits of
 * `q` are refused. A deploy that only a replacement or a nested stack makes final is judged before
 * AWS is called.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, warned: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(
      ['setLevel', 'debug', 'info', 'error'].map((name) => [name, vi.fn()])
    ),
    warn: (line: string) => void STORE.warned.push(line),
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
        const name = input.SecretId === 'db' ? 'alphaalpha' : 'gammagamma';
        return {
          SecretString: `${name}${version}-${name}tail`,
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

import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const FORMS: Record<string, (ref: string) => unknown> = {
  whole: (ref) => ref,
  joined: (ref) => ({ 'Fn::Join': ['', ['db=', ref, ';']] }),
  piece: (ref) => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', ref] }] }),
};
/** What stands between `P` and the export: the property that takes the secret, by type. */
const TYPES = {
  none: undefined,
  parameter: ['AWS::SSM::Parameter', 'Value'],
  queue: ['AWS::SQS::Queue', 'KmsMasterKeyId'],
  custom: ['Custom::Dsn', 'Text'],
  /** `P` stands in a nested stack, and `q` exports its output. */
  nested: undefined,
  /** The same, with a parameter that reads the output. */
  behindNested: ['AWS::SSM::Parameter', 'Value'],
} as const;
interface Edit {
  p?: string;
  k?: string;
  other?: boolean;
  text?: string;
  rotated?: boolean;
  removed?: boolean;
}
const EDITS: Record<string, Edit> = {
  nothing: {},
  'the description of P': { p: 'b' },
  'the description of K': { k: 'b' },
  'both descriptions': { p: 'b', k: 'b' },
  'the description of P, and a resource removed': { p: 'b', removed: true },
  'P after a rotation': { p: 'b', rotated: true },
  'K after a rotation': { k: 'b', rotated: true },
  'the secret P names': { other: true },
  'the secret P names, and a resource removed': { other: true, removed: true },
  'P after a rotation, and a resource removed': { p: 'b', rotated: true, removed: true },
  'the text around the secret in K': { text: 'dsn:' },
};
interface Row {
  form: string;
  type: keyof typeof TYPES;
  edit: string;
}
const rows: Row[] = Object.keys(FORMS).flatMap((form) =>
  (Object.keys(TYPES) as Row['type'][]).flatMap((type) =>
    Object.keys(EDITS).map((edit) => ({ form, type, edit }))
  )
);

type Pair = readonly [object, object?];
function producer({ form, type }: Row, edit: Edit): Pair {
  const secret = FORMS[form]!(`{{resolve:secretsmanager:${edit.other ? 'db2' : 'db'}}}`);
  const P = { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: secret, Description: edit.p ?? 'a' } };
  const between = TYPES[type];
  const inside = type === 'nested' || type === 'behindNested';
  const child = {
    Resources: { P },
    Outputs: { O: { Value: { 'Fn::GetAtt': ['P', type === 'nested' ? 'Dsn' : 'Value'] } } },
  };
  const TemplateURL = createHash('sha256').update(JSON.stringify(child)).digest('hex');
  const Child = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL } };
  const read = { 'Fn::GetAtt': inside ? ['Child', 'Outputs.O'] : ['P', 'Value'] };
  const K = between && {
    Type: between[0],
    Properties: {
      Description: edit.k ?? 'a',
      [between[1]]: edit.text ? { 'Fn::Join': ['', [edit.text, read]] } : read,
      ...(type === 'custom' && { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' }),
    },
  };
  const template = {
    Resources: {
      ...(inside ? { Child } : { P }),
      ...(K && { K }),
      ...(!edit.removed && { X: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'x' } } }),
    },
    Outputs: {
      O: {
        Value: type === 'nested' ? read : { 'Fn::GetAtt': [K ? 'K' : 'P', 'Dsn'] },
        Export: { Name: 'dsn' },
      },
    },
  };
  return inside ? [template, child] : [template];
}
const consumer = {
  Resources: {
    R: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { 'Fn::ImportValue': 'dsn' } } },
  },
};

async function run(h: Harness, stack: string, [template, child]: Pair): Promise<string> {
  h.stack = stack;
  try {
    await h.deploy(template as never, {}, child as never);
    return '';
  } catch (thrown) {
    let text = '';
    for (let at = thrown as Error | undefined; at; at = at.cause as Error | undefined) {
      text += `${at.message}\n`;
    }
    return text;
  }
}

/** Whether the export gives another value after the edit. */
const moves = ({ type }: Row, edit: Edit): boolean =>
  edit.other === true ||
  (edit.rotated === true && edit.p !== undefined) ||
  (edit.text !== undefined && TYPES[type] !== undefined);

function verdictOf(row: Row, edit: Edit): 'refused' | 'named' | 'deployed' {
  const { form, type } = row;
  const planned = edit.p !== undefined || edit.other === true;
  // Nothing tells before the deploy what a nested stack or a handler returns, and nothing undoes it.
  if (type === 'nested' && planned) return 'refused';
  if (type === 'custom' && planned && edit.removed) return 'refused';
  if (!moves(row, edit)) return 'deployed';
  // A piece under another attribute name is not known to follow the property: only a template that
  // gives another piece says so.
  if (form === 'piece' && type !== 'custom') {
    return edit.other === true && type !== 'behindNested' ? 'refused' : 'deployed';
  }
  return type === 'behindNested' && edit.text === undefined ? 'named' : 'refused';
}

describe('an export built from a secret behind another resource', () => {
  it.each(rows)('$form, $type: $edit', async (row) => {
    STORE.current = 1;
    const h = secretSplitHarness();
    h.readsBack = true;
    // A stack with a custom resource has an instance id.
    h.noEchoData = () => undefined;
    h.echo = (sent) => ({
      ...sent,
      Dsn: `pg://${String(sent['Text'] ?? sent['KmsMasterKeyId'] ?? sent['Value'])}@h`,
    });
    expect(await run(h, 'q', producer(row, {}))).toBe('');
    expect(await run(h, 'c', [consumer])).toBe('');
    const edit = EDITS[row.edit]!;
    if (edit.rotated) STORE.current = 2;
    STORE.warned.length = 0;
    const error = await run(h, 'q', producer(row, edit));
    const verdict = verdictOf(row, edit);
    if (verdict === 'refused') {
      // A handler is not sent a mask, as before.
      expect(error).toMatch(/would change or remove exports|custom resources read a/);
    } else expect(error).toBe('');
    const named = STORE.warned.filter((line) => line.includes('Another value was published for dsn'));
    expect(named).toHaveLength(verdict === 'named' ? 1 : 0);
    expect(JSON.stringify([...h.states])).not.toMatch(/alphaalpha\d|gammagamma\d/);
  });
});
