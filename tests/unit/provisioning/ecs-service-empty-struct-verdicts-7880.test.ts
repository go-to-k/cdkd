import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * Every `AWS::ECS::Service` nested struct a template can declare EMPTY (`{}`)
 * gets the answer CloudFormation gives (go-to-k/cdkd#7880).
 *
 * The population is derived from the schema fixture: every object struct
 * whose definition has no `required` member (one with a required member is
 * refused before any call by `nested-required.ts`). Each struct needs a
 * verdict in `ECS_SERVICE_EMPTY_STRUCT_VERDICTS`, and each is driven through
 * `create()` and a template-path `update()` with a bag GENERATED from the
 * schema (every enclosing struct filled with its required members), so no
 * hand-written row can hide a struct:
 *
 * - `forward`: the request carries the struct, empty, at its camelCase path.
 * - `refuse`: both throw before any AWS call; a state replay
 *   (`replayingState`, on create and update) and `drift --revert`
 *   (`desiredFromAwsReadback`) warn instead and send what a pre-fix binary
 *   sent.
 */

beforeEach(() => {
  process.env['CDKD_NO_WAIT'] = 'true';
});
afterEach(() => {
  delete process.env['CDKD_NO_WAIT'];
});

const { mockSend, warnSpy } = vi.hoisted(() => ({ mockSend: vi.fn(), warnSpy: vi.fn() }));

vi.mock('@aws-sdk/client-ecs', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-ecs')>('@aws-sdk/client-ecs');
  return {
    ...actual,
    ECSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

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

import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { ECS_SERVICE_EMPTY_STRUCT_VERDICTS } from '../../../src/provisioning/providers/ecs/empty-structs.js';
import {
  CFN_ENFORCED_TYPES,
  enforcedNestedRequired,
} from '../../../src/provisioning/nested-required.js';
import {
  emptyStructRefusal as s3EmptyStructRefusal,
  refuseEmptyStruct as s3RefuseEmptyStruct,
} from '../../../src/provisioning/providers/s3-bucket/empty-structs.js';

const TYPE = 'AWS::ECS::Service';
const SERVICE_ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';

type Bag = Record<string, unknown>;
type Input = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const schema = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-schemas/AWS-ECS-Service.json', import.meta.url), 'utf8')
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

/** The struct's enclosing structs, outermost first (`A`, `A.B[]`, ...). */
const enclosing = (path: string): string[] => {
  const segments = path.split('.');
  return segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join('.'));
};

/**
 * A service bag declaring `{}` at `path`, every enclosing struct holding its
 * schema-required members, every list one element long.
 */
const bagWith = (path: string): Bag => {
  const bag: Bag = { Cluster: 'my-cluster', TaskDefinition: 'my-task:1', DesiredCount: 0 };
  let node: Bag = bag;
  const segments = path.split('.');
  for (const [i, segment] of segments.entries()) {
    const key = segment.replace('[]', '');
    const here = segments.slice(0, i + 1).join('.');
    const struct: Bag = {};
    if (i < segments.length - 1) {
      for (const member of enforcedNestedRequired(TYPE)?.get(here.replaceAll('[]', '')) ?? []) {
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

const create = (bag: Bag, context?: Bag): Promise<unknown> =>
  new ECSProvider().create('Svc', TYPE, structuredClone(bag), context);
const update = (bag: Bag, context?: Bag): Promise<unknown> =>
  new ECSProvider().update(
    'Svc',
    SERVICE_ARN,
    TYPE,
    structuredClone(bag),
    { Cluster: 'my-cluster', TaskDefinition: 'my-task:1', DesiredCount: 0 },
    context
  );

beforeEach(() => {
  mockSend.mockReset();
  warnSpy.mockReset();
  mockSend.mockResolvedValue({
    service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' },
  });
});

const entries = [...ECS_SERVICE_EMPTY_STRUCT_VERDICTS];
const writeNames = (): string[] => sent().map((c) => c.name);

describe('the population is every required-free object struct of the schema', () => {
  it('has exactly one verdict per struct', () => {
    // The refusal of an emptied struct WITH a required member is
    // nested-required.ts's, which runs only for CFN_ENFORCED_TYPES.
    expect(CFN_ENFORCED_TYPES.has(TYPE)).toBe(true);
    const derived = Object.entries(schema.propertyShapes)
      .filter(
        ([path, shape]) => shape === 'object' && !enforcedNestedRequired(TYPE)?.has(path.replaceAll('[]', ''))
      )
      .map(([path]) => path)
      .sort();
    // A literal floor, so an emptied fixture cannot pass with no rows.
    expect(derived).toHaveLength(23);
    expect([...ECS_SERVICE_EMPTY_STRUCT_VERDICTS.keys()].sort()).toEqual(derived);
  });

  it('lists every schema member of each refused struct, so the refusal reads them all', () => {
    for (const [path, verdict] of ECS_SERVICE_EMPTY_STRUCT_VERDICTS) {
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
    for (const verdict of ECS_SERVICE_EMPTY_STRUCT_VERDICTS.values()) {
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
});

describe.each(entries.filter(([, v]) => v.kind === 'forward'))('forward: %s: {}', (path) => {
  it('a template-path create sends it as {}', async () => {
    await create(bagWith(path));
    expect(at(commandInput('CreateServiceCommand'), path)).toEqual({});
  });

  it('a template-path update sends it as {}', async () => {
    await update(bagWith(path));
    expect(at(commandInput('UpdateServiceCommand'), path)).toEqual({});
  });

  // The revert arms build some members on their own branches.
  it.each([['replayingState'], ['desiredFromAwsReadback']])(
    'an update with %s sends it as {}',
    async (flag) => {
      await update(bagWith(path), { [flag]: true });
      expect(at(commandInput('UpdateServiceCommand'), path)).toEqual({});
    }
  );

  it('a state replay create sends it as {}', async () => {
    await create(bagWith(path), { replayingState: true });
    expect(at(commandInput('CreateServiceCommand'), path)).toEqual({});
  });
});

describe.each(entries.filter(([, v]) => v.kind === 'refusedByPreflight'))(
  'refusedByPreflight: %s: {}',
  (path) => {
    it('a template-path create and update throw before any AWS call', async () => {
      // #3994's tag-list refusal, not some unrelated throw.
      const tagRefusal = /Tags of AWS::ECS::Service Svc is not a list of tags with a non-empty string Key/;
      await expect(create(bagWith(path))).rejects.toThrow(tagRefusal);
      await expect(update(bagWith(path))).rejects.toThrow(tagRefusal);
      expect(mockSend).not.toHaveBeenCalled();
    });
  }
);

it('has no filled verdict: no ECS service struct was measured to be default-filled', () => {
  expect(entries.filter(([, v]) => v.kind === 'filled')).toEqual([]);
});

/**
 * What a pre-fix binary sent for each refused shape, as the SDK serializes it
 * (`undefined`: the struct was left out). Literals, not the converter, so a
 * converter change that would make a pre-fix record unrestorable fails here.
 */
const PRE_FIX_SENT: Record<string, Record<string, unknown>> = {
  NetworkConfiguration: {
    '{}': undefined,
    'an unknown key only': undefined,
    'a null member': undefined,
    'a string': undefined,
    'an array': undefined,
    'AwsvpcConfiguration a string': { awsvpcConfiguration: {} },
    'AwsvpcConfiguration an array': { awsvpcConfiguration: {} },
  },
};

it('has only top-level refuse rows, the ones the service pre-flight reads', () => {
  for (const [path, verdict] of entries) {
    if (verdict.kind === 'refuse') expect(path).toMatch(/^[A-Za-z]+$/);
  }
});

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

  describe.each(shapes)('%s', (_label: string, value) => {
    it('a template-path create throws before any AWS call', async () => {
      await expect(create(bag(value))).rejects.toThrow(`Cannot create ECS service Svc: ${path}`);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a template-path update throws before any AWS call', async () => {
      await expect(update(bag(value))).rejects.toThrow(`Cannot update ECS service Svc: ${path}`);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it("refuseCreate throws it too, so a replacement keeps the old service", () => {
      expect(() => new ECSProvider().refuseCreate('Svc', TYPE, bag(value))).toThrow(path);
    });

    it("refuseCreate on a state replay does not throw (createService warns)", () => {
      expect(() =>
        new ECSProvider().refuseCreate('Svc', TYPE, bag(value), { replayingState: true })
      ).not.toThrow();
    });

    // A record a pre-fix binary wrote stays restorable: the replay warns and
    // sends exactly what that binary sent for it.
    const preFix = (): unknown => {
      expect(Object.keys(PRE_FIX_SENT[path] ?? {})).toContain(_label);
      return PRE_FIX_SENT[path]![_label];
    };

    it('a state replay create warns and sends what a pre-fix binary sent', async () => {
      await create(bag(value), { replayingState: true });
      expect(writeNames()).toContain('CreateServiceCommand');
      expect(
        JSON.parse(JSON.stringify(commandInput('CreateServiceCommand')))[camel(path)]
      ).toEqual(preFix());
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`${path} is empty or not`));
    });

    it.each([['replayingState'], ['desiredFromAwsReadback']])(
      'an update with %s warns and sends what a pre-fix binary sent',
      async (flag) => {
        await update(bag(value), { [flag]: true });
        expect(
          JSON.parse(JSON.stringify(commandInput('UpdateServiceCommand')))[camel(path)]
        ).toEqual(preFix());
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`${path} is empty or not`));
      }
    );
  });

  it('names what CloudFormation answers and what to write instead', async () => {
    const error = await create(bag({})).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain(cfnRefusal);
    expect((error as Error).message).toContain(`it declares none of ${members.join(', ')}`);
    // The issue asks the refusal to say what to write instead.
    expect(remedy).toBeDefined();
    expect((error as Error).message).toContain(`; ${remedy!}`);
  });

  it('an absent or null struct is a removal, not refused', async () => {
    for (const value of [undefined, null]) {
      mockSend.mockClear();
      await create(bag(value));
      await update(bag(value));
      expect(writeNames()).toEqual(['CreateServiceCommand', 'UpdateServiceCommand']);
    }
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('is empty or not'));
  });
});

// The full texts, pinned: the shared module must keep each type's wording
// (S3's is byte-identical to #7868's).
it('pins the refusal and replay-warning texts of ECS and S3', async () => {
  const error = await create({ ...bagWith('NetworkConfiguration'), NetworkConfiguration: {} }).catch(
    (e: unknown) => e as Error
  );
  expect((error as Error).message).toBe(
    'Cannot create ECS service Svc: NetworkConfiguration is empty: it declares none of ' +
      'AwsvpcConfiguration. CloudFormation refuses this template (ECS answers "AwsVpcConfig ' +
      'cannot be null" on create and update), and sending it would leave the struct out ' +
      'instead, which on an update keeps the live setting; keep AwsvpcConfiguration, or ' +
      'remove NetworkConfiguration'
  );
  mockSend.mockClear();
  await update({ ...bagWith('NetworkConfiguration'), NetworkConfiguration: {} }, {
    replayingState: true,
  });
  expect(warnSpy).toHaveBeenCalledWith(
    'ECS service Svc: NetworkConfiguration is empty or not an object, which CloudFormation ' +
      'refuses in a template. Sending what the state record was deployed with, which leaves ' +
      'the struct out, so an update keeps the live setting'
  );

  expect(s3EmptyStructRefusal('ObjectLockConfiguration.Rule', {}, 'ObjectLockConfiguration.Rule')).toBe(
    'ObjectLockConfiguration.Rule is empty: it declares none of DefaultRetention. ' +
      'CloudFormation refuses this template (S3 answers MalformedXML), and sending it would ' +
      'remove the live setting instead; declare a member of the struct, or remove the struct'
  );
  const s3Warn = vi.fn();
  s3RefuseEmptyStruct('ObjectLockConfiguration.Rule', {}, 'ObjectLockConfiguration.Rule', s3Warn);
  expect(s3Warn).toHaveBeenCalledWith(
    'ObjectLockConfiguration.Rule is empty or not an object, which CloudFormation refuses in a ' +
      'template. Sending what the state record was deployed with, which leaves the setting unset'
  );
});

// The struct #7880 measured: a declared AwsvpcConfiguration still deploys.
it('NetworkConfiguration with its AwsvpcConfiguration is sent on create and update', async () => {
  const network = {
    AwsvpcConfiguration: { Subnets: ['subnet-1'], AssignPublicIp: 'ENABLED' },
  };
  const sdk = { awsvpcConfiguration: { subnets: ['subnet-1'], assignPublicIp: 'ENABLED' } };
  const bag = { ...bagWith('NetworkConfiguration'), NetworkConfiguration: network };
  await create(bag);
  await update(bag);
  expect(JSON.parse(JSON.stringify(commandInput('CreateServiceCommand'))).networkConfiguration).toEqual(sdk);
  expect(JSON.parse(JSON.stringify(commandInput('UpdateServiceCommand'))).networkConfiguration).toEqual(sdk);
});
