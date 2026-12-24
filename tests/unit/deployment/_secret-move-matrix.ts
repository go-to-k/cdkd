/** Every way a template moves a secret value x every producer, reader and level that takes it. */
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { Harness } from './_secret-split-harness.js';

export const SECRETS: Record<string, string> = {
  db: 'alphaalpha-alphaone',
  other: 'bravobravo-bravotwo',
  two: 'deltadelta-deltaone',
};
const R = '{{resolve:secretsmanager:db}}';
const O = '{{resolve:secretsmanager:other}}';
const TWO = '{{resolve:secretsmanager:two}}';
const cut = (value: unknown): unknown => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', value] }] });
const SHAPES: Record<string, (value: unknown) => unknown> = {
  whole: (value) => value,
  piece: cut,
  prefixed: (value) => ({ 'Fn::Join': ['/', ['pre', value]] }),
  beside: (value) => ({ 'Fn::Join': ['/', [value, TWO]] }),
};
const parameter = (value: unknown): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value: value },
});
const replaced = (value: unknown): object => ({
  Type: 'AWS::SNS::Subscription',
  Properties: { Protocol: 'https', TopicArn: 't', Endpoint: value },
});
/** What takes the values: a property AWS updates, or one it replaces the resource for. */
export const PLACES = { updated: parameter, replaced };
export type Place = keyof typeof PLACES;
const attribute = (id: string, name: string): unknown => ({ 'Fn::GetAtt': [id, name] });

/** A producer per shape of `source`, and per producer a reader per shape of its attribute. */
function readers(source: unknown, place: Place): Record<string, object> {
  const reader = PLACES[place];
  const out: Record<string, object> = {};
  for (const [made, make] of Object.entries(SHAPES)) {
    out[`P${made}`] = parameter(make(source));
    for (const [read, shape] of Object.entries(SHAPES)) {
      out[`X${made}To${read}`] = reader(shape(attribute(`P${made}`, 'Value')));
    }
    out[`X${made}ToSub`] = reader({ 'Fn::Sub': `q/\${P${made}.Value}` });
  }
  return out;
}

export interface Side {
  /** What the stack or the parent's `Parameters` takes. */
  value: unknown;
  parameters?: Record<string, object>;
}
const literal = (value: unknown): Side => ({ value });
const fromParameter = (text: string, shape: (value: unknown) => unknown = (v) => v): Side => ({
  value: shape({ Ref: 'Given' }),
  parameters: { Given: { Type: 'String', Default: text } },
});
const pre = SHAPES['prefixed']!;
export const MOVES: Record<string, [from: Side, to: Side]> = {
  'R to O': [literal(R), literal(O)],
  'piece of R to piece of O': [literal(cut(R)), literal(cut(O))],
  'pre/R to pre/O': [literal(pre(R)), literal(pre(O))],
  'R to a piece': [literal(R), literal(cut(R))],
  'a piece to R': [literal(cut(R)), literal(R)],
  'R to pre/R': [literal(R), literal(pre(R))],
  'pre/R to a piece': [literal(pre(R)), literal(cut(R))],
  'a piece of R to pre/O': [literal(cut(R)), literal(pre(O))],
  'R to a parameter of it': [literal(R), fromParameter(R)],
  'a parameter of R to one of O': [fromParameter(R), fromParameter(O)],
  'pre/ a parameter of R to one of O': [fromParameter(R, pre), fromParameter(O, pre)],
  'a piece of R to that piece cut again': [literal(cut(R)), literal(cut(cut(R)))],
};

export interface Stacks {
  parent: CloudFormationTemplate;
  child?: CloudFormationTemplate;
  grandchild?: CloudFormationTemplate;
}
type Build = (side: Side) => Stacks;

const stack = (side: Side, resources: object, outputs?: object): CloudFormationTemplate =>
  ({
    ...(side.parameters && { Parameters: side.parameters }),
    Resources: resources,
    ...(outputs && { Outputs: outputs }),
  }) as unknown as CloudFormationTemplate;
const nested = (passed: unknown, path?: string): object => ({
  Type: 'AWS::CloudFormation::Stack',
  ...(path && { Metadata: { 'aws:asset:path': path } }),
  Properties: { TemplateURL: 'u', Parameters: { In: passed } },
});
const childOf = (resources: object, outputs: object): CloudFormationTemplate =>
  ({
    Parameters: { In: { Type: 'String' } },
    Resources: resources,
    Outputs: outputs,
  }) as unknown as CloudFormationTemplate;

/** Outputs that take the parameter, and those that take an attribute that repeats it. */
function childOutputs(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, shape] of Object.entries(SHAPES)) {
    out[`O${name}`] = shape({ Ref: 'In' });
    out[`A${name}`] = attribute(`P${name}`, 'Value');
  }
  return out;
}
function parentReaders(place: Place): Record<string, object> {
  const reader = PLACES[place];
  const out: Record<string, object> = {};
  for (const name of Object.keys(childOutputs())) {
    for (const [read, shape] of Object.entries(SHAPES)) {
      out[`Y${name}To${read}`] = reader(shape(attribute('Child', `Outputs.${name}`)));
    }
    out[`Y${name}ToSub`] = reader({ 'Fn::Sub': `q/\${Child.Outputs.${name}}` });
  }
  return out;
}
const values = (all: Record<string, unknown>): object =>
  Object.fromEntries(Object.entries(all).map(([name, value]) => [name, { Value: value }]));

export const LEVELS: Record<string, (grandchildPath: string, place: Place) => Build> = {
  'one stack': (_, place) => (side) => ({ parent: stack(side, readers(side.value, place)) }),
  child: (_, place) => (side) => ({
    parent: stack(side, { Child: nested(side.value) }),
    child: childOf(readers({ Ref: 'In' }, place), values(childOutputs())),
  }),
  'reader in the parent': (_, place) => (side) => ({
    parent: stack(side, { Child: nested(side.value), ...parentReaders(place) }),
    child: childOf(readers({ Ref: 'In' }, place), values(childOutputs())),
  }),
  grandchild: (path, place) => (side) => ({
    parent: stack(side, { Child: nested(side.value) }),
    child: childOf({ Inner: nested({ Ref: 'In' }, path) }, { Out: { Value: 'v' } }),
    grandchild: childOf(readers({ Ref: 'In' }, place), values(childOutputs())),
  }),
};

export const PIECES = Object.values(SECRETS).flatMap((text) => text.split('-'));
export const valuesOf = (h: Harness): Record<string, unknown> =>
  Object.fromEntries([...h.live].map(([id, properties]) => [id, properties['Value'] ?? properties['Endpoint']]));
/** Where the saved states hold text of a secret. */
export function clearText(h: Harness): string[] {
  const found: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (PIECES.some((piece) => value.includes(piece))) found.push(path);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    }
  };
  for (const [name, state] of h.states) walk(state, name);
  return found;
}
