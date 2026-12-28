/** Each way a nested stack's own template reads a value from outside the stack. */
import type { Bag } from './_held-reference-harness.js';

export const topic = (DisplayName: unknown, extra: Bag = {}): Bag => ({
  Type: 'AWS::SNS::Topic',
  Properties: { DisplayName },
  ...extra,
});
export const REF = '{{resolve:ssm:/feed}}';
export const SSM_TYPED = { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/feed' };
export const isOne = { 'Fn::Equals': [{ Ref: 'P' }, 'one'] };

/** Each way a child template reads the value; `T` shows `shown(value)`. */
export const READS: Record<string, { child: Bag; passed?: Bag; shown?: (value: string) => string }> = {
  'an inline reference': { child: { Resources: { T: topic(REF) } } },
  'an SSM-typed parameter with its own Default': {
    child: { Parameters: { P: SSM_TYPED }, Resources: { T: topic({ Ref: 'P' }) } },
  },
  'a reference beside a value the parent passes': {
    child: {
      Parameters: { S: { Type: 'String' } },
      Resources: { T: topic({ 'Fn::Sub': `\${S}-${REF}` }) },
    },
    passed: { S: 'own' },
    shown: (value) => `own-${value}`,
  },
  'a reference assembled by Fn::Sub': {
    child: {
      Parameters: { S: { Type: 'String' } },
      Resources: { T: topic({ 'Fn::Sub': '{{resolve:ssm:${S}}}' }) },
    },
    passed: { S: '/feed' },
  },
  'a reference in a plain parameter Default': {
    child: {
      Parameters: { D: { Type: 'String', Default: REF } },
      Resources: { T: topic({ Ref: 'D' }) },
    },
  },
  'a reference in a mapping': {
    child: {
      Mappings: { M: { a: { b: REF } } },
      Resources: { T: topic({ 'Fn::FindInMap': ['M', 'a', 'b'] }) },
    },
  },
  'a condition that picks a property branch': {
    child: {
      Parameters: { P: SSM_TYPED },
      Conditions: { IsOne: isOne },
      Resources: { T: topic({ 'Fn::If': ['IsOne', 'yes', 'no'] }) },
    },
    shown: (value) => (value === 'one' ? 'yes' : 'no'),
  },
  'a value beside AWS::StackName': {
    child: { Resources: { T: topic({ 'Fn::Sub': `\${AWS::StackName}|${REF}` }) } },
    shown: (value) => `*|${value}`,
  },
};
