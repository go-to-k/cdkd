import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { RESOURCE_NAME_KEYS } from '../../../src/analyzer/drift-aws-spellings.js';

const FUNCTION_KEYS = ['FunctionName', 'TargetFunctionArn'];

/** Types that take a function key and need no row, each with why. */
const NO_ROW: Readonly<Record<string, string>> = {
  'AWS::CloudFormation::Macro': 'CloudFormation keeps it; no read returns it',
  'AWS::Glue::UserDefinedFunction': 'names a Glue function',
  'AWS::Lambda::EventInvokeConfig': 'read back as declared; an alias goes in Qualifier',
  'AWS::Lambda::Function': 'its own name',
  'AWS::Lambda::Permission': 'read back as declared',
  'AWS::Lambda::Version': 'read back as declared',
  'AWS::Lambda::WebFunction': 'its own name',
  'AWS::Lambda::WebFunctionEndpoint': 'names a web function',
  'AWS::Lambda::WebFunctionRevision': 'names a web function',
};

const { types } = JSON.parse(
  readFileSync(
    new URL('../../fixtures/cfn-registry-top-level-properties.json', import.meta.url),
    'utf8'
  )
) as { types: Record<string, string[][]> };
const population = Object.entries(types).flatMap(([type, paths]) =>
  paths.flatMap(([key]) => (FUNCTION_KEYS.includes(key!) ? [{ type, key: key! }] : []))
);

describe('every registry type that names a Lambda function', () => {
  it.each(population)('$type $key has a respelling row or a verdict', ({ type, key }) => {
    const hasRow = RESOURCE_NAME_KEYS[type]?.[key]?.includes('function:') === true;
    expect(hasRow).not.toBe(Object.hasOwn(NO_ROW, type));
  });

  it('lists no verdict for a type the registry lacks', () => {
    const known = new Set(population.map(({ type }) => type));
    expect(Object.keys(NO_ROW).filter((type) => !known.has(type))).toEqual([]);
  });
});
