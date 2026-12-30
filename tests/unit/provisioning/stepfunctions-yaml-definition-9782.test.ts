import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * CloudFormation turns a YAML `DefinitionS3Location` object into JSON. The scalar table holds what
 * `describe-state-machine` showed for CloudFormation stacks; other cases say where they differ.
 */

const mockSend = vi.fn();
const mockS3Send = vi.fn();
const warn = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-sfn', async () => ({
  ...(await vi.importActual('@aws-sdk/client-sfn')),
  SFNClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

vi.mock('@aws-sdk/client-s3', async () => ({
  ...(await vi.importActual('@aws-sdk/client-s3')),
  S3Client: vi.fn(() => ({ send: mockS3Send })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

import { StepFunctionsProvider } from '../../../src/provisioning/providers/stepfunctions-provider.js';
import { yamlDefinitionToJson } from '../../../src/provisioning/providers/stepfunctions/yaml-definition.js';

const TYPE = 'AWS::StepFunctions::StateMachine';
const ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:sm';
const ROLE = 'arn:aws:iam::123456789012:role/sfn';

/** `[YAML scalar, JSON CloudFormation sent]`. */
const MEASURED_SCALARS: ReadonlyArray<readonly [string, string]> = [
  ['yes', 'true'], ['Yes', 'true'], ['YES', 'true'], ['on', 'true'], ['true', 'true'],
  ['True', 'true'], ['TRUE', 'true'], ['off', 'false'], ['No', 'false'],
  ['y', '"y"'], ['n', '"n"'], ['oN', '"oN"'], ['tRue', '"tRue"'], ['"true"', '"true"'],
  ['~', 'null'], ['null', 'null'], ['Null', 'null'], ['NULL', 'null'], ['', 'null'],
  ['010', '8'], ['-010', '-8'], ['00', '0'], ['0', '0'], ['-0', '0'], ['08', '"08"'],
  ['0x1F', '31'], ['0x1_F', '31'], ['-0x1F', '-31'], ['"0x1F"', '"0x1F"'], ['0b101', '5'],
  ['0o17', '"0o17"'], ['1_000', '1000'], ['1__0', '10'], ['+5', '5'], ['-5', '-5'],
  ['1,000', '"1,000"'], ['123456789012', '123456789012'],
  ['9007199254740993', '9007199254740993'], ['12345678901234567890', '12345678901234567890'],
  ['1.50', '1.5'], ['1e3', '1000.0'], ['1e+3', '1000.0'], ['12e03', '12000.0'], ['.5', '0.5'],
  ['-.5', '-0.5'], ['+1.5', '1.5'], ['1.', '1.0'], ['100.', '100.0'], ['5.e1', '50.0'],
  ['.5e3', '500.0'], ['0.1e-2', '0.001'], ['0.0', '0.0'], ['1_000.5', '1000.5'],
  ['0.12345678901234567890', '0.12345678901234568'], ['1e400', '"Infinity"'],
  ['1.2.3', '"1.2.3"'], ['12:30:45', '"12:30:45"'], ['2024-01-01', '"2024-01-01"'],
  ['2024-01-01T00:00:00Z', '"2024-01-01T00:00:00Z"'], ['=', '"="'],
  ["'a''b'", '"a\'b"'], ['"\\u00e9"', '"é"'], ['""', '""'],
  ['!!str 5', '"5"'], ['!!int "5"', '5'], ['!!float 5', '5.0'], ['!!bool "yes"', 'true'],
  ['!!null ""', '""'], ['!!binary aGk=', '"aGk="'], ['!Foo x', '"x"'],
  ['$.foo', '"$.foo"'], ["States.Format('{}', $.a)", '"States.Format(\'{}\', $.a)"'],
  ['[a, 1, {b: c}, ]', '["a",1,{"b":"c"}]'],
];

describe('yamlDefinitionToJson: the values CloudFormation sent', () => {
  it.each(MEASURED_SCALARS)('%s -> %s', (yaml, json) => {
    expect(yamlDefinitionToJson(`v: ${yaml}\n`).json).toBe(`{"v":${json}}`);
  });

  it.each([
    ['keys stay text', 'yes: 1\n010: 2\n1.50: 3\nnull: 4\n~: 5\n? cplx\n: 6\nin.$: $.a\n',
      '{"yes":1,"010":2,"1.50":3,"null":4,"~":5,"cplx":6,"in.$":"$.a"}'],
    ['the last duplicate key wins', 'a: 1\nb: 0\na: 2\n', '{"a":2,"b":0}'],
    ['block scalars', 'lit: |\n  line1\n  line2\nfold: >-\n  a\n  b\n',
      '{"lit":"line1\\nline2\\n","fold":"a b"}'],
    ['CRLF', 'a: |\r\n  x\r\n  y\r\nb: 1\r\n', '{"a":"x\\ny\\n","b":1}'],
    ['the first document only', '---\na: 1\n---\nfoo: 1\n', '{"a":1}'],
    ['a byte order mark', '\uFEFFa: 1\n', '{"a":1}'],
    ['JSON with a trailing comma', '{"a":"b","c":{},}', '{"a":"b","c":{}}'],
    ['single-quoted JSON', "{'a':'b'}", '{"a":"b"}'],
    ['a __proto__ key', '__proto__: 1\n', '{"__proto__":1}'],
  ])('%s', (_name, yaml, json) => {
    expect(yamlDefinitionToJson(yaml).json).toBe(json);
  });

  it('an alias becomes its name, a merge key stays a key, and the lines are reported', () => {
    expect(
      yamlDefinitionToJson('base: &b\n  k: 1\nref: *b\nmerged:\n  <<: *b\n  z: 2\n')
    ).toEqual({
      json: '{"base":{"k":1},"ref":"b","merged":{"<<":"b","z":2}}',
      aliasLines: [3, 5],
      swallowedLines: [],
    });
  });

  it.each([
    ['a comment in a list', '["A", // r\n"B"]', '["A","// r \\"B\\""]'],
    ['a block comment in a list', '["x", /* c */ "y"]', '["x","/* c */ \\"y\\""]'],
    ['a comment after a value', '{"n": 30 // t\n}', '{"n":"30 // t"}'],
    ['a comma in a comment', '{"a":1 // c, d\n}', '{"a":"1 // c","d":null}'],
    ['a missing comma', '{"e": true\n"b":2}', '{"e":"true \\"b\\":2"}'],
    ['a missing comma in a list', '[1 2]', '["1 2"]'],
    ['a comment with no space', '{"n":1/*retry*/}', '{"n":"1/*retry*/"}'],
    ['a comment before a member', '{"a":1, // c\n"b":2}', '{"a":1,"// c \\"b\\":2":null}'],
  ])('%s gives what CloudFormation sent, and the line', (_name, value, json) => {
    expect(yamlDefinitionToJson(`{"v":${value}}`)).toEqual({
      json: `{"v":${json}}`,
      aliasLines: [],
      swallowedLines: [1],
    });
  });

  it.each([
    ['a value over two lines', 'v: {a: one\n two}\n', '{"v":{"a":"one two"}}'],
    ['a wildcard in a flow list', 'v: {i: [/*, ls /*]}\n', '{"v":{"i":["/*","ls /*"]}}'],
    ['an unquoted URL in JSON', '{"u": http://x/y}', '{"u":"http://x/y"}'],
    ['a list closed at the parent indent', 'v:\n  a: [\n    x\n  ]\n', '{"v":{"a":["x"]}}'],
    ['a path-like key', 'v:\n  /*: invalidate\n  //x: 1\n', '{"v":{"/*":"invalidate","//x":1}}'],
    ['a URL in a flow map', 'v: {u: http://x//y}\n', '{"v":{"u":"http://x//y"}}'],
    ['a # comment', '{"a":1, # c\n"b":2}', '{"a":1,"b":2}'],
  ])('%s reads without a warning', (_name, yaml, json) => {
    expect(yamlDefinitionToJson(yaml)).toEqual({ json, aliasLines: [], swallowedLines: [] });
  });

  it.each([
    ['a syntax error', 'a: s3cret-value: x\n', /^line 1: BLOCK_AS_IMPLICIT_KEY$/],
    ['an unclosed list', 'StartAt: s3cret-value\n  States: [\n', /^line \d: [A-Z_]+/],
    ['JSON whose comment joins two keys', '{"a":1, // s3cret\n"b":{}}', /^line 1: a key spans lines/],
    ['infinity', 'a: s3cret-value\nb: .inf\n', /^line 2: JSON has no such number$/],
    ['not a number', 'a: s3cret-value\nb: .nan\n', /^line 2: JSON has no such number$/],
    ['plain text', 's3cret-value\n', /^its top level is not a mapping$/],
    ['nothing', '', /^it holds no document$/],
    ['only a comment', '# s3cret-value\n', /^it holds no document$/],
    ['a mapping as a key', '? {s3cret-value: 1}\n: 2\n', /^line 1: a mapping key is not plain/],
    ['an under-indented list', 'v:\n  a: [\n  s3cret\n  ]\n', /^line 3: BAD_INDENT; inside a multi-line/],
  ])('refuses %s by position and reason, without the text', (_name, yaml, reason) => {
    let message = '';
    try {
      yamlDefinitionToJson(yaml);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(reason);
    expect(message).not.toContain('s3cret');
  });
});

describe('StepFunctionsProvider with a YAML DefinitionS3Location object', () => {
  let provider: StepFunctionsProvider;
  const YAML = [
    '# ${Unknown} ${N}', 'StartAt: A', 'States:', '  A:', '    Type: Pass', '    End: true',
    '    Result:', '      n: ${N}', '      q: "${Url}"', '      unk: ${Unknown}', '',
  ].join('\n');
  const JSON_FORM =
    '{"StartAt":"A","States":{"A":{"Type":"Pass","End":true,"Result":{"n":5,"q":"https://q/1","unk":"${Unknown}"}}}}';
  const properties = {
    RoleArn: ROLE,
    DefinitionS3Location: { Bucket: 'b', Key: 'def.yaml' },
    DefinitionSubstitutions: { N: '5', Url: 'https://q/1' },
  };
  const serve = (body: string): void => {
    mockS3Send.mockResolvedValue({ Body: { transformToString: () => Promise.resolve(body) } });
  };
  const sent = (command: string): string | undefined =>
    mockSend.mock.calls
      .map(([call]) => call as { constructor: { name: string }; input: { definition?: string } })
      .find((call) => call.constructor.name === command)?.input.definition;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    mockS3Send.mockReset();
    mockSend.mockResolvedValue({ stateMachineArn: ARN, name: 'sm', tags: [] });
    provider = new StepFunctionsProvider();
  });

  it('create: substitutes first, then sends the JSON form', async () => {
    serve(YAML);
    await provider.create('Sm', TYPE, properties);
    expect(sent('CreateStateMachineCommand')).toBe(JSON_FORM);
    expect(warn).not.toHaveBeenCalled();
  });

  it('update from a JSON object to a YAML one sends the JSON form', async () => {
    serve(YAML);
    await provider.update('Sm', ARN, TYPE, properties, {
      ...properties,
      DefinitionS3Location: { Bucket: 'b', Key: 'def.json' },
    });
    expect(sent('UpdateStateMachineCommand')).toBe(JSON_FORM);
  });

  it('a JSON body is sent byte for byte', async () => {
    const body = '{\n\t"StartAt":"A", "States":{"A":{"Type":"Pass","End":true,"n":1.0}}}\n';
    serve(body);
    await provider.create('Sm', TYPE, properties);
    expect(sent('CreateStateMachineCommand')).toBe(body);
  });

  it('warns about an alias, by line', async () => {
    serve('StartAt: &a A\nStates: *a\n');
    await provider.create('Sm', TYPE, properties);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('s3://b/def.yaml uses YAML aliases (line 2)');
  });

  it('an unreadable body is refused before any Step Functions call, without its text', async () => {
    serve('a: "${Url}": x\n');
    await expect(provider.create('Sm', TYPE, properties)).rejects.toThrow(
      /neither JSON nor YAML .*line 1/
    );
    await expect(provider.create('Sm', TYPE, properties)).rejects.not.toThrow(/https:\/\/q/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('warns about a swallowed member, by line', async () => {
    serve('{"StartAt":"A",\n"n":1, // c\n"b":2}');
    await provider.create('Sm', TYPE, properties);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/not valid JSON .*line 2/);
  });

  describe('a secret substitution', () => {
    const send = async (line: string, secret: string): Promise<string | undefined> => {
      serve(`StartAt: A\nv:\n  ${line}\n`);
      const context = { maskSecrets: (text: string) => text.replaceAll(secret, '***') };
      const bag = { ...properties, DefinitionSubstitutions: { T: secret, Url: 'x' } };
      await provider.create('Sm', TYPE, bag, context);
      return sent('CreateStateMachineCommand');
    };

    it.each([
      ['t: ${T}', '*Zx9kLmPq77vv'],
      ['t: ${T}', 'correct-horse #battery'],
      ['t: ${T}', '012345'],
      ['t: ${T}', '1_234_567'],
      ['t: ${T}', '0x1F2E3D4C'],
      ['t: ${T}', 'yes'],
      ['t: ${T}', '!Zx9 kLm'],
      ['t: ${T}', '[ab12cd34]'],
      ['t: ${T}', '~'],
      ["t: '${T}'", "corr''ect-horse"],
      ['"q": "${T}"\n  t: ${T}', 'abc #def'],
      ['t: "${T}"', 'a: b\\tc'],
      ['t: "${T}"', 'Zx9\\ekLm77'],
      ['t: "${T}"', 'Zx9\\_kLm'],
      ['t: ${T}', 'pa"ss #word'],
      ['t: ${T}', '-012345'],
      ["t: '${T}'", '{"user":"u1","pass":"it\'\'s99"}'],
      ['t: x ${T}', '{"user":"u1","pass":"ab #cd99"}'],
      ['t: ${T}', '{user: u1, pass: 010}'],
      ['t: ${T}', '007'],
    ])('%s with %s is refused when YAML rewrites it, without the value', async (line, secret) => {
      const error = await send(line, secret).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(error?.message).toMatch(/passes as T changes when .* is read as YAML/);
      expect(error?.message).not.toContain(secret);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      ['t: ${T}', 'hunter2-plain', '"hunter2-plain"'],
      ['t: Bearer ${T}', 'hunter2', '"Bearer hunter2"'],
      ['t: "${T}"', '012345', '"012345"'],
      ['t: "${T}"', '*Zx9 #kLm', '"*Zx9 #kLm"'],
      ['t: ${T}', '4417123', '4417123'],
      ['t: ${T}', 'pa"ss', '"pa\\"ss"'],
      ["t: '${T}'", 'pa"ss\\q', '"pa\\"ss\\\\q"'],
      ['t: ${T}', '1.50', '1.5'],
      ['t: ${T}', 'true', 'true'],
      ['t: ${T}', '{"user":"u","pass":"p"}', '{"user":"u","pass":"p"}'],
      ["t: '${T}'", '{"user":"u"}', '"{\\"user\\":\\"u\\"}"'],
    ])('%s with %s is sent', async (line, secret, json) => {
      expect(await send(line, secret)).toBe(`{"StartAt":"A","v":{"t":${json}}}`);
    });

    it('is told from a file text that spells the same as the placeholder mark', async () => {
      serve('c: cdkdSecretPlace\nt: "${T}"\n');
      const bag = { ...properties, DefinitionSubstitutions: { T: 'hunter2' } };
      const context = { maskSecrets: (text: string) => text.replaceAll('hunter2', '***') };
      await provider.create('Sm', TYPE, bag, context);
      expect(sent('CreateStateMachineCommand')).toBe('{"c":"cdkdSecretPlace","t":"hunter2"}');
    });

    it('is refused in a JSON file too, when only YAML accepts its escape', async () => {
      serve('{"StartAt":"A","t":"${T}"}');
      const secret = 'Zx9\\ekLm77';
      const context = { maskSecrets: (text: string) => text.replaceAll(secret, '***') };
      const bag = { ...properties, DefinitionSubstitutions: { T: secret } };
      await expect(provider.create('Sm', TYPE, bag, context)).rejects.toThrow(/passes as T changes/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a public value may be rewritten', async () => {
      serve('n: ${N}\n');
      const bag = { ...properties, DefinitionSubstitutions: { N: '010' } };
      await provider.create('Sm', TYPE, bag, { maskSecrets: (text) => text });
      expect(sent('CreateStateMachineCommand')).toBe('{"n":8}');
    });
  });
});
