/**
 * A public value changed beside a secret a reader is still owed: it is sent, or the deploy says it was
 * not, and no old access key is deleted while a reader still uses it.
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

type Stack = readonly [parent: object, child?: object];
const attr = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
interface Edit { serial: number; pub: string }
const SOURCES = ['key', 'custom', 'noecho', 'child key', 'child custom', 'into child key', 'into child custom', 'into child noecho', 'inside child key', 'inside child custom'];
const PUBS = ['param', 'attr', 'literal'];
const PLACES = ['member', 'own key', 'joined', 'sub'];
const EVENTS = ['R refused', 'R lost', 'none refused, child W refused'];
const HOWS = ['no rollback', 'automatic', 'command', 'revert failed'];
const NEXTS = ['p2 at once', 'p1 then p2', 'p2 in the failed run', 'back with p2', 'back'];
const cross = <A, B>(as: readonly A[], bs: readonly B[]): Array<A & B> =>
  as.flatMap((a) => bs.map((b) => ({ ...a, ...b })));
const each = <K extends string, V>(key: K, values: readonly V[]): Array<Record<K, V>> =>
  values.map((value) => ({ [key]: value }) as Record<K, V>);
/** A nested stack that still owes its reader the parent's key: main deploys the earlier template. */
const goesBackAsMain = (r: { source: string; next: string; how: string; event: string }): boolean =>
  r.source === 'into child key' && r.next === 'back' && r.how === 'automatic' && r.event.startsWith('R ');
const ROWS = cross(
  cross(cross(each('source', SOURCES), each('pub', PUBS)), cross(each('place', PLACES), each('kms', [true, false]))),
  cross(cross(each('readsBack', [true, false]), each('event', EVENTS)), cross(each('how', HOWS), each('next', NEXTS)))
).filter((r) => (r.event.startsWith('none') ? /child/.test(r.source) && !/^child/.test(r.source) : true) && (r.how === 'no rollback' || r.next !== 'p2 in the failed run')).filter((r, at) => at % 41 === 0 || (r.source === 'child key' && r.event === 'R refused' && r.how === 'no rollback' && r.place === 'member' && r.pub === 'literal') || (goesBackAsMain(r) && r.place === 'member'));
it.each(ROWS)('$source $pub $place $kms $readsBack $event $how $next', async (row) => {
  const { source, pub, place, event, how, next } = row;
  KMS.down = !row.kms;
  const h = secretSplitHarness();
  h.readsBack = row.readsBack;
  let minted = 0;
  h.echo = (p) => ('Serial' in p ? { ...p, SecretAccessKey: `alphaalpha-key${(minted += 1)}` } : p);
  h.noEchoData = (p) => ({ Secret: `custom-${String(p['Which'])}` });
  const inside = source.startsWith('inside'), into = source.startsWith('into'), from = source.startsWith('child');
  const kind = source.split(' ').pop()!;
  const build = ({ serial, pub: P1 }: Edit): Stack => {
    const producer = kind === 'key' ? { K: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u', Serial: serial } } }
      : kind === 'custom' ? { K: { Type: 'Custom::Token', Properties: { ServiceToken: 'arn:f', Which: String(serial) } } } : {};
    const secret = kind === 'key' ? attr('K', 'SecretAccessKey') : kind === 'custom' ? attr('K', 'Secret') : { Ref: 'S' };
    const params: Record<string, object> = kind === 'noecho' ? { S: { Type: 'String', NoEcho: true, Default: `noecho-${serial}` } } : {};
    const both = inside || into;
    const p = pub === 'param' ? { Ref: 'Pub' } : pub === 'attr' ? attr('Q', 'Value') : P1;
    const Q = { Q: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: P1 } } };
    const reader = (s: object, v: unknown): object => {
      const Properties = place === 'member' ? { Environment: { Variables: { a: s, b: v } } }
        : place === 'own key' ? { Environment: { Variables: { a: s } }, Description: v }
        : place === 'joined' ? { Environment: { Variables: { a: { 'Fn::Join': ['|', [s, v]] } } } }
        : { Environment: { Variables: { a: { 'Fn::Sub': ['${s}|${v}', { s, v }] } } } };
      return { Type: 'AWS::Lambda::Function', Properties: { Role: 'r', ...Properties } };
    };
    const W = (d: string): object => ({ Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: String(serial) }, DependsOn: [d] });
    const child = (Parameters?: object): object => ({ Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: `https://s3.amazonaws.com/b/${inside ? serial : 'a'}.json`, ...(Parameters && { Parameters }) } });
    const top = { ...params, ...(pub === 'param' && { Pub: { Type: 'String', Default: P1 } }) };
    const more = pub === 'attr' ? Q : {};
    if (!both && !from) return [{ Parameters: top, Resources: { ...more, ...producer, R: reader(secret, p) } }];
    if (from) return [{ Parameters: top, Resources: { ...more, Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: `https://s3.amazonaws.com/b/${serial}.json` } }, R: reader(attr('Child', 'Outputs.O'), p) } }, { Resources: producer, Outputs: { O: { Value: secret } } }];
    if (into) {
      const [In, Mix] = place === 'joined' ? [{ 'Fn::Join': ['|', [secret, p]] }, 'x'] : place === 'sub' ? [{ 'Fn::Sub': ['${s}|${v}', { s: secret, v: p }] }, 'x'] : [secret, p];
      const whole = place === 'joined' || place === 'sub';
      return [{ Parameters: top, Resources: { ...more, ...producer, Child: child({ In, Mix }) } },
        { Parameters: { In: { Type: 'String', NoEcho: true }, Mix: { Type: 'String' } }, Resources: { R: whole ? { Type: 'AWS::Lambda::Function', Properties: { Role: 'r', Environment: { Variables: { a: { Ref: 'In' } } }, Description: { Ref: 'Mix' } } } : reader({ Ref: 'In' }, { Ref: 'Mix' }), W: W('R') } }];
    }
    return [{ Parameters: top, Resources: { ...more, Child: child({ Mix: p }) } },
      { Parameters: { Mix: { Type: 'String' } }, Resources: { ...producer, R: reader(secret, { Ref: 'Mix' }), W: W('R') } }];
  };
  const run = async (at: Edit, options: object = {}): Promise<string> => {
    WARNED.length = 0;
    const [parent, nested] = build(at);
    try { await h.deploy(parent as CloudFormationTemplate, { captureObservedState: true, ...options }, nested as CloudFormationTemplate); return ''; }
    catch (error) { const t: string[] = []; for (let e = error as Error | undefined; e; e = e.cause as Error | undefined) t.push(e.message); return t.join(' <- '); }
  };
  const live = (): string => JSON.stringify(h.live.get('R') ?? {});
  const lookup = (id: string): Record<string, unknown> | undefined => {
    const record = [...h.states.values()].map((s) => s.resources[id]).find((r) => r); return record && h.copies.get(record.physicalId); };
  const secretNow = (serial: number): string => kind === 'key' ? String(lookup('K')?.['SecretAccessKey']) : `${kind}-${serial}`;
  const deadKey = (): boolean => { const m = /alphaalpha-key\d+/.exec(live()); return !!m && ![...h.copies.values()].some((c) => c['SecretAccessKey'] === m[0]); };
  const first = await run({ serial: 1, pub: 'p1' });
  if (first !== '') { throw new Error(first); }
  const fault = event === 'R lost' ? h.appliedThenFailed : h.refused;
  fault.add(event.startsWith('none') ? 'W' : 'R');
  const failed = await run({ serial: 2, pub: next === 'p2 in the failed run' ? 'p2' : 'p1' }, { noRollback: how !== 'automatic' });
  fault.clear();
  expect(failed).not.toBe('');
  if (how === 'command' || how === 'revert failed') {
    await h.rollback(how === 'command' ? {} : { revertFailed: true }).catch(() => {});
  }
  expect(deadKey(), 'the failed run deleted a key in use').toBe(false);
  const at = next.startsWith('back') ? { serial: 1, pub: next === 'back' ? 'p1' : 'p2' } : { serial: 2, pub: next.startsWith('p1') ? 'p1' : 'p2' };
  const go = async (to: Edit): Promise<void> => {
    const error = await run(to);
    const right = live().includes(to.pub) && live().includes(secretNow(to.serial));
    if (goesBackAsMain(row)) expect(error).toBe('');
    if (error === '') expect(live()).toContain(to.pub);
    if (!right) expect([error, ...WARNED].join('\n')).toMatch(/\b(R|Child)\b/);
    expect(deadKey(), 'deleted a key in use').toBe(false);
  };
  await go(at);
  for (let i = 0; i < 2; i += 1) await go(next === 'p1 then p2' ? { serial: 2, pub: 'p2' } : at);
});

it.each(
  cross(cross(each('kms', [true, false]), each('readsBack', [true, false])), each('order', ['reversed', 'as sent']))
)(
  'a list that holds the text of a reference beside a real one, returned $order: masked in its readers, KMS $kms, read back $readsBack',
  async (row) => {
    Object.assign(VALUES, { db: 'alphaalpha-alphaone', other: 'bravobravo-bravotwo' });
    KMS.down = !row.kms;
    const h = secretSplitHarness();
    h.readsBack = row.readsBack;
    h.echo = (p) =>
      Array.isArray(p['List']) && row.order === 'reversed' ? { ...p, List: [...(p['List'] as unknown[])].reverse() } : p;
    const at = row.order === 'reversed' ? 0 : 2;
    const template = {
      Parameters: { In: { Type: 'String', Default: '{{resolve:secretsmanager:db}}' } },
      Resources: {
        P: { Type: 'AWS::X::P', Properties: { List: [{ Ref: 'In' }, 'public-one', '{{resolve:secretsmanager:other}}'] } },
        R: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { 'Fn::Select': [at, attr('P', 'List')] } } },
      },
      Outputs: { O: { Value: { 'Fn::Join': [',', attr('P', 'List')] } } },
    };
    for (let i = 0; i < 3; i += 1) {
      await h.deploy(template as CloudFormationTemplate, { captureObservedState: true });
      if (i > 0) expect(h.sent).toEqual([]);
      const state = JSON.stringify([...h.states.values(), h.journal, ...h.journals]);
      for (const secret of [VALUES['db']!, VALUES['other']!]) expect(state).not.toContain(secret);
    }
  }
);
