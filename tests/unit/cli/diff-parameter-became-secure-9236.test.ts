/**
 * A plain `ssm` reference to a `String` is stored resolved. Once the parameter is a `SecureString`
 * the new side is the reference, and the stored value beside it is a secret `cdkd diff` must not
 * print.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OLD = 'hunter2-swordfish';
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: {
      send: vi.fn(async (command: { input?: { Name?: string } }) => ({
        Parameter:
          command.input?.Name === '/app/db'
            ? { Type: 'SecureString', Value: 'ciphertext' }
            : { Type: 'String', Value: 'public.example.com' },
      })),
    },
    secretsManager: { send: vi.fn().mockRejectedValue(new Error('unused')) },
    cloudFormation: { send: () => Promise.reject(new Error('unavailable')) },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  buildDiffTree,
  diffTreeToJson,
  renderDiffTree,
} from '../../../src/cli/commands/diff-recursive.js';
import type { StackState } from '../../../src/types/state.js';

const SHAPES: Record<string, [(read: string) => unknown, (text: string) => unknown]> = {
  'the whole value': [(read) => read, (text) => text],
  'inside Fn::Join': [
    (read) => ({ 'Fn::Join': ['', ['host=', read, ';']] }),
    (text) => `host=${text};`,
  ],
  'inside Fn::Sub': [(read) => ({ 'Fn::Sub': `host=${read};` }), (text) => `host=${text};`],
  'in a list': [(read) => ['a', read], (text) => ['a', text]],
  'in a map': [(read) => ({ Kept: 'a', Host: read }), (text) => ({ Kept: 'a', Host: text })],
};
const NESTING = ['the stack', 'a nested child', 'a parameter of a nested child'] as const;
const TYPE = 'AWS::SSM::Parameter';
const NESTED = 'AWS::CloudFormation::Stack';
const URL = 'https://s3.amazonaws.com/b/child.json';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-secure-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const record = (resourceType: string, properties: object): object => ({
  physicalId: 'p',
  resourceType,
  properties,
  attributes: {},
  dependencies: [],
});
const state = (stackName: string, resources: object): StackState =>
  ({ stackName, region: 'us-east-1', version: 17, lastModified: 0, outputs: {}, resources }) as never;

async function printed(shape: string, nesting: (typeof NESTING)[number], name: string) {
  const [write, store] = SHAPES[shape]!;
  const token = `{{resolve:ssm:${name}}}`;
  const passed = nesting === 'a parameter of a nested child';
  // The text of a `Sub` cannot name another intrinsic, so the child reads its parameter there.
  const written = JSON.parse(
    JSON.stringify(write(token)).replaceAll(
      JSON.stringify(token),
      JSON.stringify(passed ? { Ref: 'In' } : token)
    )
  ) as unknown;
  const value =
    passed && shape === 'inside Fn::Sub' ? { 'Fn::Sub': 'host=${In};' } : (written as object);
  const leaf = { Resources: { R: { Type: TYPE, Properties: { Type: 'String', Value: value } } } };
  const stored = { R: record(TYPE, { Type: 'String', Value: store(OLD) }) };
  const nested = nesting !== 'the stack';
  writeFileSync(
    join(dir, 'child.json'),
    JSON.stringify({ ...leaf, ...(passed && { Parameters: { In: { Type: 'String' } } }) })
  );
  const parameters = (text: string): object => (passed ? { Parameters: { In: text } } : {});
  const states: Record<string, StackState> = nested
    ? {
        S: state('S', { Child: record(NESTED, { TemplateURL: URL, ...parameters(OLD) }) }),
        'S~Child': state('S~Child', stored),
      }
    : { S: state('S', stored) };
  const root = await buildDiffTree({
    stackName: 'S',
    displayName: 'S',
    region: 'us-east-1',
    template: nested
      ? {
          Resources: {
            Child: {
              Type: NESTED,
              Metadata: { 'aws:asset:path': 'child.json' },
              Properties: { TemplateURL: URL, ...parameters(token) },
            },
          },
        }
      : leaf,
    parameters: {},
    nestedTemplates: { Child: join(dir, 'child.json') },
    recursive: true,
    stateBackend: {
      getState: async (id: string) =>
        states[id] ? { state: structuredClone(states[id]), etag: 'e' } : null,
    },
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  } as never);
  const lines: string[] = [];
  renderDiffTree(root, true, (line) => lines.push(line));
  const node = nested ? root.children[0]! : root;
  return {
    text: lines.join('\n'),
    json: JSON.stringify(diffTreeToJson(root)),
    changeType: node.changes.get('R')?.changeType,
  };
}

const rows = NESTING.flatMap((nesting) => Object.keys(SHAPES).map((shape) => ({ nesting, shape })));

describe('cdkd diff over a stored value whose parameter became a SecureString', () => {
  it.each(rows)('withholds the old side: $shape, in $nesting', async ({ nesting, shape }) => {
    const { text, json, changeType } = await printed(shape, nesting, '/app/db');
    // `--fail-on` counts the change as before.
    expect(changeType).toBe('UPDATE');
    expect(text).not.toContain(OLD);
    expect(json).not.toContain(OLD);
    expect(json).toContain('***');
  });

  it.each(rows)('shows it for a String: $shape, in $nesting', async ({ nesting, shape }) => {
    const { text, json } = await printed(shape, nesting, '/app/host');
    expect(text).toContain(OLD);
    expect(json).toContain(OLD);
  });
});
