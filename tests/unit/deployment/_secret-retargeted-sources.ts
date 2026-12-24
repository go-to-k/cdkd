/** Every way a template takes one secret, and every way a reader takes that input. */
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const API = '{{resolve:secretsmanager:api}}';
export const token = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
const piece = (value: unknown, index = 0): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': ['-', value] }],
});
const joined = (...items: unknown[]): unknown => ({ 'Fn::Join': ['/', items] });

/** Each way to write a value that takes `source`. */
const SHAPES: Record<string, (source: unknown) => unknown> = {
  whole: (source) => source,
  piece: (source) => piece(source),
  joined: (source) => joined(source, API),
  joinedAfter: (source) => joined(API, source),
  pieceJoined: (source) => joined(piece(source), API),
  encoded: (source) => ({ 'Fn::Base64': { 'Fn::Join': ['', ['pw=', source]] } }),
};

const parameterOf = (properties: object): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', ...properties },
});

const PRODUCED = ['whole', 'piece', 'joined', 'pieceJoined'];

/** Every shape over the source itself, beside one another in a bag, and over a repeating attribute. */
export function readersOf(source: unknown): Record<string, unknown> {
  const resources: Record<string, unknown> = {
    Bag: parameterOf({
      Tags: Object.fromEntries(
        Object.entries(SHAPES).map(([name, shape]) => [name, shape(source)])
      ),
      Value: 'v',
    }),
  };
  for (const [name, shape] of Object.entries(SHAPES)) {
    resources[`R${name}`] = parameterOf({ Value: shape(source) });
  }
  for (const producer of PRODUCED) {
    for (const [name, shape] of Object.entries(SHAPES)) {
      const read = { 'Fn::GetAtt': [`R${producer}`, 'Value'] };
      resources[`X${producer}To${name}`] = parameterOf({ Value: shape(read) });
    }
  }
  return resources;
}

/**
 * Shown by `cdkd diff` though the deploy sends nothing: a map where a joined parameter stands
 * beside a readable reference, and a piece of a property that AWS was sent a reference's text for.
 */
const SHOWN_UNCHANGED = ['Bag', 'XwholeTopiece', 'XpieceTopiece'];

export interface Source {
  shownUnchanged?: readonly string[];
  parent: (name: string) => CloudFormationTemplate;
  child?: CloudFormationTemplate;
  grandchild?: CloudFormationTemplate;
}
export const PASSED = {
  Parameters: { Passed: { Type: 'String' } },
  Resources: readersOf({ Ref: 'Passed' }),
} as unknown as CloudFormationTemplate;
export const passing = (value: unknown, extra: object = {}): CloudFormationTemplate =>
  ({
    ...extra,
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: 'u', Parameters: { Passed: value } },
      },
    },
  }) as unknown as CloudFormationTemplate;
const db = (text: string): object => ({ Parameters: { Db: { Type: 'String', Default: text } } });

export const SOURCES: Record<string, Source> = {
  'a parameter': {
    shownUnchanged: SHOWN_UNCHANGED,
    parent: (name) => ({ ...db(token(name)), Resources: readersOf({ Ref: 'Db' }) }) as never,
  },
  'a mapping entry': {
    shownUnchanged: SHOWN_UNCHANGED,
    parent: (name) =>
      ({
        Mappings: { Secrets: { dev: { db: token(name) } } },
        Resources: readersOf({ 'Fn::FindInMap': ['Secrets', 'dev', 'db'] }),
      }) as never,
  },
  'a reference built from a parameter': {
    parent: (name) =>
      ({
        ...db(name),
        Resources: readersOf({ 'Fn::Sub': '{{resolve:secretsmanager:${Db}}}' }),
      }) as never,
  },
  'a reference passed to a nested stack': {
    parent: (name) => passing(token(name)),
    child: PASSED,
  },
  'a parameter passed to a nested stack': {
    parent: (name) => passing({ Ref: 'Db' }, db(token(name))),
    child: PASSED,
  },
};
