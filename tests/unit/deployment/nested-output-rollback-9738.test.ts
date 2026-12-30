/** Text around a masked value inside a nested stack, after a rollback that could not put it back. */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { SERVICE, TwinWorld, type Json } from './_secret-twin-world.js';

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
  /** The reader is planned already, so a deploy without the other stack is refused. */
  refused?: true;
}
const CASES: Record<string, Case> = {
  'Fn::ImportValue': { read: { 'Fn::ImportValue': 'mask-key' }, putBack: false },
  'Fn::GetStackOutput': {
    read: { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'Key' } },
    putBack: false,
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
      notRun.push(lines.filter((line) => line.includes('N: an earlier deploy left the update')).length);
      warned.push(lines.filter((line) => line.includes('L: Password may still hold')).length);
    }
    expect(sent).toEqual([given.putBack && !given.refused ? 1 : 0, 0, 0]);
    expect(warned).toEqual([given.putBack || given.skipped ? 0 : 1, 0, 0]);
    expect(notRun).toEqual(given.skipped ? [1, 1, 1] : [0, 0, 0]);
  });
});

/** Resources that main never planned: C, or N, runs again to put back what the rollback left. */
type Shape = 'a resource' | 'a nested stack' | 'a nested stack that a new resource reads';
function publishReader(shape: Shape, text: string, attempt: number): void {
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
  const C = nested({ ...nestedProducer, Resources: { T: service('source', around('Secret')) } });
  const elsewhere = { 'Fn::ImportValue': 'mask-key' };
  const own = { 'Fn::GetAtt': ['C', 'Outputs.Key'] };
  const secret = { Type: 'String', NoEcho: true };
  const N = nested(
    {
      Parameters: { E: secret, G: secret },
      Resources: { L: service('inner', around('E'), {}, [{ Ref: 'G' }]) },
      Outputs: { X: { Value: { Ref: 'E' } } },
    },
    { E: elsewhere, G: own }
  );
  const Resources: Json = {
    C,
    ...(shape === 'a resource' ? { L: service('inner', 'x', {}, [own, elsewhere]) } : { N }),
  };
  if (shape === 'a nested stack that a new resource reads' && attempt === 2) {
    Resources['Early'] = service('early', 'x');
    const X = { 'Fn::GetAtt': ['N', 'Outputs.X'] };
    Resources['New'] = service('new', X, { DependsOn: ['Early'] });
  }
  Resources['Last'] = service('last', `a${attempt % 2}`, { DependsOn: ['C', ...(Resources['N'] ? ['N'] : ['L'])] });
  world.writeApp({ P: producer, R: { Resources } } as never, files as never, ['P', 'R'] as never);
}

it.each<Shape>(['a resource', 'a nested stack', 'a nested stack that a new resource reads'])(
  'a deploy without the other stack takes %s that reads its value, too, out of the plan',
  { timeout: 60_000 },
  async (shape) => {
    world = new TwinWorld();
    const deploy = (...args: string[]) => world.run('deploy', [...args, '--yes']);
    const text = (name: string): unknown =>
      [...world.live.values()].find((model) => (model as Json)['ServiceName'] === name)?.['Password'];
    publishReader(shape, 'one-', 0);
    expect((await deploy('--all')).exitCode).toBe(0);
    publishReader(shape, 'two-', 1);
    world.refused.add('last');
    expect((await deploy('--all')).exitCode).toBe(1);
    world.refused.clear();
    expect(text('source')).toBe(`two-${SECRET}`);
    publishReader(shape, 'one-', 2);
    for (const nth of [0, 1, 2]) {
      world.sent.splice(0);
      const { exitCode, lines } = await deploy('R', '--exclusively');
      const log = lines.join('\n');
      if (shape === 'a nested stack that a new resource reads') {
        expect(exitCode).toBe(1);
        expect(log).toContain('New reads N.Outputs.X');
        expect(world.sent).toEqual([]);
        continue;
      }
      expect(exitCode).toBe(0);
      expect(text('source')).toBe(`one-${SECRET}`);
      expect(JSON.stringify(world.sent)).not.toContain('***');
      expect(world.sent.some((model) => (model as Json)['ServiceName'] === 'inner')).toBe(false);
      const nested = shape === 'a nested stack';
      expect(log.includes('N: an earlier deploy left the update')).toBe(nested);
      expect(log.includes('L: not updated, although C may run again')).toBe(!nested && nth === 0);
    }
    expect((await deploy('--all')).exitCode).toBe(0);
    if (shape !== 'a resource') expect(text('inner')).toBe(`one-${SECRET}`);
  }
);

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
