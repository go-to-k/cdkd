/** Text around a masked value inside a nested stack, after a rollback that could not put it back. */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { noteUnfinishedNestedStacks } from '../../../src/deployment/deploy-engine/reverted-nested-runs.js';
import { HANDLER, SERVICE, TwinWorld, type Json } from './_secret-twin-world.js';

const SECRET = 'QZXWfirst9738';
const service = (name: string, text: unknown, more: Json = {}, beside: unknown[] = ['b']): Json => ({
  Type: SERVICE,
  Properties: {
    ServiceName: name,
    Password: text,
    SourceConfiguration: { Variables: beside.map((Value, at) => ({ Name: `v${at}`, Value })) },
  },
  ...more,
});
const producer: Json = {
  Parameters: { Secret: { Type: 'String', NoEcho: true, Default: SECRET } },
  Resources: { Beside: service('beside', 'public') },
  Outputs: {
    Key: { Value: { Ref: 'Secret' }, Export: { Name: 'mask-key' } },
    Public: { Value: 'elsewhere', Export: { Name: 'public-key' } },
  },
};
const { Export: _export, ...key } = (producer['Outputs'] as Record<string, Json>)['Key']!;
const nestedProducer: Json = { ...producer, Outputs: { Key: key } };

interface Case {
  read: unknown;
  /** The stacks and the parameters of the nested stack that reads the value. */
  given?: Json;
  /** What another property of the reader holds. */
  beside?: unknown;
  /** Its list holds a secret, too. */
  alsoSecret?: true;
  /** The reader is in the parent, not in a nested stack. */
  inParent?: true;
  putBack: boolean;
  /** Its nested stack cannot run, which every deploy says. */
  skipped?: true;
  /** Only a deploy with the other stack has every value: until then each deploy says so. */
  withOther?: true;
  /** The reader is planned already, so a deploy without the other stack is refused. */
  refused?: true;
}
const CASES: Record<string, Case> = {
  'Fn::ImportValue': { read: { 'Fn::ImportValue': 'mask-key' }, putBack: false, withOther: true },
  'Fn::GetStackOutput': {
    read: { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'Key' } },
    putBack: false,
    withOther: true,
  },
  'a parameter given a nested output': {
    read: { Ref: 'Given' },
    given: { Given: { 'Fn::GetAtt': ['C', 'Outputs.Key'] } },
    putBack: true,
  },
  'a parameter in the branch taken, another stack in the other': {
    read: { 'Fn::If': ['Always', { Ref: 'Given' }, { 'Fn::ImportValue': 'mask-key' }] },
    given: { Given: { 'Fn::GetAtt': ['C', 'Outputs.Key'] } },
    putBack: true,
  },
  'a parameter, beside a public value of another stack': {
    read: { Ref: 'Given' },
    given: { Given: { 'Fn::GetAtt': ['C', 'Outputs.Key'] } },
    beside: { 'Fn::ImportValue': 'public-key' },
    putBack: true,
  },
  'a parameter given the value of another stack': {
    read: { Ref: 'Given' },
    given: { Given: { 'Fn::ImportValue': 'mask-key' } },
    putBack: false,
    skipped: true,
  },
  'a nested output, in one list with a public value of another stack and a secret': {
    read: { 'Fn::GetAtt': ['C', 'Outputs.Key'] },
    given: {},
    beside: { 'Fn::ImportValue': 'public-key' },
    alsoSecret: true,
    inParent: true,
    putBack: true,
  },
  'a parameter, in one list with a public value of another stack and a secret': {
    read: { Ref: 'Given' },
    given: { Given: { 'Fn::GetAtt': ['C', 'Outputs.Key'] } },
    beside: { 'Fn::ImportValue': 'public-key' },
    alsoSecret: true,
    putBack: true,
  },
  'a parameter, beside a masked value of another stack': {
    read: { Ref: 'Given' },
    given: { Given: { 'Fn::GetAtt': ['C', 'Outputs.Key'] } },
    beside: { 'Fn::ImportValue': 'mask-key' },
    putBack: true,
    refused: true,
  },
};

let world: TwinWorld;
afterEach(() => world.dispose());

function publish({ read, given, beside, alsoSecret, inParent }: Case, text: unknown, attempt: number): void {
  const files: Record<string, Json> = {};
  const nested = (template: Json, Parameters: Json = {}): Json => {
    const file = `${createHash('sha256').update(JSON.stringify(template)).digest('hex')}.json`;
    files[file] = template;
    return {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: `https://s3.amazonaws.com/assets/${file}`, Parameters },
      Metadata: { 'aws:asset:path': file },
    };
  };
  const value = text === 'public' ? text : { 'Fn::Join': ['', [text, read]] };
  const reader = {
    ...(given && { Parameters: { Given: { Type: 'String', NoEcho: true } } }),
    Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
    Resources: { L: service('inner', value, {}, [beside ?? 'b', ...(alsoSecret ? [read] : [])]) },
  };
  const R = {
    Resources: {
      ...(given && { C: nested(nestedProducer) }),
      ...(inParent ? reader.Resources : { N: nested(reader, given) }),
      Last: service('last', `a${attempt}`, { DependsOn: [inParent ? 'L' : 'N'] }),
    },
  };
  world.writeApp({ P: producer, R } as never, files as never, ['P', 'R'] as never);
}

const inner = (): unknown =>
  [...world.live.values()].find((model) => (model as Json)['ServiceName'] === 'inner')?.['Password'];

describe.each(Object.entries(CASES))('%s', (_name, given) => {
  it.each([
    ['the deploy itself', 'two-'],
    ['cdkd rollback', 'two-'],
    ['the deploy itself', 'public'],
    ['cdkd rollback', 'public'],
  ])('rolled back by %s from %s', { timeout: 60_000 }, async (by, text) => {
    world = new TwinWorld();
    const deploy = (...args: string[]) => world.run('deploy', [...args, '--yes']);
    publish(given, 'one-', 0);
    expect((await deploy('--all')).exitCode).toBe(0);
    expect(inner()).toBe(`one-${SECRET}`);
    publish(given, text, 1);
    world.refused.add('last');
    const keep = by === 'cdkd rollback' ? ['--no-rollback'] : [];
    expect((await deploy('--all', ...keep)).exitCode).toBe(1);
    world.refused.clear();
    if (by === 'cdkd rollback') expect((await world.run('rollback', ['R', '--yes'])).exitCode).toBe(0);
    const left = text === 'public' ? text : `${text}${SECRET}`;
    expect(inner()).toBe(left);

    publish(given, 'one-', 0);
    if (given.refused) {
      const alone = await deploy('R', '--exclusively');
      expect(alone.exitCode).toBe(1);
      expect(alone.lines.join('\n')).toMatch(/Failed to update L: .*'mask-key' \(producer P/);
      expect(alone.lines.join('\n')).not.toContain('may still hold the value');
      expect(inner()).toBe(left);
      expect((await deploy('--all')).exitCode).toBe(0);
      expect(inner()).toBe(`one-${SECRET}`);
    }
    const notRun: number[] = [];
    const warned: number[] = [];
    const sent: number[] = [];
    for (const _ of [1, 2, 3]) {
      world.sent.splice(0);
      const { exitCode, lines } = await deploy('R', '--exclusively');
      expect(exitCode).toBe(0);
      expect(inner()).toBe(given.putBack ? `one-${SECRET}` : left);
      expect(JSON.stringify(world.sent)).not.toContain('***');
      sent.push(world.sent.filter((model) => (model as Json)['ServiceName'] === 'inner').length);
      notRun.push(lines.filter((line) => line.includes('N: its resources may still hold')).length);
      warned.push(lines.filter((line) => line.includes('L: Password may still hold')).length);
    }
    expect(sent).toEqual([given.putBack && !given.refused ? 1 : 0, 0, 0]);
    expect(warned).toEqual(given.withOther ? [1, 1, 1] : [0, 0, 0]);
    expect(notRun).toEqual(given.skipped ? [1, 1, 1] : [0, 0, 0]);
    if (!given.withOther) return;
    expect((await deploy('--all')).exitCode).toBe(0);
    expect(inner()).toBe(`one-${SECRET}`);
    world.sent.splice(0);
    const settled = await deploy('R', '--exclusively');
    expect(settled.exitCode).toBe(0);
    expect(settled.lines.join('\n')).not.toContain('may still hold');
    expect(world.sent).toEqual([]);
  });
});

/** What reads C, whose own rollback left a value, beside the masked value of another stack. */
const READERS = {
  'a resource': [],
  'a resource that also reads one the deploy changes': ['tagged'],
  'a resource, through another nested stack': ['through'],
  'a nested stack': ['nested'],
  'a nested stack that a new resource reads': ['nested', 'new'],
  'a nested stack that reads no other': ['nested', 'only', 'read'],
  'a nested stack that reads no other, and that a new resource reads': ['nested', 'only', 'new'],
} satisfies Record<string, string[]>;
type Reader = keyof typeof READERS;

function publishReader(reader: Reader, text: string, attempt: number, rotated?: string): void {
  const has = (part: string): boolean => (READERS[reader] as string[]).includes(part);
  const files: Record<string, Json> = {};
  const nested = (template: Json, Parameters: Json = {}): Json => {
    const file = `${createHash('sha256').update(JSON.stringify(template)).digest('hex')}.json`;
    files[file] = template;
    return {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: `https://s3.amazonaws.com/assets/${file}`, Parameters },
      Metadata: { 'aws:asset:path': file },
    };
  };
  const around = (name: string): Json => ({ 'Fn::Join': ['', [text, { Ref: name }]] });
  const secret = { Type: 'String', NoEcho: true };
  const elsewhere = { 'Fn::ImportValue': 'mask-key' };
  const output = (id: string, name = 'Key'): Json => ({ 'Fn::GetAtt': [id, `Outputs.${name}`] });
  const Resources: Json = {
    ...(!has('only') && {
      C: nested({ ...nestedProducer, Resources: { T: service('source', around('Secret')) } }),
    }),
  };
  if (has('nested')) {
    const template = {
      Parameters: { E: secret, G: secret },
      Resources: { L: service('inner', around('E'), {}, [{ Ref: 'G' }]) },
      Outputs: { X: { Value: { Ref: 'E' } } },
    };
    Resources['N'] = nested(template, { E: elsewhere, G: has('only') ? 'g' : output('C') });
    if (has('read')) Resources['Reads'] = service('reads', output('N', 'X'));
  } else {
    const M = {
      Parameters: { G: secret },
      Resources: { Middle: service('middle', 'x') },
      Outputs: { Key: { Value: { Ref: 'G' } } },
    };
    if (has('through')) Resources['M'] = nested(M, { G: output('C') });
    if (has('tagged')) Resources['B'] = service('tagged', `b${attempt}`);
    Resources['L'] = service('inner', { Ref: 'Own' }, {}, [
      output(has('through') ? 'M' : 'C'),
      elsewhere,
      ...(has('tagged') ? [{ Ref: 'B' }] : []),
    ]);
  }
  if (has('new') && attempt === 2) {
    Resources['Early'] = service('early', 'x');
    Resources['New'] = service('new', output('N', 'X'), { DependsOn: ['Early'] });
  }
  const DependsOn = Object.keys(Resources).filter((id) => id !== 'New' && id !== 'Early');
  Resources['Last'] = service('last', `a${attempt % 2}`, { DependsOn });
  const Parameters = { Own: { ...secret, Default: rotated ?? 'own-first' } };
  world.writeApp({ P: producer, R: { Parameters, Resources } } as never, files as never, ['P', 'R'] as never);
}

const passwordOf = (name: string): unknown =>
  [...world.live.values()].find((model) => (model as Json)['ServiceName'] === name)?.['Password'];

/** Leaves the text of the resource in C, and in N, as a rolled-back deploy sent it. */
async function leaveReverted(reader: Reader) {
  world = new TwinWorld();
  const deploy = (...args: string[]) => world.run('deploy', [...args, '--yes']);
  publishReader(reader, 'one-', 0);
  expect((await deploy('--all')).exitCode).toBe(0);
  publishReader(reader, 'two-', 1);
  world.refused.add('last');
  expect((await deploy('--all')).exitCode).toBe(1);
  world.refused.clear();
  expect(passwordOf(reader.includes('reads no other') ? 'inner' : 'source')).toBe(`two-${SECRET}`);
  world.sent.splice(0);
  return deploy;
}

it.each<Reader>([
  'a resource',
  'a resource that also reads one the deploy changes',
  'a resource, through another nested stack',
  'a nested stack',
])(
  'a nested stack is not run to put a value back where %s would be refused',
  { timeout: 60_000 },
  async (reader) => {
    const deploy = await leaveReverted(reader);
    publishReader(reader, 'one-', 2);
    for (const _ of [1, 2, 3]) {
      const { exitCode, lines } = await deploy('R', '--exclusively');
      expect(exitCode).toBe(0);
      expect(passwordOf('source')).toBe(`two-${SECRET}`);
      expect(world.sent.filter((model) => !['last', 'tagged'].includes((model as Json)['ServiceName'] as string))).toEqual([]);
      const by = reader === 'a nested stack' ? 'N' : 'L';
      const why = lines.join('\n').split('C: its resources may still hold')[1] ?? '';
      expect(why).toContain('cdkd would refuse a deploy that does');
      expect(why).toMatch(new RegExp(`\\b${by} (→|->|reads|:)`));
      expect(lines.some((line) => line.includes('N: its resources may still hold'))).toBe(by === 'N');
      expect(lines.join('\n')).not.toContain('it is deployed again even if');
    }
    expect((await deploy('--all')).exitCode).toBe(0);
    expect(passwordOf('source')).toBe(`one-${SECRET}`);
    if (reader === 'a nested stack') expect(passwordOf('inner')).toBe(`one-${SECRET}`);
    const settled = await deploy('R', '--exclusively');
    expect(settled.exitCode).toBe(0);
    expect(settled.lines.join('\n')).not.toContain('may still hold');
  }
);

it.each<Reader>([
  'a nested stack that reads no other',
  'a nested stack that reads no other, and that a new resource reads',
])('a deploy with the other stack puts the value back: %s', { timeout: 60_000 }, async (reader) => {
  const deploy = await leaveReverted(reader);
  publishReader(reader, 'one-', 2);
  const all = await deploy('--all');
  expect(all.exitCode).toBe(0);
  expect(all.lines.join('\n')).not.toContain('may still hold');
  expect(passwordOf('inner')).toBe(`one-${SECRET}`);
  expect(passwordOf(reader.endsWith('new resource reads') ? 'new' : 'reads')).toBe(SECRET);
  world.sent.splice(0);
  for (const args of [['--all'], ['R', '--exclusively']]) {
    expect((await deploy(...args)).exitCode).toBe(0);
    expect(world.sent).toEqual([]);
  }
});

it.each<[Reader, string | undefined, string]>([
  ['a resource', 'own-second', 'Failed to update resource L'],
  ['a nested stack that a new resource reads', undefined, 'New reads N.Outputs.X'],
])('a change of its own is refused before anything is sent: %s', { timeout: 60_000 }, async (reader, rotated, refusal) => {
  const deploy = await leaveReverted(reader);
  publishReader(reader, 'one-', 2, rotated);
  for (const _ of [1, 2]) {
    const { exitCode, lines } = await deploy('R', '--exclusively');
    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain(refusal);
    expect(world.sent).toEqual([]);
  }
});

it('a nested stack that a failed deploy left unfinished still refuses the deploy', { timeout: 60_000 }, async () => {
  world = new TwinWorld();
  const deploy = (...args: string[]) => world.run('deploy', [...args, '--yes']);
  publishReader('a resource', 'one-', 0);
  expect((await deploy('--all')).exitCode).toBe(0);
  publishReader('a resource', 'two-', 1);
  world.refused.add('source');
  expect((await deploy('--all', '--no-rollback')).exitCode).toBe(1);
  world.refused.clear();
  world.sent.splice(0);
  const { exitCode, lines } = await deploy('R', '--exclusively');
  expect(exitCode).toBe(1);
  expect(lines.join('\n')).toContain("L reads Fn::ImportValue 'mask-key'");
  expect(world.sent).toEqual([]);
});

/** Masked values that no run gives again, though no other stack holds them: a handler answered them once. */
type Lacking =
  | 'an import, beside a resource it would replace'
  | 'an import that an output gives, read by a new resource'
  | 'an import by a parameter that an output gives, read by a new resource'
  | 'one of two outputs, read by a new resource'
  | 'an output that a condition chooses, read by a new resource'
  | 'an output, read by an edited resource beside a new one'
  | 'an attribute that this deploy gives again'
  | 'an attribute'
  | 'an attribute, beside the Ref'
  | 'a nested stack given another value' | 'an output, read by a new resource';
function publishLacking(lacking: Lacking, text: string, attempt: number): void {
  const files: Record<string, Json> = {};
  const nested = (template: Json, Parameters: Json = {}): Json => {
    const file = `${createHash('sha256').update(JSON.stringify(template)).digest('hex')}.json`;
    files[file] = template;
    return {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: `https://s3.amazonaws.com/assets/${file}`, Parameters },
      Metadata: { 'aws:asset:path': file },
    };
  };
  const secret = { Type: 'String', NoEcho: true };
  const output = (id: string, name = 'Key'): Json => ({ 'Fn::GetAtt': [id, `Outputs.${name}`] });
  const again = lacking === 'an attribute that this deploy gives again';
  const Source = {
    Type: 'Custom::Source',
    Properties: { ServiceToken: HANDLER, ...(again && { Ask: `ask-${attempt}` }) },
  };
  const answered = { 'Fn::GetAtt': ['Source', 'Secret'] };
  const edited = lacking.includes('read by an edited');
  const inside = edited || lacking.includes('read by a new');
  const byName = lacking.startsWith('an import by a parameter');
  const chosen = lacking.startsWith('an output that a condition');
  const both = edited || chosen || lacking.startsWith('one of two');
  const imported = byName || lacking.startsWith('an import that');
  const importName = byName ? { Ref: 'ExportName' } : 'mask-key';
  const name = { Type: 'String' };
  const C = {
    ...(chosen && { Conditions: { Always: { 'Fn::Equals': [{ Ref: 'AWS::Partition' }, 'aws'] } } }),
    Parameters: { ...(producer['Parameters'] as Json), ...((imported || both) && { G: secret }), ...(byName && { ExportName: name }) },
    Resources: {
      T: service('source', { 'Fn::Join': ['', [text, { Ref: 'Secret' }]] }),
      ...(inside && { Source }),
    },
    Outputs: { Key: key, Pub: { Value: 'published' },
      ...(inside && { Answer: { Value: imported ? { 'Fn::ImportValue': importName } : chosen ? { 'Fn::If': ['Always', answered, 'public'] } : answered } }),
    },
  };
  const Resources: Json = { C: nested(C, {
      ...((imported || both) && { G: output('A') }),
      ...(byName && { ExportName: 'mask-key' }),
    }),
  };
  if (imported || both) Resources['A'] = nested(nestedProducer);
  if (lacking === 'an import, beside a resource it would replace') {
    Resources['Named'] = service(output('C', 'Pub') as never, 'x');
    Resources['L'] = service('inner', 'x', {}, [{ Ref: 'Named' }, { 'Fn::ImportValue': 'mask-key' }]);
  } else if (lacking.startsWith('an attribute')) {
    const read = lacking === 'an attribute, beside the Ref' ? { Ref: 'C' } : output('C');
    Resources['Source'] = Source;
    Resources['L'] = service('inner', 'x', {}, [read, answered]);
  } else if (lacking === 'a nested stack given another value') {
    const B = {
      Parameters: { E: secret, G: secret },
      Resources: { Middle: service('middle', 'x') },
      Outputs: { Key: { Value: { Ref: 'G' } } },
    };
    Resources['A'] = nested(nestedProducer);
    Resources['B'] = nested(B, { E: { 'Fn::ImportValue': 'mask-key' }, G: output('A') });
    Resources['L'] = service('inner', 'x', {}, [output('C'), output('B')]);
  }
  const DependsOn = Object.keys(Resources);
  if (edited) Resources['L'] = service('inner', `text-${attempt}`, {}, [output('C', 'Answer')]);
  if (inside && attempt === 2) {
    Resources['Early'] = service('early', 'x');
    const read = output('C', edited ? 'Key' : 'Answer');
    Resources['New'] = service('new', read, { DependsOn: ['Early'] }, [output('C')]);
  }
  Resources['Last'] = service('last', `a${attempt % 2}`, { DependsOn });
  // Its removal has the checks look for importers.
  const Outputs = attempt === 2 ? {} : { Old: { Value: 'old', Export: { Name: 'old-export' } } };
  world.writeApp({ P: producer, R: { Resources, Outputs, ...(byName && { Parameters: { ExportName: { ...name, Default: 'public-key' } } }) } } as never, files as never, ['P', 'R'] as never);
}

it.each<Lacking>([
  'an attribute',
  'a nested stack given another value',
  'an output, read by a new resource',
  'an import, beside a resource it would replace',
  'an import that an output gives, read by a new resource',
])(
  'a nested stack is not run to put a value back where the deploy lacks %s',
  { timeout: 60_000 },
  async (lacking) => {
    world = new TwinWorld();
    world.answer = () => ({ NoEcho: true, Data: { Secret: 'ANSWERED-once-9738' } });
    const deploy = (...args: string[]) => world.run('deploy', [...args, '--yes']);
    publishLacking(lacking, 'one-', 0);
    expect((await deploy('--all')).exitCode).toBe(0);
    publishLacking(lacking, 'two-', 1);
    world.refused.add('last');
    expect((await deploy('--all')).exitCode).toBe(1);
    world.refused.clear();
    expect(passwordOf('source')).toBe(`two-${SECRET}`);
    world.sent.splice(0);
    publishLacking(lacking, 'one-', 2);
    const written = vi.spyOn(world.s3.objects, 'set');
    for (const _ of [1, 2]) {
      written.mockClear();
      const { exitCode, lines } = await deploy('R', '--exclusively');
      const log = lines.join('\n');
      expect(log).toContain('C: its resources may still hold');
      if (lacking.includes('read by a')) {
        expect(exitCode).toBe(1);
        expect(log).toContain('New reads C.Outputs.Answer');
        expect(world.sent).toEqual([]);
        // The checks list the removed export in the lock, but not in a trial of the plan.
        const bodies = written.mock.calls.map(([, object]) => String(object.body));
        expect(bodies.length).toBeGreaterThan(0);
        expect(bodies.filter((body) => body.includes('retiringExports'))).toEqual([]);
        continue;
      }
      expect(exitCode).toBe(0);
      expect(world.sent.filter((model) => (model as Json)['ServiceName'] !== 'last')).toEqual([]);
    }
  }
);

it.each<Lacking>(['an attribute, beside the Ref', 'an attribute that this deploy gives again'])(
  'a nested stack is run where a resource reads %s',
  { timeout: 60_000 },
  async (lacking) => {
  world = new TwinWorld();
  world.answer = () => ({ NoEcho: true, Data: { Secret: 'ANSWERED-once-9738' } });
  const deploy = (...args: string[]) => world.run('deploy', [...args, '--yes']);
  publishLacking(lacking, 'one-', 0);
  expect((await deploy('--all')).exitCode).toBe(0);
  publishLacking(lacking, 'two-', 1);
  world.refused.add('last');
  expect((await deploy('--all')).exitCode).toBe(1);
  world.refused.clear();
  world.sent.splice(0);
  publishLacking(lacking, 'one-', 2);
  const { exitCode, lines } = await deploy('R', '--exclusively');
  expect(exitCode).toBe(0);
  expect(lines.join('\n')).not.toContain('may still hold');
  expect(passwordOf('source')).toBe(`one-${SECRET}`);
}
);

it.each<Lacking>([
  'an import that an output gives, read by a new resource',
  'an import by a parameter that an output gives, read by a new resource',
  'one of two outputs, read by a new resource',
  'an output that a condition chooses, read by a new resource',
  'an output, read by an edited resource beside a new one',
])('with no rollback before it, a new resource is refused before anything is sent: %s', { timeout: 60_000 }, async (lacking) => {
  world = new TwinWorld();
  world.answer = () => ({ NoEcho: true, Data: { Secret: 'ANSWERED-once-9738' } });
  const deploy = (...args: string[]) => world.run('deploy', [...args, '--yes']);
  publishLacking(lacking, 'one-', 0);
  expect((await deploy('--all')).exitCode).toBe(0);
  world.sent.splice(0);
  publishLacking(lacking, 'one-', 2);
  const { exitCode, lines } = await deploy('R', '--exclusively');
  expect(exitCode).toBe(1);
  const reader = lacking.includes('read by an edited') ? 'L' : 'New';
  expect(lines.join('\n')).toContain(`${reader} reads C.Outputs.Answer`);
  expect(world.sent).toEqual([]);
  if (lacking !== 'an import that an output gives, read by a new resource') return;
  expect((await deploy('--all')).exitCode).toBe(0);
  expect(passwordOf('new')).toBe(SECRET);
});

it('a nested stack in a nested stack is not run for an output where the deploy lacks what it reads', { timeout: 60_000 }, async () => {
  world = new TwinWorld();
  const publishDeep = (text: string): void => {
    const files: Record<string, Json> = {};
    const nested = (template: Json, Parameters: Json = {}): Json => {
      const file = `${createHash('sha256').update(JSON.stringify(template)).digest('hex')}.json`;
      files[file] = template;
      return {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: `https://s3.amazonaws.com/assets/${file}`, Parameters },
        Metadata: { 'aws:asset:path': file },
      };
    };
    const secret = { Type: 'String', NoEcho: true };
    const B = {
      Parameters: { E: secret, G: secret },
      Resources: { Middle: service('middle', 'x') },
      Outputs: { Key: { Value: { Ref: 'G' } } },
    };
    const N = {
      Resources: {
        A: nested(nestedProducer),
        B: nested(B, { E: { 'Fn::ImportValue': 'mask-key' }, G: { 'Fn::GetAtt': ['A', 'Outputs.Key'] } }),
        L: service('inner', text),
      },
      Outputs: { Key: { Value: { 'Fn::GetAtt': ['B', 'Outputs.Key'] } } },
    };
    world.writeApp({ P: producer, R: { Resources: { N: nested(N) } } } as never, files as never, ['P', 'R'] as never);
  };
  publishDeep('one');
  expect((await world.run('deploy', ['--all', '--yes'])).exitCode).toBe(0);
  publishDeep('two');
  expect((await world.run('deploy', ['R', '--exclusively', '--yes'])).exitCode).toBe(0);
  expect(passwordOf('inner')).toBe('two');
});

it.each([
  ['NO_CHANGE', 1],
  ['UPDATE', 0],
] as const)('a nested stack left out is named only where nothing else runs it: %s', (changeType, times) => {
  const warn = vi.fn();
  const onNestedStackLeftBehind = vi.fn();
  const engine = { logger: { warn, info: vi.fn() }, options: { onNestedStackLeftBehind } };
  const change = { logicalId: 'C', changeType, resourceType: 'AWS::CloudFormation::Stack' };
  noteUnfinishedNestedStacks(
    engine as never,
    new Set(['C']),
    new Map([['C', 'L reads a masked value']]),
    new Map([['C', change]])
  );
  expect(warn).toHaveBeenCalledTimes(times);
  expect(onNestedStackLeftBehind).toHaveBeenCalledTimes(times);
});
