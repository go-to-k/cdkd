/**
 * A value supplied for an SSM-typed parameter (a parent's nested-stack `Parameters`) is a Parameter
 * Store key, which CloudFormation reads as it reads a `Default`: on every route that binds one.
 */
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

import { ssmFedParameters } from '../../../src/analyzer/run-ssm-writes.js';
import { parentSuppliedNumbers } from '../../../src/deployment/parameter-constraints.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable, markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { aws, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const DEFAULT_KEY = '/app/default';
const KEY = '/app/supplied';
const STORE: Record<string, { Value: string; Type: string }> = {
  [DEFAULT_KEY]: { Value: 'from-default', Type: 'String' },
  [KEY]: { Value: ' from-supplied,second ', Type: 'String' },
  '/app/secure': { Value: 'AQICAHh-blob', Type: 'SecureString' },
};
// What CloudFormation binds from STORE[KEY], by the parameter's declared type.
const TYPES: ReadonlyArray<[type: string, bound: string | string[]]> = [
  ['AWS::SSM::Parameter::Value<String>', 'from-supplied,second'],
  ['AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>', 'from-supplied,second'],
  ['AWS::SSM::Parameter::Value<List<String>>', ['from-supplied', 'second']],
  ['AWS::SSM::Parameter::Value<CommaDelimitedList>', ['from-supplied', 'second']],
];
const SPELLINGS = [KEY, `  ${KEY}\n`];

const ssm = aws.ssm;
let reads: string[] = [];
beforeEach(() => {
  resetDoubles();
  reads = [];
  aws.ssm = async (command: { input?: { Name?: string } }) => {
    const name = command.input?.Name ?? '';
    reads.push(name);
    const stored = STORE[name];
    if (stored === undefined) throw Object.assign(new Error(''), { name: 'ParameterNotFound' });
    return { Parameter: stored };
  };
  return () => {
    aws.ssm = ssm;
  };
});

const template = (type: string, extra: Bag = {}): Bag => ({
  Parameters: { P: { Type: type, Default: DEFAULT_KEY, ...extra } },
  Resources: {
    T: {
      Type: 'AWS::SNS::Topic',
      Properties: {
        DisplayName: type.includes('List')
          ? { 'Fn::Join': ['|', { Ref: 'P' }] }
          : { Ref: 'P' },
      },
    },
  },
});
const shown = (bound: string | string[]): string =>
  Array.isArray(bound) ? bound.join('|') : bound;

interface DiffNode {
  changes: Array<{ logicalId: string; propertyChanges?: unknown }>;
  children: DiffNode[];
}

const messageOf =(error: unknown): string => {
  const parts: string[] = [];
  for (let at = error as Error | undefined; at !== undefined; at = at.cause as Error | undefined) {
    parts.push(at.message);
  }
  return parts.join('\n');
};

const rows = TYPES.flatMap(([type, bound]) =>
  SPELLINGS.map((spelled) => [type, JSON.stringify(spelled), spelled, bound] as const)
);

describe('the resolver binds what the supplied key names', () => {
  it.each(rows)('%s, key %s', async (type, _label, spelled, bound) => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    for (const asDeployed of [false, true]) {
      reads = [];
      const values = await resolver.resolveParameters(
        template(type) as never,
        { P: spelled },
        asDeployed ? { asDeployed } : undefined
      );
      expect({ ...values }).toEqual({ P: bound });
      expect(reads).toEqual([KEY]);
    }
  });
});

describe.each([
  ['a deploy given parameters', 'deploy', 'top'],
  ['a nested stack deploy', 'deploy', 'nested'],
  ['a diff given parameters', 'diff', 'top'],
  ['a nested stack diff', 'diff', 'nested'],
] as const)('%s', (_route, verb, level) => {
  it.each(rows)('%s, key %s', async (type, _label, spelled, bound) => {
    const w = new World();
    const own = template(type);
    const whole = level === 'top' ? own : { Resources: { C: w.nested(own, { P: spelled }) } };
    const parameters = level === 'top' ? { P: spelled } : undefined;
    if (verb === 'deploy') {
      expect(await w.deploy(whole, parameters ? { parameters } : {})).toBeUndefined();
      expect(w.sent.find((call) => call.id === 'T')?.props).toEqual({
        DisplayName: shown(bound),
      });
    } else {
      // A recorded stack: the diff then shows the property's new value.
      const before = level === 'top' ? own : { Resources: { C: w.nested(own) } };
      expect(await w.deploy(before)).toBeUndefined();
      reads = [];
      const { json } = await w.diff(whole, parameters ? { parameters } : {});
      const changes = (node: DiffNode): DiffNode['changes'] => [
        ...node.changes,
        ...node.children.flatMap(changes),
      ];
      const topic = changes(JSON.parse(json) as DiffNode).find((c) => c.logicalId === 'T');
      expect(topic?.propertyChanges).toEqual([
        {
          path: 'DisplayName',
          oldValue: 'from-default',
          newValue: shown(bound),
          requiresReplacement: false,
        },
      ]);
    }
    expect(reads).not.toContain(DEFAULT_KEY);
    expect(reads).toContain(KEY);
  });
});

describe('a supplied key the resolver cannot use', () => {
  it('is refused when Parameter Store holds no such key, naming where it came from', async () => {
    const w = new World();
    const error = await w.deploy(template(TYPES[0]![0]), { parameters: { P: '/app/missing' } });
    expect(w.sent).toEqual([]);
    const message = messageOf(error);
    expect(message).toContain('SSM parameter /app/missing (the value of template parameter P)');
    expect(message).toContain('fix the key the parent stack passes in its Parameters.');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('is refused when it names a SecureString, and bound as deployed for a caller that sends nothing', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const own = template(TYPES[0]![0]) as never;
    const error = await resolver
      .resolveParameters(own, { P: '/app/secure' })
      .catch((e: unknown) => e);
    expect(messageOf(error)).toContain('It is a SecureString');
    const deployed = await resolver.resolveParameters(
      own,
      { P: '/app/secure' },
      { asDeployed: true }
    );
    expect({ ...deployed }).toEqual({ P: 'AQICAHh-blob' });
  });

  it('is read even where nothing references the parameter, as CloudFormation reads it', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const unread = { ...template(TYPES[0]![0]), Resources: {} } as never;
    const error = await resolver
      .resolveParameters(unread, { P: '/app/missing' })
      .catch((e: unknown) => e);
    expect(messageOf(error)).toContain('was not found');
    reads = [];
    expect({ ...(await resolver.resolveParameters(unread, { P: KEY })) }).toEqual({
      P: 'from-supplied,second',
    });
    expect(reads).toEqual([KEY]);
    // A Default nothing references stays unread: CDK's BootstrapVersion.
    reads = [];
    expect({ ...(await resolver.resolveParameters(unread)) }).toEqual({});
    expect(reads).toEqual([]);
  });
});

describe('a NoEcho SSM-typed parameter given a key', () => {
  it('never logs the value read', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    logged.all.length = 0;
    await resolver.resolveParameters(template(TYPES[0]![0], { NoEcho: true }) as never, { P: KEY });
    expect(logged.all.join('\n')).toContain('resolving SSM parameter path <redacted>');
    expect(logged.all.join('\n')).not.toContain('from-supplied');
    expect(logged.all.join('\n')).not.toContain(KEY);
  });

  it('a parent passing a hidden key: the value read is not logged either', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    logged.all.length = 0;
    await resolver.resolveParameters(template(TYPES[0]![0]) as never, { P: KEY }, {
      hidden: new Set(['P']),
    });
    expect(logged.all.join('\n')).not.toContain('from-supplied');
    expect(logged.all.join('\n')).not.toContain(KEY);
  });

  it.each([
    ['ParameterNotFound', '/app/missing'],
    ['AccessDeniedException', '/app/denied'],
    ['a refusal of the lookup itself', '/app/refused'],
    ['SecureString', '/app/secure'],
  ])('a hidden key %s: the refusal does not spell the key', async (_kind, key) => {
    const denied = aws.ssm;
    aws.ssm = async (command: { input?: { Name?: string } }) => {
      if (command.input?.Name === '/app/denied') {
        throw Object.assign(new Error(`not authorized on arn:aws:ssm:::parameter${key}`), {
          name: 'AccessDeniedException',
        });
      }
      if (command.input?.Name === '/app/refused') {
        throw markNonRetryable(new Error(`SSM parameter ${key} is deleted by another stack`));
      }
      return denied(command);
    };
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    logged.all.length = 0;
    const error = await resolver
      .resolveParameters(template(TYPES[0]![0], { NoEcho: true }) as never, { P: key })
      .catch((e: unknown) => e);
    expect(messageOf(error)).toContain('SSM parameter <redacted> (the value of template parameter P)');
    expect(messageOf(error)).not.toContain(key);
    expect(logged.all.join('\n')).not.toContain(key);
  });

  it('a key a parent passed from its own NoEcho parameter: the value read is masked like the key', async () => {
    const w = new World();
    const whole = {
      Parameters: { K: { Type: 'String', NoEcho: true, Default: KEY } },
      Resources: { C: w.nested(template(TYPES[0]![0]), { P: { Ref: 'K' } }) },
    };
    expect(await w.deploy(whole)).toBeUndefined();
    expect(w.sent.find((call) => call.id === 'T')?.props).toEqual({
      DisplayName: 'from-supplied,second',
    });
    w.expectHidden('from-supplied,second', KEY.slice(1));
  });
});

describe('a nested stack diff given a key Parameter Store does not hold', () => {
  it('reports what the deploy refuses, as for a missing Default key', async () => {
    const reported = async (parameters: Bag, child: Bag) => {
      const w = new World();
      const whole = { Resources: { C: w.nested(child, parameters) } };
      logged.warn.length = 0;
      const { json } = await w.diff(whole, { refusals: true });
      const blocking = JSON.stringify((JSON.parse(json) as { children: Array<{ blocking: string[] }> }).children[0]!.blocking);
      return [blocking, logged.warn.join('\n')].join('\n').replaceAll('/app/missing', '<key>');
    };
    const message = 'SSM parameter <key> (the value of template parameter P) was not found';
    const supplied = await reported({ P: '/app/missing' }, template(TYPES[0]![0]));
    const defaulted = await reported({}, template(TYPES[0]![0], { Default: '/app/missing' }));
    expect(supplied).toContain(message);
    expect(supplied.split(message).length).toBe(defaulted.split(message).length);
  });
});

describe('a supplied key this run writes', () => {
  it('previews the supplied key, not the Default', () => {
    const seen: string[] = [];
    const { previewed } = ssmFedParameters(template(TYPES[0]![0]) as never, { P: ` ${KEY}` }, (path) => {
      seen.push(path);
      return path === KEY ? ({ kind: 'unknown' } as never) : undefined;
    });
    expect(seen).toEqual([KEY]);
    expect([...previewed]).toEqual(['P']);
  });
});

describe('a nested stack an earlier cdkd deployed with the key text', () => {
  const NOTE = 'or the key of an SSM-typed parameter, that an earlier cdkd sent';
  const seeded = async (spelled: string) => {
    const w = new World();
    const whole = { Resources: { C: w.nested(template(TYPES[0]![0]), { P: spelled }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    const child = w.states.get('R~C')!;
    (child.resources['T']!.properties as Bag)['DisplayName'] = spelled.trim();
    return { w, whole };
  };

  it.each(SPELLINGS.map((s) => [JSON.stringify(s), s] as const))(
    'is updated to the stored value by the next deploy of an unchanged parent, key %s',
    async (_label, spelled) => {
      const { w, whole } = await seeded(spelled);
      const { json } = await w.diff(whole);
      expect(json).toContain('"newValue":"from-supplied,second"');
      expect(await w.deploy(whole)).toBeUndefined();
      expect(logged.all.join('\n')).toContain(NOTE);
      expect(w.sent.find((call) => call.id === 'T')?.props).toEqual({
        DisplayName: 'from-supplied,second',
      });
    }
  );

  it('is corrected where the parent computes the key, from what its row recorded', async () => {
    const w = new World();
    const whole = {
      Parameters: { K: { Type: 'String', Default: KEY } },
      Resources: { C: w.nested(template(TYPES[0]![0]), { P: { Ref: 'K' } }) },
    };
    expect(await w.deploy(whole)).toBeUndefined();
    (w.states.get('R~C')!.resources['T']!.properties as Bag)['DisplayName'] = KEY;
    expect(await w.deploy(whole)).toBeUndefined();
    expect(w.sent.find((call) => call.id === 'T')?.props).toEqual({
      DisplayName: 'from-supplied,second',
    });
  });

  it('is corrected a level further down', async () => {
    const w = new World();
    const middle = { Resources: { G: w.nested(template(TYPES[0]![0]), { P: KEY }) } };
    const whole = { Resources: { C: w.nested(middle) } };
    expect(await w.deploy(whole)).toBeUndefined();
    (w.states.get('R~C~G')!.resources['T']!.properties as Bag)['DisplayName'] = KEY;
    expect(await w.deploy(whole)).toBeUndefined();
    expect(w.sent.find((call) => call.id === 'T')?.props).toEqual({
      DisplayName: 'from-supplied,second',
    });
  });

  it('is not run for key text the template itself spells, or a key inside a property name', async () => {
    const w = new World();
    const own = template(TYPES[0]![0]);
    (own['Resources'] as Record<string, Bag>)['T']!['Properties'] = {
      DisplayName: { Ref: 'P' },
      Tags: [{ Key: 'source', Value: KEY }],
    };
    const whole = { Resources: { C: w.nested(own, { P: 'Name' }) } };
    STORE['Name'] = { Value: 'named', Type: 'String' };
    expect(await w.deploy(whole)).toBeUndefined();
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).not.toContain(NOTE);
    expect(w.sent).toEqual([]);
    delete STORE['Name'];
  });

  it.each([
    ['a join with the key in its own text', { 'Fn::Join': ['', ['Name-', { Ref: 'P' }]] }],
    ['a sub with the key in its own text', { 'Fn::Sub': 'Name-${P}' }],
    ['the other branch of an If', { 'Fn::If': ['Yes', { Ref: 'P' }, 'Name'] }],
  ])('is not run for %s', async (_label, displayName) => {
    STORE['Name'] = { Value: 'named', Type: 'String' };
    const w = new World();
    const own = template(TYPES[0]![0]);
    own['Conditions'] = { Yes: { 'Fn::Equals': ['a', 'a'] } };
    (own['Resources'] as Record<string, Bag>)['T']!['Properties'] = { DisplayName: displayName };
    const whole = { Resources: { C: w.nested(own, { P: 'Name' }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).not.toContain(NOTE);
    delete STORE['Name'];
  });

  it('is not run for a Ref leaf whose value only contains the key', async () => {
    const w = new World();
    const whole = { Resources: { C: w.nested(template(TYPES[0]![0]), { P: KEY }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    (w.states.get('R~C')!.resources['T']!.properties as Bag)['DisplayName'] = `https://x${KEY}`;
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).not.toContain(NOTE);
  });

  it.each([
    [
      'after a list member AWS::NoValue removed',
      { Tags: [{ 'Fn::If': ['No', { Key: 'a', Value: 'b' }, { Ref: 'AWS::NoValue' }] }, { Key: 'k', Value: { Ref: 'P' } }] },
      { Tags: [{ Key: 'k', Value: KEY }] },
    ],
    [
      'where the other branch of an If spells the key',
      { DisplayName: { 'Fn::If': ['Yes', { Ref: 'P' }, KEY] } },
      { DisplayName: KEY },
    ],
  ])('is corrected %s', async (_label, properties, planted) => {
    const w = new World();
    const own = template(TYPES[0]![0]);
    own['Conditions'] = { Yes: { 'Fn::Equals': ['a', 'a'] }, No: { 'Fn::Equals': ['a', 'b'] } };
    (own['Resources'] as Record<string, Bag>)['T']!['Properties'] = properties;
    const whole = { Resources: { C: w.nested(own, { P: KEY }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    Object.assign(w.states.get('R~C')!.resources['T']!.properties as Bag, planted);
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).toContain(NOTE);
  });

  it.each([
    ['a join whose delimiter is the key', { 'Fn::Join': ['Name', ['a', { Ref: 'P' }, 'b']] }],
    ['a join that assembles the key from literals', { 'Fn::Join': ['', ['Na', 'me', { Ref: 'P' }]] }],
  ])('is not run for %s', async (_label, displayName) => {
    STORE['Name'] = { Value: 'named', Type: 'String' };
    const w = new World();
    const own = template(TYPES[0]![0]);
    (own['Resources'] as Record<string, Bag>)['T']!['Properties'] = { DisplayName: displayName };
    const whole = { Resources: { C: w.nested(own, { P: 'Name' }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).not.toContain(NOTE);
    delete STORE['Name'];
  });

  it('is corrected where an earlier cdkd bound a padded key untrimmed', async () => {
    const w = new World();
    const padded = `  ${KEY}\n`;
    const whole = { Resources: { C: w.nested(template(TYPES[0]![0]), { P: padded }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    (w.states.get('R~C')!.resources['T']!.properties as Bag)['DisplayName'] = padded;
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).toContain(NOTE);
  });

  it('is corrected where an If builds an object around the key', async () => {
    const w = new World();
    const own = template(TYPES[0]![0]);
    own['Conditions'] = { Yes: { 'Fn::Equals': ['a', 'a'] } };
    (own['Resources'] as Record<string, Bag>)['T']!['Properties'] = {
      Tags: { 'Fn::If': ['Yes', [{ Key: 'k', Value: { Ref: 'P' } }], []] },
    };
    const whole = { Resources: { C: w.nested(own, { P: KEY }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    (w.states.get('R~C')!.resources['T']!.properties as Bag)['Tags'] = [{ Key: 'k', Value: KEY }];
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).toContain(NOTE);
  });

  it('is not run again once its record holds the value', async () => {
    const w = new World();
    const whole = { Resources: { C: w.nested(template(TYPES[0]![0]), { P: KEY }) } };
    expect(await w.deploy(whole)).toBeUndefined();
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).not.toContain(NOTE);
    expect(w.sent).toEqual([]);
  });
});

describe('a short key a parent passed from its own NoEcho parameter', () => {
  it('is masked, and so is the value it names', async () => {
    STORE['xyz'] = { Value: 'short-key-value', Type: 'String' };
    const w = new World();
    const whole = {
      Parameters: { K: { Type: 'String', NoEcho: true, Default: 'xyz' } },
      Resources: { C: w.nested(template(TYPES[0]![0]), { P: { Ref: 'K' } }) },
    };
    expect(await w.deploy(whole)).toBeUndefined();
    expect(logged.all.join('\n')).not.toContain('short-key-value');
    expect(logged.all.join('\n')).not.toContain('path xyz');
    delete STORE['xyz'];
  });
});

describe('a supplied key spelled like a number', () => {
  it('is no Number spelling the Rules read: they read the value it names', () => {
    const own = template(TYPES[0]![0]) as never;
    expect([...parentSuppliedNumbers(own, { P: '123' })]).toEqual([]);
    expect([...parentSuppliedNumbers({ Parameters: { P: { Type: 'String' } } } as never, { P: '123' })]).toEqual(['P']);
  });
});
