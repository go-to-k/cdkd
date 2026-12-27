/**
 * An SSM-typed parameter that names anything but a String or a StringList: a caller that sends
 * its value refuses it, as CloudFormation does; a caller that reads what is deployed binds it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { bindDefaultedParametersOneByOne } from '../../../src/cli/commands/scrub/cross-stack-pre-pass.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { aws, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const PATH = '/app/db-pass';
const BLOB = 'AQICAHh-encrypted-blob';
const DECLARED = [
  'AWS::SSM::Parameter::Value<String>',
  'AWS::SSM::Parameter::Value<List<String>>',
  'AWS::SSM::Parameter::Value<CommaDelimitedList>',
  'AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>',
];
const ANSWERS: Record<string, { type: string | undefined; says: string | undefined }> = {
  String: { type: 'String', says: undefined },
  StringList: { type: 'StringList', says: undefined },
  SecureString: { type: 'SecureString', says: 'It is a SecureString' },
  'no type': { type: undefined, says: 'Its type is not reported' },
};

const template = (type: string, NoEcho = false): Bag => ({
  Parameters: { Pass: { Type: type, Default: PATH, ...(NoEcho && { NoEcho }) } },
  Resources: {
    Before: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: 'x' } },
    F: {
      Type: 'AWS::Lambda::Function',
      Properties: { Description: { 'Fn::Sub': ['${V}', { V: { Ref: 'Pass' } }] } },
    },
  },
});

const ssm = aws.ssm;
let reads = 0;
const answer = (Type: string | undefined): void => {
  reads = 0;
  aws.ssm = async () => {
    reads++;
    return { Parameter: { Value: BLOB, ...(Type && { Type }) } };
  };
};
beforeEach(() => {
  resetDoubles();
  aws.ssm = ssm;
});

const messageOf = (error: unknown): string => {
  const parts: string[] = [];
  for (let at = error as Error | undefined; at !== undefined; at = at.cause as Error | undefined) {
    parts.push(at.message);
  }
  return parts.join('\n');
};

interface DiffNode {
  blocking: string[];
  children: DiffNode[];
}
const blockingOf = (node: DiffNode): string[] => [
  ...node.blocking,
  ...node.children.flatMap(blockingOf),
];

const rows = Object.keys(ANSWERS).flatMap((kind) =>
  DECLARED.flatMap((type) => [false, true].map((noEcho) => [kind, type, noEcho] as const))
);

describe.each(['the stack', 'a nested stack'])('a deploy of %s', (level) => {
  it.each(rows)('%s, %s, NoEcho %s', async (kind, type, noEcho) => {
    const { says } = ANSWERS[kind]!;
    answer(ANSWERS[kind]!.type);
    const w = new World();
    const own = template(type, noEcho);
    const whole = level === 'the stack' ? own : { Resources: { C: w.nested(own) } };
    // The list forms cannot be put in a string; the deploy says so later.
    const isList = type.includes('List');
    const error = await w.deploy(whole);
    if (says === undefined) {
      if (!isList) expect(error).toBeUndefined();
      expect(messageOf(error)).not.toContain('cannot be used');
      return;
    }
    expect(w.sent).toEqual([]);
    expect(reads).toBe(1);
    const message = messageOf(error);
    expect(message).toContain(`SSM parameter ${PATH} (the value of template parameter Pass)`);
    expect(message).toContain(says);
    expect(message.includes('{{resolve:ssm-secure:')).toBe(kind === 'SecureString');
    expect(message).not.toContain(BLOB);
  });
});

it('refuses the next deploy of a stack deployed with the encrypted text, and changes nothing', async () => {
  const type = DECLARED[0]!;
  answer('String');
  const w = new World();
  expect(await w.deploy(template(type))).toBeUndefined();
  const before = structuredClone([...w.states]);
  answer('SecureString');
  expect(messageOf(await w.deploy(template(type)))).toContain('It is a SecureString');
  expect(w.sent).toEqual([]);
  expect([...w.states].map(([, s]) => s.resources)).toEqual(before.map(([, s]) => s.resources));
});

it('leaves a nested stack deployed that way alone until its parent row changes', async () => {
  const own = template(DECLARED[0]!);
  answer('String');
  const w = new World();
  expect(await w.deploy({ Resources: { C: w.nested(own) } })).toBeUndefined();
  answer('SecureString');
  const seen = await w.diff({ Resources: { C: w.nested(own) } }, { refusals: true });
  expect(seen.changed).toEqual([]);
  expect(blockingOf(JSON.parse(seen.json) as DiffNode)).toEqual([]);
  expect(await w.deploy({ Resources: { C: w.nested(own) } })).toBeUndefined();
  expect(w.sent).toEqual([]);
  const edited = { ...own, Description: 'edited' };
  expect(messageOf(await w.deploy({ Resources: { C: w.nested(edited) } }))).toContain(
    'It is a SecureString'
  );
  expect(w.sent).toEqual([]);
});

describe.each(['the stack', 'a nested stack'])('cdkd diff of %s', (level) => {
  it.each(rows)('%s, %s, NoEcho %s', async (kind, type, noEcho) => {
    const { says } = ANSWERS[kind]!;
    answer(ANSWERS[kind]!.type);
    const w = new World();
    const own = template(type, noEcho);
    const { json } = await w.diff(
      level === 'the stack' ? own : { Resources: { C: w.nested(own) } },
      { refusals: true }
    );
    const blocking = JSON.stringify(blockingOf(JSON.parse(json) as DiffNode));
    expect(json).not.toContain(BLOB);
    if (says === undefined) {
      expect(blocking).not.toContain('cannot be used');
      return;
    }
    expect(blocking).toContain(`SSM parameter ${PATH} (the value of template parameter Pass)`);
    expect(blocking).toContain(says);
  });
});

describe('the resolver', () => {
  it.each(rows)('%s, %s, NoEcho %s: refuses, or binds what is deployed', async (kind, type, noEcho) => {
    answer(ANSWERS[kind]!.type);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const bound = type.includes('List') ? [BLOB] : BLOB;
    const own = template(type, noEcho) as never;
    const sent = await resolver.resolveParameters(own).catch((error: unknown) => error);
    if (ANSWERS[kind]!.says === undefined) expect(sent).toEqual({ Pass: bound });
    else expect(isMarkedNonRetryable(sent)).toBe(true);
    const deployed = await resolver.resolveParameters(own, undefined, { asDeployed: true });
    expect({ ...deployed }).toEqual({ Pass: bound });
    const quiet = { debug: () => undefined };
    expect({ ...(await bindDefaultedParametersOneByOne(resolver, own, 's', quiet)) }).toEqual({
      Pass: bound,
    });
  });

  it('does not read a parameter that nothing references', async () => {
    answer('SecureString');
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const unread = { ...template(DECLARED[0]!), Resources: {} } as never;
    expect({ ...(await resolver.resolveParameters(unread)) }).toEqual({});
    expect(reads).toBe(0);
  });
});

it('knows every caller, and which of them sends what it binds', () => {
  const src = fileURLToPath(new URL('../../../src', import.meta.url));
  const callers: Record<string, 'sends' | 'as deployed' | 'by run'> = {};
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(src, file), 'utf8');
    for (const { index } of text.matchAll(/[Rr]esolver\s*\.resolveParameters\(/g)) {
      const call = text.slice(index, text.indexOf(';', index));
      const verdict = /&& \{ asDeployed: true/.test(call)
        ? 'by run'
        : call.includes('asDeployed: true')
          ? 'as deployed'
          : 'sends';
      expect(callers[file] ?? verdict).toBe(verdict);
      callers[file] = verdict;
    }
  }
  expect(callers).toEqual({
    'cli/commands/diff-recursive/parameters-conditions.ts': 'by run',
    'cli/commands/import/resolve-properties.ts': 'as deployed',
    'cli/commands/scrub/cross-stack-pre-pass.ts': 'as deployed',
    'cli/commands/scrub/stack.ts': 'as deployed',
    'deployment/deploy-engine/deploy-flow/parameters.ts': 'sends',
    'deployment/nested-outside-reads.ts': 'as deployed',
    // Binds only what a parent passed: an SSM-typed key it reads as the deploy does.
    'deployment/deploy-engine/earlier-run.ts': 'sends',
    // Binds only the untrimmed texts a parent passed: an SSM-typed key it reads as the deploy does.
    'deployment/deploy-engine/untrimmed-run.ts': 'sends',
    'deployment/noecho-delete-reresolution.ts': 'as deployed',
  });
}, 60_000);
