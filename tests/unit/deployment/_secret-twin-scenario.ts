/** Every command runs twice, with two secrets of one length: whatever differs shows the secret. */
import { describe, expect, it } from 'vite-plus/test';
import {
  app,
  expectedVariables,
  SECRET_ID,
  SERVICES,
  type Source,
} from './_secret-twin-app.js';
import { TwinWorld, type Json, type Result } from './_secret-twin-world.js';

type Twins = readonly [string, string];
/** Per spelling: the twins of the first secret, and of the one it is rotated to. */
const VALUES = {
  'one character': [['q', 'k'], ['z', 'x']],
  'three characters': [['q7Z', 'k3X'], ['z8W', 'x2V']],
  'two digits': [['17', '39'], ['28', '46']],
  'short, escaped by JSON': [['q"', 'k"'], ['z"', 'x"']],
  'four characters': [['q7Zw', 'k3Xv'], ['z8Wq', 'x2Vk']],
  'long, escaped by JSON': [['q"7\\Zw', 'k"3\\Xv'], ['z"8\\Wq', 'x"2\\Vk']],
} as const satisfies Record<string, readonly [Twins, Twins]>;
type Spelling = keyof typeof VALUES;

interface Step extends Result {
  readonly name: string;
  readonly stored: string[];
}

const variablesOf = (model: Json): Json[] =>
  (model as { SourceConfiguration: { ImageRepository: { ImageConfiguration: { RuntimeEnvironmentVariables: Json[] } } } })
    .SourceConfiguration.ImageRepository.ImageConfiguration.RuntimeEnvironmentVariables;
const DEPLOY = ['--all', '--yes', '--concurrency', '1', '--stack-concurrency', '1'];

/** `state show` prints a property and an attribute of one name alike: tell them apart. */
function underHeadings(lines: readonly string[]): string[] {
  let heading = '';
  return lines.map((line) => {
    heading = /^ {2}(\w+):/.exec(line)?.[1] ?? heading;
    return `${heading}|${line}`;
  });
}

async function commands(source: Source, first: string, second: string, schemaDenied: boolean) {
  const world = new TwinWorld();
  world.schemaDenied = schemaDenied;
  const steps: Step[] = [];
  let secret = '';
  const release = (value: string, revision: string): void => {
    secret = value;
    world.secrets.set(SECRET_ID, JSON.stringify({ password: value }));
    const { stacks, files, order } = app(source, value, revision);
    world.writeApp(stacks, files, order);
  };
  // The secret has one source per case: another that recorded it would hide what this one does not.
  const answer = (): { Data: Json; NoEcho: boolean } => ({
    Data: { Token: source === 'custom resource answer' ? secret : 'issued' },
    NoEcho: true,
  });
  const step = async (
    name: string,
    command: Parameters<TwinWorld['run']>[0],
    args: string[]
  ): Promise<void> => {
    const { exitCode, lines } = await world.run(command, args);
    steps.push({ name, exitCode, lines: command === 'state' ? underHeadings(lines) : lines, stored: world.stored() });
  };
  try {
    world.answer = answer;
    release(first, 'r1');
    await step('create', 'deploy', DEPLOY);
    // What reaches AWS is the secret itself, in every shape and at every hop.
    expect(
      Object.fromEntries(world.sent.map((model) => [model['ServiceName'], variablesOf(model)]))
    ).toEqual(Object.fromEntries(SERVICES.map((name) => [name, expectedVariables(first, 'r1')])));
    await step('deploy without a change', 'deploy', DEPLOY);

    release(first, 'r2');
    world.refused.add('web-last');
    await step('a refused update that rolls back', 'deploy', DEPLOY);
    world.refused.clear();

    release(second, 'r2');
    await step('diff', 'diff', ['--all', '--recursive']);
    await step('drift', 'drift', ['--all']);
    for (const model of world.live.values()) {
      const variables = variablesOf(model);
      variables[0]!['Value'] = second;
      variables.at(-1)!['Value'] = 'by hand';
    }
    await step('drift of a hand edit', 'drift', ['--all']);
    world.refused.add('web-child');
    await step('drift --revert that is refused', 'drift', ['--all', '--revert', '--yes']);
    world.refused.clear();
    await step('drift --revert', 'drift', ['--all', '--revert', '--yes']);

    world.refused.add('web-last');
    await step('a refused update', 'deploy', [...DEPLOY, '--no-rollback']);
    world.refused.clear();
    await step('diff after the failure', 'diff', ['--all', '--recursive']);
    world.refused.add('web-root');
    await step('rollback that is refused', 'rollback', ['Twin', '--yes']);
    world.refused.clear();
    await step('rollback', 'rollback', ['Twin', '--yes']);

    release(second, 'r3');
    if (source !== 'secret reference') {
      world.printed = [`login failed password=${secret}`];
      world.answer = (given) =>
        'Password' in given ? `bad login ${JSON.stringify(given)}` : answer();
      await step('a handler that fails', 'deploy', DEPLOY);
      world.answer = (given) => ('Password' in given ? String(given['Password']) : answer());
      await step('a handler that answers the secret alone', 'deploy', DEPLOY);
      world.answer = answer;
      world.crash = (given) =>
        'Password' in given ? `Traceback ${JSON.stringify(given)} ${String(given['Password'])}` : undefined;
      await step('a handler that throws', 'deploy', DEPLOY);
      world.crash = undefined;
    }
    // Without a stored snapshot, `drift --accept` starts from what AWS answers.
    await step('the rotated secret', 'deploy', [...DEPLOY, '--no-capture-observed-state']);
    for (const model of world.live.values()) {
      (model as { SourceConfiguration: { ImageRepository: Json } }).SourceConfiguration.ImageRepository['ImageIdentifier'] = 'public.ecr.aws/app/server:2';
      variablesOf(model).at(-1)!['Value'] = 'by hand';
    }
    await step('state show', 'state', ['show', 'Twin']);
    await step('events', 'events', ['Twin']);
    await step('events of a failed run', 'events', ['Twin', '--run', world.runWith('RESOURCE_FAILED')]);
    await step('drift --accept', 'drift', ['--all', '--accept', '--yes']);
    if (source === 'NoEcho parameter') {
      world.answer = (given) => ('Password' in given ? `cannot revoke ${JSON.stringify(given)}` : {});
    await step('a delete that fails', 'destroy', ['--all', '--yes']);
    }
    world.answer = () => ({});
    await step('destroy', 'destroy', ['--all', '--yes']);
    expect([...world.unexpected, ...world.s3.unexpected]).toEqual([
      'CloudFormationClient DescribeTypeCommand',
    ]);
  } finally {
    world.dispose();
  }
  return steps;
}

/** What each step must reach: its exit code and a line it prints, so that no pair passes by stopping early. */
const REACHED: Readonly<Record<string, readonly [number | Partial<Record<Source, number>>, RegExp | Readonly<Record<Source, RegExp>>]>> = {
  create: [0, /Deployment completed successfully/],
  // cdkd refuses to resolve a masked answer it no longer holds.
  'deploy without a change': [{ 'custom resource answer': 1 }, /Deployment completed successfully|Issuer\.Token/],
  'a refused update that rolls back': [1, /Rollback: Issuer restored successfully/],
  diff: [0, /Nested stack: Twin~Child~Grand/],
  drift: [{ 'secret reference': 1 }, /Web \(AWS::AppRunner::Service\)/],
  'drift of a hand edit': [1, /RuntimeEnvironmentVariables: \*\*\*/],
  'drift --revert that is refused': [2, /1 AWS update failure/],
  'drift --revert': [0, /Revert summary: [1-9]/],
  'a refused update': [1, /Failed to update resource Last/],
  'diff after the failure': [0, /0 to create, [1-9]\d* to update/],
  'rollback that is refused': [
    2,
    {
      'NoEcho parameter': /Rollback failed for Web .*Invalid request provided/,
      'secret reference': /Rollback failed for Web .*holds the redaction mask/,
      'custom resource answer': /Rollback failed for Web .*Invalid request provided/,
    },
  ],
  rollback: [2, /Rollback completed with 1 failed operation\(s\)/],
  'a handler that fails': [1, /returned FAILED: bad login/],
  'a handler that answers the secret alone': [1, /returned FAILED/],
  'a handler that throws': [1, /Lambda function error/],
  'the rotated secret': [0, /Deployment completed successfully/],
  'state show': [0, /SourceConfiguration/],
  events: [0, /cdkd events Twin --run/],
  'events of a failed run': [0, /RESOURCE_FAILED/],
  'drift --accept': [0, /State updated for Reader/],
  'a delete that fails': [2, /returned FAILED/],
  // cdkd no longer holds the answer the handler's delete needs.
  destroy: [{ 'custom resource answer': 2 }, /Stack \S+ destroyed|did not confirm/],
};

/** As multisets: concurrent work may finish in another order. */
function onlyIn(lines: readonly string[], others: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const line of others) left.set(line, (left.get(line) ?? 0) + 1);
  return lines.filter((line) => {
    const count = left.get(line) ?? 0;
    if (count > 0) left.set(line, count - 1);
    return count === 0;
  });
}

interface Leak {
  /** A command's line, or a stored object's line behind its key. */
  readonly line: RegExp;
  readonly when: (source: Source, spelling: Spelling, schemaDenied: boolean) => boolean;
}
const short = (spelling: Spelling): boolean => VALUES[spelling][0][0].length < 4;
const escaped = (spelling: Spelling): boolean => spelling.endsWith('JSON');

/** Each is removed by the pull request that fixes it: a leak listed here that no run hits fails. */
const OPEN_LEAKS: Readonly<Record<string, Leak>> = {
  'a failure text of AWS or a handler that quotes a short or escaped secret': {
    line: /Invalid request provided|returned FAILED|Lambda function error|Traceback|login failed password=/,
    when: (_source, spelling) => short(spelling) || escaped(spelling),
  },
  'a short NoEcho answer of a custom resource, read inside a nested stack': {
    line: /\[IntrinsicFunctionResolver\] Resolved /,
    when: (source, spelling) =>
      source === 'custom resource answer' && short(spelling) && !escaped(spelling),
  },
  'a short secret in the recorded Cloud Control model of a type whose schema is not readable': {
    line: /^\S+\/(state|rollback-journal)\.json\.\S*\.attributes\.(SourceConfiguration\.|Password:)|^Attributes\| +(SourceConfiguration|Password): /,
    when: (_source, spelling, schemaDenied) => schemaDenied && short(spelling),
  },
};

export function describeTwins(source: Source): void {
  describe('no printed line and no stored object depends on the value of a secret', () => {
    for (const spelling of Object.keys(VALUES) as Spelling[]) {
      // Every spelling with the schema at hand; the shortest and the plain one without it too.
      const access = spelling === 'three characters' || spelling === 'four characters' ? [false, true] : [false];
      for (const schemaDenied of access) {
        const title = `${source}, ${spelling}${schemaDenied ? ', cloudformation:DescribeType denied' : ''}`;
        it(title, { timeout: 120_000 }, async () => {
          const [first, second] = VALUES[spelling];
          const one = await commands(source, first[0], second[0], schemaDenied);
          const other = await commands(source, first[1], second[1], schemaDenied);

          for (const steps of [one, other]) {
            for (const { name, exitCode, lines } of steps) {
              const [code, reached] = REACHED[name]!;
              const line = reached instanceof RegExp ? reached : reached[source];
              expect([name, exitCode]).toEqual([name, typeof code === 'number' ? code : (code[source] ?? 0)]);
              expect(lines.some((text) => line.test(text)), `${name} reaches ${String(line)}`).toBe(true);
            }
          }
          expect(one.map(({ name }) => name)).toEqual(other.map(({ name }) => name));
          const held = one.flatMap(({ stored }) => stored).join('\n');
          for (const file of ['Twin~Child~Grand/us-east-1/state.json', 'Reader/us-east-1/state.json', 'Twin/us-east-1/rollback-journal.json', 'exports.json', '.jsonl']) {
            expect(held).toContain(file);
          }

          const hit = new Set<string>();
          const leaked: string[] = [];
          one.forEach((step, index) => {
            const twin = other[index]!;
            for (const place of ['lines', 'stored'] as const) {
              for (const line of [
                ...onlyIn(step[place], twin[place]),
                ...onlyIn(twin[place], step[place]),
              ]) {
                const known = Object.entries(OPEN_LEAKS).find(([, leak]) => leak.line.test(line));
                if (known === undefined) leaked.push(`${step.name}: ${line}`);
                else hit.add(known[0]);
              }
            }
          });
          expect(leaked).toEqual([]);
          expect([...hit].sort()).toEqual(
            Object.entries(OPEN_LEAKS)
              .filter(([, { when }]) => when(source, spelling, schemaDenied))
              .map(([name]) => name)
              .sort()
          );
        });
      }
    }
  });
}
