/**
 * When a deploy runs a nested stack again only for an output its record holds as `***`: a reader
 * that is really sent starts it, one whose NoEcho value may only have moved does not.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({ one: 'alphaalpha-alphaone' }));
const KMS = vi.hoisted(() => ({ down: false }));

const warned = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (text: string) => void warned.push(text),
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
import { GRANDCHILD_PATH, secretSplitHarness, type Harness } from './_secret-split-harness.js';

const TOKEN = '{{resolve:secretsmanager:one}}';
const piece = (value: unknown): unknown => ({
  'Fn::Select': [0, { 'Fn::Split': ['-', value] }],
});
const parameter = (value: unknown, extra: object = {}): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value: value, ...extra },
});
const Out = { 'Fn::GetAtt': ['Child', 'Outputs.Out'] };
const nested = (parameters: object, extra: object = {}): object => ({
  Type: 'AWS::CloudFormation::Stack',
  ...extra,
  Properties: { TemplateURL: 'u', Parameters: parameters },
});
const inner = (output: unknown, resources: object = {}): CloudFormationTemplate =>
  ({
    Parameters: { In: { Type: 'String' }, Vpc: { Type: 'String', Default: 'd' } },
    Resources: { C: parameter('c'), ...resources },
    Outputs: { Out: { Value: output } },
  }) as unknown as CloudFormationTemplate;
const template = (resources: object, conditions?: object): CloudFormationTemplate =>
  ({
    Parameters: { Np: { Type: 'String', NoEcho: true, Default: 'nope' } },
    ...(conditions && { Conditions: conditions }),
    Resources: resources,
  }) as unknown as CloudFormationTemplate;
const OFF = { Off: { 'Fn::Equals': ['a', 'b'] } };
/** Whether the last deploy ran the nested stack. */
const ran = (h: Harness): boolean => h.plan.has('C');
const valueOf = (h: Harness, id: string): unknown => h.live.get(id)?.['Value'];

describe('a nested stack given a NoEcho parameter', () => {
  const PASSES: Record<string, [passed: unknown, output: unknown, of: (np: string) => string]> = {
    whole: [{ Ref: 'Np' }, { Ref: 'In' }, (np) => np],
    'a piece': [piece({ Ref: 'Np' }), { Ref: 'In' }, (np) => np.split('-')[0]!],
    'whole, cut by the child': [{ Ref: 'Np' }, piece({ Ref: 'In' }), (np) => np.split('-')[0]!],
  };
  const READS: Record<string, [unknown, (value: string) => string]> = {
    'the output': [Out, (value) => value],
    'the output in a text': [{ 'Fn::Sub': 'x/${Child.Outputs.Out}' }, (value) => `x/${value}`],
    'the output in a branch not taken': [{ 'Fn::If': ['Off', Out, 'plain'] }, () => 'plain'],
  };
  const rows = Object.keys(PASSES).flatMap((pass) =>
    Object.keys(READS).flatMap((read) => [1, 2].map((depth) => ({ pass, read, depth })))
  );
  const rig = ({ pass, read, depth }: (typeof rows)[number]) => {
    const [passed, output, of] = PASSES[pass]!;
    const [value, shown] = READS[read]!;
    const h = secretSplitHarness();
    const innermost = inner(output);
    const child =
      depth === 1
        ? innermost
        : inner(Out, {
            Child: nested({ In: { Ref: 'In' } }, { Metadata: { 'aws:asset:path': GRANDCHILD_PATH } }),
          });
    const deploy = (np: string, more: object = {}, description = 'a', options: object = {}) =>
      h.deploy(
        template(
          {
            Child: nested({ In: passed }),
            R: parameter(value, { Description: description }),
            S: parameter(value),
            ...more,
          },
          OFF
        ),
        { parameters: { Np: np }, ...options },
        child,
        depth === 1 ? undefined : innermost
      );
    return { h, deploy, value, expected: (np: string) => shown(of(np)), taken: !read.includes('not taken') };
  };

  it.each(rows)('$pass, $read, depth $depth, KMS usable', async (row) => {
    KMS.down = false;
    const { h, deploy, value, expected, taken } = rig(row);
    await deploy('nnbbvv-ccxxzz', { Z: parameter('1') });
    expect(valueOf(h, 'R')).toBe(expected('nnbbvv-ccxxzz'));
    for (const z of ['1', '1', '2']) {
      await deploy('nnbbvv-ccxxzz', { Z: parameter(z) });
      expect({ z, sent: h.sent, ran: ran(h) }).toEqual({ z, sent: z === '2' ? ['update Z'] : [], ran: false });
    }
    // The value is in no record, and only a stack that runs with it can give it.
    if (taken && row.depth === 2) {
      await expect(deploy('nnbbvv-ccxxzz', { Z: parameter('2') }, 'b')).rejects.toThrow();
      expect(h.sent).toEqual([]);
    } else {
      await deploy('nnbbvv-ccxxzz', { Z: parameter('2') }, 'b');
      expect({ sent: h.sent, ran: ran(h) }).toEqual({ sent: ['update R'], ran: taken });
      expect(valueOf(h, 'R')).toBe(expected('nnbbvv-ccxxzz'));
      await deploy('nnbbvv-ccxxzz', { Z: parameter('2'), N: parameter(value) }, 'b');
      expect({ sent: h.sent, ran: ran(h) }).toEqual({ sent: ['create N'], ran: taken });
      expect(valueOf(h, 'N')).toBe(expected('nnbbvv-ccxxzz'));
    }
    await deploy('other1-other2', { Z: parameter('2'), N: parameter(value) }, 'b');
    const news = row.depth === 1 ? 'update N' : 'create N';
    if (taken) expect([...h.sent].sort()).toEqual([news, 'update R', 'update S'].sort());
    for (const id of ['R', 'S', 'N']) expect(valueOf(h, id)).toBe(expected('other1-other2'));
    await deploy('other1-other2', { Z: parameter('2'), N: parameter(value) }, 'b');
    expect({ sent: h.sent, ran: ran(h) }).toEqual({ sent: [], ran: false });
  });

  it.each(rows)('$pass, $read, depth $depth, KMS not usable: every value is right', async (row) => {
    KMS.down = true;
    const { h, deploy, value, expected } = rig(row);
    await deploy('nnbbvv-ccxxzz');
    await deploy('nnbbvv-ccxxzz', {}, 'b');
    expect(valueOf(h, 'R')).toBe(expected('nnbbvv-ccxxzz'));
    await deploy('other1-other2', { N: parameter(value) }, 'b');
    for (const id of ['R', 'S', 'N']) expect(valueOf(h, id)).toBe(expected('other1-other2'));
  });

  it.each(rows.filter(({ read }) => read === 'the output in a text'))(
    '$pass, $read, depth $depth: what this deploy changes beside an unmoved value',
    async (row) => {
      KMS.down = false;
      const { h, deploy, value, expected } = rig(row);
      const kept = { S: { ...parameter(value), DeletionPolicy: 'Retain' } };
      await deploy('nnbbvv-ccxxzz');
      await deploy('nnbbvv-ccxxzz', kept);
      expect(h.sent).toEqual([]);
      expect(h.states.get('s')!.resources['S']!.deletionPolicy).toBe('Retain');
      await deploy('other1-other2', kept);
      expect(valueOf(h, 'S')).toBe(expected('other1-other2'));
    }
  );

  it.each([true, false])('a reader refused while the parameter moves is sent or named by the retry, noRollback %s', async (noRollback) => {
    KMS.down = false;
    for (const depth of [1, 2]) {
      const { h, deploy, expected } = rig({ pass: 'a piece', read: 'the output', depth });
      await deploy('nnbbvv-ccxxzz');
      h.refused.add('R');
      await expect(deploy('other1-other2', {}, 'a', { noRollback })).rejects.toThrow();
      h.refused.clear();
      if (depth === 2) {
        for (let i = 0; i < 2; i++) {
          warned.length = 0;
          await deploy('other1-other2');
          expect(warned.join('\n')).toMatch(/R: Value was not sent: cdkd cannot read Child\.Outputs\.Out/);
        }
        continue;
      }
      await deploy('other1-other2');
      expect(valueOf(h, 'R')).toBe(expected('other1-other2'));
      await deploy('other1-other2');
      expect({ sent: h.sent, ran: ran(h) }).toEqual({ sent: [], ran: false });
    }
  });

  it.each([1, 2])('a recreated reader of a value no record rebuilds is refused, depth %s', async (depth) => {
    KMS.down = false;
    const { h, deploy } = rig({ pass: 'a piece', read: 'the output', depth });
    await deploy('nnbbvv-ccxxzz');
    const recreateTargets = { stackName: 's', viaCcApi: new Set(['R']), viaSdkProvider: new Set() };
    await expect(
      deploy('nnbbvv-ccxxzz', {}, 'a', { recreateTargets, forceStatefulRecreation: true })
    ).rejects.toMatchObject({ cause: { message: expect.stringContaining('Child.Outputs.Out') } });
    expect(h.sent).toEqual([]);
    expect(valueOf(h, 'R')).toBe('nnbbvv');
  });

  it.each([true, false])('a reader that takes the parameter itself beside another nested output, KMS usable: %s', async (usable) => {
    KMS.down = !usable;
    const h = secretSplitHarness();
    const deploy = (np: string) =>
      h.deploy(
        template({
          Child: nested({ In: piece(TOKEN) }),
          R: parameter({ Ref: 'Np' }, { Description: Out }),
        }),
        { parameters: { Np: np } },
        inner({ Ref: 'In' })
      );
    await deploy('nnbbvv');
    await deploy('nnbbvv');
    expect(h.live.get('R')).toMatchObject({ Value: 'nnbbvv', Description: 'alphaalpha' });
    await deploy('other1');
    expect(h.live.get('R')).toMatchObject({ Value: 'other1', Description: 'alphaalpha' });
  });
});

describe('a nested stack given a value of another stack', () => {
  const producer = (outputs: object): unknown => ({ version: 8, stackName: 'p', region: 'us-east-1', resources: {}, outputs, lastModified: 1 });
  const exported = { 'Fn::ImportValue': 'pub' };
  const output = { 'Fn::GetStackOutput': { StackName: 'p', OutputName: 'pub' } };
  const IMPORTED: Record<string, { parameters: object; outputs: object }> = {
    'a public export beside the secret': { parameters: { In: TOKEN, Vpc: exported }, outputs: { pub: 'vpc-1' } },
    'a public output beside the secret': { parameters: { In: TOKEN, Vpc: output }, outputs: { pub: 'vpc-1' } },
    'the secret through an export': { parameters: { In: exported }, outputs: { pub: TOKEN } },
    'the secret through an output': { parameters: { In: output }, outputs: { pub: TOKEN } },
    'a masked export in a branch not taken': {
      parameters: { In: TOKEN, Vpc: { 'Fn::If': ['Off', { 'Fn::ImportValue': 'hidden' }, 'd'] } },
      outputs: { hidden: '***' },
    },
  };
  const rig = async (parameters: object, outputs: object, childOutput: unknown = piece({ Ref: 'In' }), more: object = {}) => {
    KMS.down = false;
    const h = secretSplitHarness();
    h.states.set('p', producer(outputs) as never);
    const made = (extra: object, description: string) =>
      template({ Child: nested(parameters), ...more, R: parameter(Out, { Description: description }), ...extra }, OFF);
    const child = inner(childOutput);
    return {
      h,
      deploy: (extra: object = {}, description = 'a') => h.deploy(made(extra, description), {}, child),
      diff: (extra: object = {}, description = 'a') => h.diff(made(extra, description), child),
    };
  };

  it.each(Object.entries(IMPORTED))('%s: an edited, a new and an unchanged reader', async (_name, given) => {
    const { h, deploy } = await rig(given.parameters, given.outputs);
    await deploy();
    expect(valueOf(h, 'R')).toBe('alphaalpha');
    await deploy();
    expect({ sent: h.sent, ran: ran(h) }).toEqual({ sent: [], ran: false });
    await deploy({}, 'b');
    expect(h.sent).toEqual(['update R']);
    await deploy({ N: parameter(Out) }, 'b');
    expect(h.sent).toEqual(['create N']);
    expect(valueOf(h, 'N')).toBe('alphaalpha');
    await deploy({ N: parameter(Out) }, 'b');
    expect({ sent: h.sent, ran: ran(h) }).toEqual({ sent: [], ran: false });
  });

  it('the child reads the export itself, named by its own parameter', async () => {
    const named = { 'Fn::Join': ['/', [piece({ Ref: 'In' }), { 'Fn::ImportValue': { Ref: 'Vpc' } }]] };
    const { h, deploy } = await rig({ In: TOKEN, Vpc: 'pub' }, { pub: 'vpc-1' }, named);
    await deploy();
    await deploy({ N: parameter(Out) }, 'b');
    expect(h.sent.sort()).toEqual(['create N', 'update R']);
    expect(valueOf(h, 'N')).toBe('alphaalpha/vpc-1');
  });

  it('an export recorded only as a mask still refuses a new reader before any operation', async () => {
    const { h, deploy } = await rig({ In: TOKEN, Vpc: exported }, { pub: 'vpc-1' });
    await deploy();
    h.states.set('p', producer({ pub: '***' }) as never);
    await expect(deploy({ N: parameter(Out) })).rejects.toThrow(/Fn::ImportValue 'pub'/);
    expect(h.sent).toEqual([]);
  });
});
