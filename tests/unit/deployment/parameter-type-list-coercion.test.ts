import { describe, expect, it } from 'vite-plus/test';
import {
  coerceParameterTypedValue,
  parameterTypeMayLoseSecretIdentity,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { isListParameterType } from '../../../src/utils/parameter-types.js';

/** Verbatim transcription of the old coercion; do not update it to match current code. */
function legacyCoerceParameterTypedValue(value: string, type: string): unknown {
  switch (type) {
    case 'Number':
      return Number(value);
    case 'List<Number>':
      return value.split(',').map((v) => Number(v.trim()));
    case 'CommaDelimitedList':
      return value.split(',').map((v) => v.trim());
    case 'String':
    default:
      return value;
  }
}

/** `List<String>` is deliberately absent: the AWS page does not list it. */
const BASE_TYPES = ['String', 'Number', 'List<Number>', 'CommaDelimitedList'] as const;

const AWS_SCALAR_TYPES = [
  'AWS::EC2::AvailabilityZone::Name',
  'AWS::EC2::Image::Id',
  'AWS::EC2::Instance::Id',
  'AWS::EC2::KeyPair::KeyName',
  'AWS::EC2::SecurityGroup::GroupName',
  'AWS::EC2::SecurityGroup::Id',
  'AWS::EC2::Subnet::Id',
  'AWS::EC2::Volume::Id',
  'AWS::EC2::VPC::Id',
  'AWS::Route53::HostedZone::Id',
] as const;

const AWS_LIST_TYPES = [
  'List<AWS::EC2::AvailabilityZone::Name>',
  'List<AWS::EC2::Image::Id>',
  'List<AWS::EC2::Instance::Id>',
  'List<AWS::EC2::SecurityGroup::GroupName>',
  'List<AWS::EC2::SecurityGroup::Id>',
  'List<AWS::EC2::Subnet::Id>',
  'List<AWS::EC2::Volume::Id>',
  'List<AWS::EC2::VPC::Id>',
  'List<AWS::Route53::HostedZone::Id>',
] as const;

/** CloudFormation does not enumerate these, but CDK admits them (`isListType` is a substring test). */
const CDK_ADMITTED_LIST_TYPES = ['List<String>', 'List<AWS::EC2::KeyPair::KeyName>'] as const;

/** An SSM type's value is a Parameter Store key, so none may coerce, including `Value<List<...>>`. */
const SSM_TYPES = [
  'AWS::SSM::Parameter::Name',
  'AWS::SSM::Parameter::Value<String>',
  'AWS::SSM::Parameter::Value<List<String>>',
  'AWS::SSM::Parameter::Value<CommaDelimitedList>',
  ...AWS_SCALAR_TYPES.map((t) => `AWS::SSM::Parameter::Value<${t}>`),
  ...AWS_SCALAR_TYPES.map((t) => `AWS::SSM::Parameter::Value<List<${t}>>`),
];

const MALFORMED_TYPES = [
  '',
  ' ',
  'List<',
  'List<>',
  'List<String',
  'list<String>',
  'LIST<String>',
  'AList<String>',
  'MyList<String>',
  ' List<String>',
  'List<String> ',
  'CommaDelimitedListExtra',
  'ExtraCommaDelimitedList',
  'commadelimitedlist',
  'Lis<String>',
  'String<List>',
];

const NESTED_LIST_TYPES = ['List<List<String>>', 'List<CommaDelimitedList>'];

const ALL_TYPES = [
  ...BASE_TYPES,
  ...AWS_SCALAR_TYPES,
  ...AWS_LIST_TYPES,
  ...CDK_ADMITTED_LIST_TYPES,
  ...SSM_TYPES,
  ...MALFORMED_TYPES,
  ...NESTED_LIST_TYPES,
];

const PROBE_VALUES = ['subnet-a, subnet-b', 'subnet-a', '', '1,2', 'a,  b ,c'];

/**
 * Classify by the returned value, recomputing the split exactly: a shape-only check passes wrong
 * answers.
 */
type DiffClass = 'string-to-comma-split-string-array';

function classifyDifference(before: unknown, after: unknown): DiffClass | 'UNCLASSIFIED' {
  if (typeof before !== 'string') return 'UNCLASSIFIED';
  const expected = before.split(',').map((v) => v.trim());
  if (JSON.stringify(after) !== JSON.stringify(expected)) return 'UNCLASSIFIED';
  return 'string-to-comma-split-string-array';
}

describe('coerceParameterTypedValue: differential walk over the declared type space', () => {
  it('produces only the one intended class of difference against the pre-fix behaviour', () => {
    const unclassified: string[] = [];
    const changedTypes = new Set<string>();
    const unchangedTypes = new Set<string>();

    for (const type of ALL_TYPES) {
      for (const value of PROBE_VALUES) {
        const before = legacyCoerceParameterTypedValue(value, type);
        const after = coerceParameterTypedValue(value, type);
        if (JSON.stringify(before) === JSON.stringify(after)) {
          unchangedTypes.add(type);
          continue;
        }
        changedTypes.add(type);
        if (classifyDifference(before, after) === 'UNCLASSIFIED') {
          unclassified.push(
            `type=${JSON.stringify(type)} value=${JSON.stringify(value)} ` +
              `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`
          );
        }
      }
    }

    expect(unclassified).toEqual([]);

    const both = [...changedTypes].filter((t) => unchangedTypes.has(t));
    expect(both).toEqual([]);

    // Keep these floors as literals: derived from the arrays they guard, they shrink with them.
    expect(BASE_TYPES.length).toBe(4);
    expect(AWS_SCALAR_TYPES.length).toBe(10);
    expect(AWS_LIST_TYPES.length).toBe(9);
    expect(CDK_ADMITTED_LIST_TYPES.length).toBe(2);
    expect(SSM_TYPES.length).toBe(24);
    expect(MALFORMED_TYPES.length).toBe(16);
    expect(NESTED_LIST_TYPES.length).toBe(2);
    expect(ALL_TYPES.length).toBe(67);
    expect(PROBE_VALUES.length).toBe(5);

    expect(changedTypes.size).toBe(13);
    expect(unchangedTypes.size).toBe(54);

    for (const type of [...AWS_LIST_TYPES, ...CDK_ADMITTED_LIST_TYPES, ...NESTED_LIST_TYPES]) {
      expect(changedTypes.has(type), `${type} must newly coerce to a list`).toBe(true);
    }
    for (const type of [...BASE_TYPES, ...AWS_SCALAR_TYPES, ...SSM_TYPES, ...MALFORMED_TYPES]) {
      expect(changedTypes.has(type), `${type} must keep its pre-fix behaviour`).toBe(false);
    }
  });
});

describe('coerceParameterTypedValue: the widened list family', () => {
  it.each([...AWS_LIST_TYPES, ...CDK_ADMITTED_LIST_TYPES, ...NESTED_LIST_TYPES])(
    'splits and space-trims a %s value into an array of strings',
    (type) => {
      expect(coerceParameterTypedValue('subnet-a,  subnet-b , subnet-c', type)).toEqual([
        'subnet-a',
        'subnet-b',
        'subnet-c',
      ]);
    }
  );

  it('keeps List<Number> numeric — it is the only list type whose elements are not strings', () => {
    expect(coerceParameterTypedValue('80, 20', 'List<Number>')).toEqual([80, 20]);
  });

  it('leaves the AWS-specific SCALAR types as strings', () => {
    for (const type of AWS_SCALAR_TYPES) {
      expect(coerceParameterTypedValue('sg-a,sg-b', type)).toBe('sg-a,sg-b');
    }
  });

  it('leaves the whole SSM family as a string — its value is a Parameter Store key', () => {
    for (const type of SSM_TYPES) {
      expect(coerceParameterTypedValue('/app/subnets,/app/more', type)).toBe(
        '/app/subnets,/app/more'
      );
    }
  });
});

describe('isListParameterType', () => {
  it('accepts CommaDelimitedList and every well-formed List<...> spelling', () => {
    for (const type of [
      'CommaDelimitedList',
      'List<Number>',
      ...AWS_LIST_TYPES,
      ...CDK_ADMITTED_LIST_TYPES,
      ...NESTED_LIST_TYPES,
    ]) {
      expect(isListParameterType(type), type).toBe(true);
    }
  });

  it('rejects scalars, the SSM outer form, and malformed spellings', () => {
    for (const type of ['String', 'Number', ...AWS_SCALAR_TYPES, ...SSM_TYPES, ...MALFORMED_TYPES]) {
      expect(isListParameterType(type), type).toBe(false);
    }
  });
});

describe('parameterTypeMayLoseSecretIdentity stays DERIVED from the widened coercion', () => {
  it('reports every list type as identity-losing without being told which they are', () => {
    for (const type of [
      'CommaDelimitedList',
      'List<Number>',
      ...AWS_LIST_TYPES,
      ...CDK_ADMITTED_LIST_TYPES,
    ]) {
      expect(parameterTypeMayLoseSecretIdentity(type), type).toBe(true);
    }
  });

  it('still clears String, the AWS scalars and the SSM family', () => {
    for (const type of ['String', ...AWS_SCALAR_TYPES, ...SSM_TYPES]) {
      expect(parameterTypeMayLoseSecretIdentity(type), type).toBe(false);
    }
  });
});
