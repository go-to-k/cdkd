import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * Every `AWS::BedrockAgentCore::Runtime` nested struct a template can declare
 * EMPTY (`{}`) gets the answer CloudFormation gives (go-to-k/cdkd#7921).
 *
 * The population is derived from the schema fixture: every object struct
 * whose definition has no `required` member (one with a required member is
 * refused before any call by `nested-required.ts`). Each struct needs a
 * verdict in `AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS`, and each is driven
 * through `create()` and a template-path `update()` with a bag GENERATED from
 * the schema (every enclosing struct filled with its required members), so no
 * hand-written row can hide a struct:
 *
 * - `forward`: the request carries the struct, empty, at its camelCase path.
 * - `omitted`: the request leaves it out.
 * - `refuse`: both throw before any AWS call; a state replay
 *   (`replayingState`, on create and update) warns instead and sends what a
 *   pre-fix binary sent; `drift --revert` (`desiredFromAwsReadback`), whose
 *   readback writes `{}` for "unset", sends it silently.
 */

beforeEach(() => {
  vi.stubEnv('CDKD_NO_WAIT', 'true');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const { mockSend, warnSpy } = vi.hoisted(() => ({ mockSend: vi.fn(), warnSpy: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    bedrockAgentCoreControl: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';
import { AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS } from '../../../src/provisioning/providers/agentcore-runtime/empty-structs.js';
import { CFN_ENFORCED_TYPES } from '../../../src/provisioning/nested-required.js';

const TYPE = 'AWS::BedrockAgentCore::Runtime';
const RUNTIME_ID = 'runtime-12345';
const RUNTIME_ARN = `arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/${RUNTIME_ID}`;

type Bag = Record<string, unknown>;
type Input = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const schema = JSON.parse(
  readFileSync(
    new URL('../../fixtures/cfn-schemas/AWS-BedrockAgentCore-Runtime.json', import.meta.url),
    'utf8'
  )
) as {
  propertyShapes: Record<string, string>;
  propertyTypes: Record<string, string>;
  nestedRequired: Record<string, string[]>;
  nestedPropertyPaths: Record<string, string[]>;
};

/** A schema-typed placeholder for a required member. */
const placeholder = (path: string): unknown => {
  switch (schema.propertyTypes[path]) {
    case 'boolean':
      return true;
    case 'integer':
    case 'number':
      return 1;
    case 'array':
      return ['x'];
    case 'object':
      return {};
    default:
      return 'x';
  }
};

const BASE: Bag = {
  AgentRuntimeName: 'runtime',
  RoleArn: 'arn:aws:iam::123456789012:role/runtime',
};

/**
 * A runtime bag declaring `{}` at `path`, every enclosing struct holding its
 * schema-required members, every list one element long.
 */
const bagWith = (path: string): Bag => {
  const bag: Bag = { ...BASE };
  let node: Bag = bag;
  const segments = path.split('.');
  for (const [i, segment] of segments.entries()) {
    const key = segment.replace('[]', '');
    const here = segments.slice(0, i + 1).join('.');
    const struct: Bag = {};
    if (i < segments.length - 1) {
      for (const member of schema.nestedRequired[here.replaceAll('[]', '')] ?? []) {
        struct[member] = placeholder(`${here}.${member}`);
      }
    }
    node[key] = segment.endsWith('[]') ? [struct] : struct;
    node = struct;
  }
  return bag;
};

/** The SDK spelling of a CFn member: a first-letter flip on this population. */
const camel = (segment: string): string => segment.charAt(0).toLowerCase() + segment.slice(1);

/** The value at a schema path in an SDK input, every list index 0. */
const at = (input: Input | undefined, path: string): unknown => {
  let node: unknown = input;
  for (const segment of path.split('.')) {
    if (node == null || typeof node !== 'object') return undefined;
    node = (node as Input)[camel(segment.replace('[]', ''))];
    if (segment.endsWith('[]')) node = Array.isArray(node) ? node[0] : undefined;
  }
  return node;
};

const sent = (): Array<{ name: string; input: Input }> =>
  mockSend.mock.calls.map(([c]) => ({
    name: (c as { constructor: { name: string } }).constructor.name,
    input: (c as { input: Input }).input,
  }));
const commandInput = (name: string): Input | undefined =>
  sent().find((c) => c.name === name)?.input;
const writeNames = (): string[] => sent().map((c) => c.name);

const create = (bag: Bag, context?: Bag): Promise<unknown> =>
  new AgentCoreRuntimeProvider().create('Rt', TYPE, structuredClone(bag), context);
const update = (bag: Bag, context?: Bag): Promise<unknown> =>
  new AgentCoreRuntimeProvider().update(
    'Rt',
    RUNTIME_ID,
    TYPE,
    structuredClone(bag),
    { ...BASE },
    context
  );

beforeEach(() => {
  mockSend.mockReset();
  warnSpy.mockReset();
  mockSend.mockResolvedValue({
    agentRuntimeId: RUNTIME_ID,
    agentRuntimeArn: RUNTIME_ARN,
    status: 'READY',
    tags: {},
  });
});

const entries = [...AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS];

describe('the population is every required-free object struct of the schema', () => {
  it('has exactly one verdict per struct', () => {
    // The refusal of an emptied struct WITH a required member is
    // nested-required.ts's, which runs only for CFN_ENFORCED_TYPES.
    expect(CFN_ENFORCED_TYPES.has(TYPE)).toBe(true);
    const derived = Object.entries(schema.propertyShapes)
      .filter(
        ([path, shape]) => shape === 'object' && !schema.nestedRequired[path.replaceAll('[]', '')]
      )
      .map(([path]) => path)
      .sort();
    // A literal floor, so an emptied fixture cannot pass with no rows.
    expect(derived).toHaveLength(23);
    expect([...AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS.keys()].sort()).toEqual(derived);
  });

  it('lists every schema member of each refused struct, so the refusal reads them all', () => {
    for (const [path, verdict] of AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS) {
      if (verdict.kind !== 'refuse') continue;
      const [top, ...rest] = path.replaceAll('[]', '').split('.');
      const prefix = rest.length === 0 ? '' : `${rest.join('.')}.`;
      const children = (schema.nestedPropertyPaths[top!] ?? [])
        .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('.'))
        .map((p) => p.slice(prefix.length))
        .sort();
      expect(children.length).toBeGreaterThan(0);
      expect([...verdict.members].sort()).toEqual(children);
      expect([...verdict.objectMembers].sort()).toEqual(
        children.filter((child) => schema.propertyShapes[`${path}.${child}`] === 'object')
      );
    }
  });

  it('cites evidence for every verdict, or says it is unmeasured', () => {
    for (const verdict of AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS.values()) {
      expect(verdict.evidence).toMatch(/#\d+|^unmeasured: /);
    }
  });

  it('generates a bag that declares {} at each struct', () => {
    for (const [path] of entries) {
      let node: unknown = bagWith(path);
      for (const segment of path.split('.')) {
        node = (node as Bag)[segment.replace('[]', '')];
        if (segment.endsWith('[]')) node = (node as unknown[])[0];
      }
      expect(node).toEqual({});
    }
  });

  it('has only top-level refuse rows, the ones the pre-flight reads', () => {
    for (const [path, verdict] of entries) {
      if (verdict.kind === 'refuse') expect(path).toMatch(/^[A-Za-z]+$/);
    }
  });

  it('has no filled verdict: no runtime struct was measured to be default-filled', () => {
    expect(entries.filter(([, v]) => v.kind === 'filled')).toEqual([]);
  });
});

describe.each(entries.filter(([, v]) => v.kind === 'forward'))('forward: %s: {}', (path) => {
  it('a template-path create sends it as {}', async () => {
    await create(bagWith(path));
    expect(at(commandInput('CreateAgentRuntimeCommand'), path)).toEqual({});
  });

  it('a template-path update sends it as {}', async () => {
    await update(bagWith(path));
    expect(at(commandInput('UpdateAgentRuntimeCommand'), path)).toEqual({});
  });

  it.each([['replayingState'], ['desiredFromAwsReadback']])(
    'an update with %s sends it as {}',
    async (flag) => {
      await update(bagWith(path), { [flag]: true });
      expect(at(commandInput('UpdateAgentRuntimeCommand'), path)).toEqual({});
    }
  );
});

describe.each(entries.filter(([, v]) => v.kind === 'omitted'))('omitted: %s: {}', (path) => {
  it('a template-path create and update leave it out, with no refusal or warning', async () => {
    await create(bagWith(path));
    await update(bagWith(path));
    expect(commandInput('CreateAgentRuntimeCommand')).toBeDefined();
    expect(commandInput('UpdateAgentRuntimeCommand')).toBeDefined();
    expect(at(commandInput('CreateAgentRuntimeCommand'), path)).toBeUndefined();
    expect(at(commandInput('UpdateAgentRuntimeCommand'), path)).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

/**
 * What a pre-fix binary sent for each refused shape, as the SDK input
 * serializes it (`undefined`: the struct was left out). Literals, not the
 * builder, so a builder change that would make a pre-fix record unrestorable
 * fails here.
 */
const PRE_FIX_SENT: Record<string, Record<string, unknown>> = {
  RequestHeaderConfiguration: {
    '{}': undefined,
    'an unknown key only': { bogus: 1 },
    'a null member': { requestHeaderAllowlist: null },
    'a string': undefined,
    'an array': undefined,
  },
};

describe.each(entries.filter(([, v]) => v.kind === 'refuse'))('refuse: %s', (path, verdict) => {
  const members = verdict.kind === 'refuse' ? verdict.members : [];
  const objectMembers = verdict.kind === 'refuse' ? verdict.objectMembers : [];
  const cfnRefusal = verdict.kind === 'refuse' ? verdict.cfnRefusal : '';
  const remedy = verdict.kind === 'refuse' ? verdict.remedy : undefined;
  const shapes: Array<[string, unknown]> = [
    ['{}', {}],
    ['an unknown key only', { Bogus: 1 }],
    ['a null member', { [members[0]!]: null }],
    ['a string', 'x'],
    ['an array', []],
    ...objectMembers.flatMap((member): Array<[string, unknown]> => [
      [`${member} a string`, { [member]: 'x' }],
      [`${member} an array`, { [member]: [] }],
    ]),
  ];
  const bag = (value: unknown): Bag => ({ ...bagWith(path), [path]: value });
  const serialized = (name: string): unknown =>
    (JSON.parse(JSON.stringify(commandInput(name) ?? {})) as Input)[camel(path)];

  describe.each(shapes)('%s', (label: string, value) => {
    const preFix = (): unknown => {
      expect(Object.keys(PRE_FIX_SENT[path] ?? {})).toContain(label);
      return PRE_FIX_SENT[path]![label];
    };

    it('a template-path create throws before any AWS call', async () => {
      await expect(create(bag(value))).rejects.toThrow(
        `Cannot create BedrockAgentCore Runtime Rt: ${path}`
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a template-path update throws before any AWS call', async () => {
      await expect(update(bag(value))).rejects.toThrow(
        `Cannot update BedrockAgentCore Runtime Rt: ${path}`
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuseCreate throws it too, so a replacement keeps the old runtime', () => {
      expect(() => new AgentCoreRuntimeProvider().refuseCreate('Rt', TYPE, bag(value))).toThrow(
        path
      );
    });

    it('refuseCreate on a state replay does not throw', () => {
      expect(() =>
        new AgentCoreRuntimeProvider().refuseCreate('Rt', TYPE, bag(value), {
          replayingState: true,
        })
      ).not.toThrow();
    });

    // A record a pre-fix binary wrote stays restorable: the replay warns and
    // sends exactly what that binary sent for it.
    it('a state replay create warns and sends what a pre-fix binary sent', async () => {
      await create(bag(value), { replayingState: true });
      expect(writeNames()).toContain('CreateAgentRuntimeCommand');
      expect(serialized('CreateAgentRuntimeCommand')).toEqual(preFix());
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`BedrockAgentCore Runtime Rt: ${path} is empty or not`)
      );
    });

    it('a state replay update warns and sends what a pre-fix binary sent', async () => {
      await update(bag(value), { replayingState: true });
      expect(serialized('UpdateAgentRuntimeCommand')).toEqual(preFix());
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`BedrockAgentCore Runtime Rt: ${path} is empty or not`)
      );
    });

    // `readCurrentState` writes `{}` for an unset RequestHeaderConfiguration,
    // so a revert's `{}` is "unset": no refusal, no warning.
    it('drift --revert sends what a pre-fix binary sent, without a warning', async () => {
      await update(bag(value), { desiredFromAwsReadback: true });
      expect(serialized('UpdateAgentRuntimeCommand')).toEqual(preFix());
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  it('names what CloudFormation answers and what to write instead', async () => {
    const error = await create(bag({})).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain(cfnRefusal);
    expect((error as Error).message).toContain(`it declares none of ${members.join(', ')}`);
    expect(remedy).toBeDefined();
    expect((error as Error).message).toContain(`; ${remedy!}`);
  });

  it('an absent or null struct is a removal, not refused', async () => {
    for (const value of [undefined, null]) {
      mockSend.mockClear();
      await create(bag(value));
      await update(bag(value));
      expect(writeNames()).toContain('CreateAgentRuntimeCommand');
      expect(writeNames()).toContain('UpdateAgentRuntimeCommand');
      expect(serialized('UpdateAgentRuntimeCommand')).toBeUndefined();
    }
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('is empty or not'));
  });
});

// The full texts, pinned.
it('pins the refusal and replay-warning texts', async () => {
  const error = await update({
    ...BASE,
    RequestHeaderConfiguration: {},
  }).catch((e: unknown) => e as Error);
  expect((error as Error).message).toBe(
    'Cannot update BedrockAgentCore Runtime Rt: RequestHeaderConfiguration is empty: it ' +
      'declares none of RequestHeaderAllowlist. CloudFormation refuses this template ' +
      '(AgentCore answers "requestHeaderAllowlist must be provided when ' +
      'requestHeaderConfiguration is specified"), and sending it would leave the struct out ' +
      'instead, which on an update clears the live setting (UpdateAgentRuntime replaces the ' +
      'whole configuration); keep RequestHeaderAllowlist, or remove RequestHeaderConfiguration'
  );
  await update({ ...BASE, RequestHeaderConfiguration: {} }, { replayingState: true });
  expect(warnSpy).toHaveBeenCalledWith(
    'BedrockAgentCore Runtime Rt: RequestHeaderConfiguration is empty or not an object, which ' +
      'CloudFormation refuses in a template. Sending what the state record was deployed with, ' +
      'which leaves the struct out, so an update clears the live setting'
  );
});

// The struct #7921 measured: a declared allowlist still deploys.
it('RequestHeaderConfiguration with its allowlist is sent on create and update', async () => {
  const headers = { RequestHeaderAllowlist: ['X-Amzn-Bedrock-AgentCore-Runtime-Custom-A'] };
  const sdk = { requestHeaderAllowlist: ['X-Amzn-Bedrock-AgentCore-Runtime-Custom-A'] };
  const bag = { ...BASE, RequestHeaderConfiguration: headers };
  await create(bag);
  await update(bag);
  expect(commandInput('CreateAgentRuntimeCommand')!['requestHeaderConfiguration']).toEqual(sdk);
  expect(commandInput('UpdateAgentRuntimeCommand')!['requestHeaderConfiguration']).toEqual(sdk);
});
