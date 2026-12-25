/**
 * go-to-k/cdkd#9198: the outputs pass over a migrated nested stack's record binds the parameters
 * its parent passes, and a parent's pass reads its children's recorded outputs. Generated over
 * the passed value's shape x a `Default` x a secret the parent feeds, and over every spelling of
 * a read of a nested stack's output.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import {
  childParametersFromParentRecord,
  outputsMayReadNestedStacks,
  plainNestedOutputAttributes,
  withNestedOutputAttributes,
} from '../../../src/cli/commands/import/nested-outputs.js';

function record(resources: StackState['resources'], outputs: Record<string, unknown> = {}): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'P',
    region: 'us-east-1',
    resources,
    outputs: outputs as Record<string, string>,
    lastModified: 0,
  };
}

function parentWith(parameters: unknown): StackState {
  return record({
    Child: {
      physicalId: 'arn:cdkd-local:x:nested-stack/P/Child',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: parameters === undefined ? {} : { Parameters: parameters },
      dependencies: [],
    },
  });
}

const PASSED: Record<string, { value: unknown; bound: string | undefined }> = {
  string: { value: 'v', bound: 'v' },
  number: { value: 5, bound: '5' },
  boolean: { value: true, bound: 'true' },
  list: { value: ['a', 1, false], bound: 'a,1,false' },
  emptyString: { value: '', bound: '' },
  mask: { value: '***', bound: undefined },
  maskedSegment: { value: 'arn:aws:x:****:y', bound: undefined },
  dynamicReference: { value: '{{resolve:ssm-secure:p}}', bound: undefined },
  listWithMask: { value: ['a', '***'], bound: undefined },
  intrinsic: { value: { Ref: 'Nope' }, bound: undefined },
  nullValue: { value: null, bound: undefined },
};

describe('childParametersFromParentRecord (#9198)', () => {
  const cases = Object.entries(PASSED).flatMap(([shape, passed]) =>
    [true, false].flatMap((withDefault) =>
      [true, false].map((fedSecret) => ({ shape, passed, withDefault, fedSecret }))
    )
  );

  it.each(cases)('$shape / Default $withDefault / secret-fed $fedSecret', ({ passed, withDefault, fedSecret }) => {
    const child: CloudFormationTemplate = {
      Parameters: {
        P: { Type: 'String', ...(withDefault && { Default: 'the-default' }) },
        Untouched: { Type: 'String', Default: 'kept' },
      },
      Resources: {},
    };
    const { parameters, template } = childParametersFromParentRecord(
      parentWith({ P: passed.value }),
      'Child',
      child,
      { secret: new Set(fedSecret ? ['P'] : []), positioned: new Set() }
    );
    const bound = fedSecret ? undefined : passed.bound;
    if (bound === undefined) {
      expect(Object.hasOwn(parameters, 'P')).toBe(false);
      // Unbound: its Default must not stand in for what the parent passes.
      expect(template.Parameters?.['P']).toEqual({ Type: 'String' });
    } else {
      expect(parameters['P']).toBe(bound);
      expect(template).toBe(child);
    }
    expect(template.Parameters?.['Untouched']).toEqual({ Type: 'String', Default: 'kept' });
    expect(child.Parameters?.['P']?.Default).toBe(withDefault ? 'the-default' : undefined);
  });

  it.each([
    ['a NoEcho position under it', { noEchoLeaves: [['Parameters', 'P']] }, ['P']],
    ['a NoEcho position elsewhere', { noEchoLeaves: [['Other', 'P']] }, []],
    ['a masked-property fingerprint of Parameters', { maskedPropertyFingerprints: { Parameters: 'h' } }, ['P', 'Q']],
  ])('leaves unbound what the record marks secret: %s', (_name, marks, unboundNames) => {
    const parent = parentWith({ P: 'p-text', Q: 'q-text' });
    Object.assign(parent.resources['Child']!, marks);
    const child: CloudFormationTemplate = {
      Parameters: { P: { Type: 'String', Default: 'dp' }, Q: { Type: 'String', Default: 'dq' } },
      Resources: {},
    };
    const { parameters, template } = childParametersFromParentRecord(parent, 'Child', child, {
      secret: new Set(),
      positioned: new Set(),
    });
    for (const name of ['P', 'Q']) {
      const unbound = unboundNames.includes(name);
      expect(Object.hasOwn(parameters, name), name).toBe(!unbound);
      expect(template.Parameters?.[name]?.Default, name).toBe(
        unbound ? undefined : name === 'P' ? 'dp' : 'dq'
      );
    }
  });

  it('keeps every Default when the parent passes no Parameters', () => {
    const child: CloudFormationTemplate = {
      Parameters: { P: { Type: 'String', Default: 'd' } },
      Resources: {},
    };
    const out = childParametersFromParentRecord(parentWith(undefined), 'Child', child, {
      secret: new Set(),
      positioned: new Set(),
    });
    expect(out).toEqual({ parameters: {}, template: child });
  });

  it('drops every Default when the passed Parameters are not a map', () => {
    const child: CloudFormationTemplate = {
      Parameters: { P: { Type: 'String', Default: 'd' } },
      Resources: {},
    };
    const out = childParametersFromParentRecord(parentWith(['x']), 'Child', child, {
      secret: new Set(),
      positioned: new Set(),
    });
    expect(out.parameters).toEqual({});
    expect(out.template.Parameters).toEqual({ P: { Type: 'String' } });
  });
});

describe('plainNestedOutputAttributes (#9198)', () => {
  it.each([
    ['a plain string', 'https://q', 'https://q'],
    ['a number', 3, '3'],
    ['a mask', '***', undefined],
    ['a masked segment', 'a****b', undefined],
    ['a dynamic reference', '{{resolve:secretsmanager:s}}', undefined],
    ['an object', { a: 1 }, undefined],
  ])('%s', (_name, value, expected) => {
    const attributes = plainNestedOutputAttributes(record({}, { O: value }));
    expect(attributes).toEqual(expected === undefined ? {} : { 'Outputs.O': expected });
  });
});

describe('plainNestedOutputAttributes drops an output that names a secret (#9198)', () => {
  const SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEYvalue';
  const SECRET_NAME = 'Parent-Child-Team-Secret-Role-a1b2';
  it.each([
    [
      'a credential attribute of a child resource',
      {
        Key: {
          physicalId: 'AKIAEXAMPLE',
          resourceType: 'AWS::IAM::AccessKey',
          properties: {},
          attributes: { SecretAccessKey: SECRET_KEY },
          dependencies: [],
        },
      },
      SECRET_KEY,
    ],
    [
      "a grandchild's secret-named output",
      {
        Grand: {
          physicalId: 'arn:cdkd-local:x:nested-stack/P~Child/Grand',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: { 'Outputs.RoleName': SECRET_NAME },
          secretNamedAttributes: ['Outputs.RoleName'],
          dependencies: [],
        },
      },
      SECRET_NAME,
    ],
  ])('%s', (_name, resources, value) => {
    const child = record(resources as StackState['resources'], { Leaked: value, Plain: 'p' });
    expect(plainNestedOutputAttributes(child)).toEqual({ 'Outputs.Plain': 'p' });
  });
});

describe('outputsMayReadNestedStacks (#9198)', () => {
  const READS: Record<string, unknown> = {
    getAttArray: { 'Fn::GetAtt': ['Child', 'Outputs.X'] },
    getAttString: { 'Fn::GetAtt': 'Child.Outputs.X' },
    sub: { 'Fn::Sub': 'x-${Child.Outputs.X}' },
    subWithVariables: { 'Fn::Sub': ['${V}', { V: { 'Fn::GetAtt': ['Child', 'Outputs.X'] } }] },
    exportName: undefined,
  };
  it.each(Object.entries(READS))('%s reads the nested stack', (name, value) => {
    const template = {
      Resources: {},
      Outputs:
        name === 'exportName'
          ? { O: { Value: 'v', Export: { Name: { 'Fn::GetAtt': ['Child', 'Outputs.N'] } } } }
          : { O: { Value: value } },
    } as unknown as CloudFormationTemplate;
    expect(outputsMayReadNestedStacks(template, ['Child'])).toBe(true);
  });

  it.each([
    ['no Outputs', undefined],
    ['another resource', { O: { Value: { Ref: 'Queue' } } }],
    ['a longer id', { O: { Value: { 'Fn::GetAtt': ['ChildX', 'Arn'] } } }],
    ['a Sub of a longer id', { O: { Value: { 'Fn::Sub': '${ChildX.Arn}' } } }],
  ])('%s does not', (_name, outputs) => {
    const template = { Resources: {}, ...(outputs && { Outputs: outputs }) } as CloudFormationTemplate;
    expect(outputsMayReadNestedStacks(template, ['Child'])).toBe(false);
  });
});

describe('withNestedOutputAttributes (#9198)', () => {
  it('skips a child the record has no row for', async () => {
    const parent = parentWith(undefined);
    const children = new Map([['Gone', record({}, { X: 'x' })]]);
    await withNestedOutputAttributes(parent, children, async () => undefined);
    expect(parent.resources['Gone']).toBeUndefined();
    expect(parent.resources['Child']!.attributes).toBeUndefined();
  });

  it("keeps what the pass changed on a key the row already held, and the row's other keys", async () => {
    const parent = parentWith(undefined);
    parent.resources['Child']!.attributes = {
      'Outputs.X': 'legacy-plain',
      'Outputs.Z': 'legacy-z',
      Other: 'o',
    };
    const children = new Map([['Child', record({}, { X: 'fresh', Y: 'y', Z: 'z' })]]);
    await withNestedOutputAttributes(parent, children, async () => {
      const attributes = parent.resources['Child']!.attributes!;
      expect(attributes).toEqual({
        'Outputs.X': 'fresh',
        'Outputs.Y': 'y',
        'Outputs.Z': 'z',
        Other: 'o',
      });
      attributes['Other'] = '***';
      // The pass masks an injected key the row already held: the mask stays.
      attributes['Outputs.X'] = '***';
    });
    expect(parent.resources['Child']!.attributes).toEqual({
      'Outputs.X': '***',
      'Outputs.Z': 'legacy-z',
      Other: '***',
    });
  });

  it.each([
    ['no recorded attributes', undefined],
    ['recorded attributes', { Kept: 'k' }],
  ])('restores %s, on success and on a throw', async (_name, attributes) => {
    const parent = parentWith(undefined);
    if (attributes !== undefined) parent.resources['Child']!.attributes = { ...attributes };
    const children = new Map([['Child', record({}, { X: 'x' })]]);
    const seen = await withNestedOutputAttributes(parent, children, async () => ({
      ...parent.resources['Child']!.attributes,
    }));
    expect(seen).toEqual({ ...attributes, 'Outputs.X': 'x' });
    expect(parent.resources['Child']!.attributes).toEqual(attributes);
    await expect(
      withNestedOutputAttributes(parent, children, async () => {
        throw new Error('pass failed');
      })
    ).rejects.toThrow('pass failed');
    expect(parent.resources['Child']!.attributes).toEqual(attributes);
  });
});
