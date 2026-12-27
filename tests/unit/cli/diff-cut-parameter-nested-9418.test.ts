/**
 * go-to-k/cdkd#9418, the `cdkd diff --recursive` route: a piece cut from a `NoEcho` parameter by
 * `Fn::Split` and handed to a nested stack, and on from there to a grandchild, prints in no line
 * and no rendered change. Differential: each case runs with two `NoEcho` values of the same length
 * and delimiter positions, and every logged line and the rendered tree must be identical.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const capture = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  const fns = {
    setLevel: vi.fn(),
    debug: capture,
    info: capture,
    warn: capture,
    error: capture,
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

import {
  buildDiffTree,
  diffTreeToJson,
  renderChangeLines,
  renderOutputChangeLines,
  type DiffTreeNode,
} from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

/** Same length and `-` position, no character shared within a pair. */
const VALUE_PAIRS: Record<string, readonly [string, string]> = {
  mixed: ['Q7-Z9', 'K3-X5'],
  digits: ['17-39', '24-58'],
};
const DELIMITERS = ['', '-'] as const;

/** How a stack reads the parameter it was handed. */
const READS = (name: string): Record<string, unknown> => ({
  Plain: { Ref: name },
  Joined: { 'Fn::Join': ['+', [{ Ref: name }, 'c']] },
  Subbed: { 'Fn::Sub': `\${${name}}+d` },
});
/** How the child hands its `P` on to the grandchild's `G`. */
const HAND_ONS: Record<string, unknown> = {
  Ref: { Ref: 'P' },
  Sub: { 'Fn::Sub': '${P}' },
  Join: { 'Fn::Join': ['', [{ Ref: 'P' }, 'g']] },
};

function res(properties: Record<string, unknown>, type = 'AWS::SSM::Parameter'): ResourceState {
  return { physicalId: 'pid', resourceType: type, properties, attributes: {}, dependencies: [] };
}

function st(resources: Record<string, ResourceState>, stackName: string): StackState {
  return { stackName, region: 'us-east-1', resources, outputs: {}, version: 6, lastModified: 0 };
}

function backendOf(states: Record<string, StackState>): S3StateBackend {
  return {
    getState: async (stackName: string) => {
      const state = Object.hasOwn(states, stackName) ? states[stackName] : undefined;
      return state ? { state, etag: 'e' } : null;
    },
    saveState: vi.fn(),
    putState: vi.fn(),
    deleteState: vi.fn(),
  } as unknown as S3StateBackend;
}

/** Each property reading `name` becomes one SSM parameter row, plus a condition over it. */
function readingResources(name: string): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(READS(name)).map(([id, value]) => [
      `${name}${id}`,
      { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: value } },
    ])
  );
}

function printed(node: DiffTreeNode): string {
  const out: string[] = [];
  const walk = (n: DiffTreeNode): void => {
    renderChangeLines(n.changes, (line) => out.push(line));
    renderOutputChangeLines(n.outputChanges, (line) => out.push(line));
    for (const child of n.children) walk(child);
  };
  walk(node);
  return `${out.join('\n')}\n${JSON.stringify(diffTreeToJson(node))}`;
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-cut-9418-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function diffTree(
  value: string,
  delimiter: string,
  index: number,
  handOn: unknown,
  tag: string
): Promise<{ lines: string[]; printed: string }> {
  const childPath = join(dir, `child-${tag}.json`);
  const grandchildPath = join(dir, `grandchild-${tag}.json`);
  writeFileSync(
    grandchildPath,
    JSON.stringify({
      Parameters: { G: { Type: 'String' } },
      Conditions: { GIs: { 'Fn::Equals': [{ Ref: 'G' }, 'zz'] } },
      Resources: readingResources('G'),
    })
  );
  writeFileSync(
    childPath,
    JSON.stringify({
      Parameters: { P: { Type: 'String' } },
      Conditions: { PIs: { 'Fn::Equals': [{ Ref: 'P' }, 'zz'] } },
      Resources: {
        ...readingResources('P'),
        Grand: {
          Type: 'AWS::CloudFormation::Stack',
          Metadata: { 'aws:asset:path': `grandchild-${tag}.json` },
          Properties: { Parameters: { G: handOn } },
        },
      },
    })
  );
  const backend = backendOf({
    Parent: st({ Child: res({ Parameters: { P: 'old' } }, 'AWS::CloudFormation::Stack') }, 'Parent'),
    'Parent~Child': st(
      { Grand: res({ Parameters: { G: 'old' } }, 'AWS::CloudFormation::Stack') },
      'Parent~Child'
    ),
    'Parent~Child~Grand': st({}, 'Parent~Child~Grand'),
  });
  lines.length = 0;
  const root = await buildDiffTree({
    stackName: 'Parent',
    displayName: 'Parent',
    region: 'us-east-1',
    template: {
      Parameters: { S: { Type: 'String', NoEcho: true } },
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Metadata: { 'aws:asset:path': `child-${tag}.json` },
          Properties: {
            Parameters: {
              P: { 'Fn::Select': [index, { 'Fn::Split': [delimiter, { Ref: 'S' }] }] },
            },
          },
        },
      },
    } as unknown as CloudFormationTemplate,
    nestedTemplates: { Child: childPath },
    recursive: true,
    stateBackend: backend,
    diffCalculator: new DiffCalculator(),
    parameters: { S: value },
    isNestedChild: false,
  });
  return { lines: [...lines], printed: printed(root) };
}

describe('cdkd diff --recursive prints no piece cut from a NoEcho parameter (#9418)', () => {
  for (const [pairName, values] of Object.entries(VALUE_PAIRS)) {
    for (const delimiter of DELIMITERS) {
      const positions = values[0].split(delimiter).length;
      for (const [handOnName, handOn] of Object.entries(HAND_ONS)) {
        for (let index = 0; index < positions; index++) {
          it(`${pairName}: piece ${index} of a split by ${JSON.stringify(delimiter)}, handed on by ${handOnName}`, async () => {
            const runs = [];
            for (const [n, value] of values.entries()) {
              const tag = `${pairName}-${delimiter === '' ? 'e' : 'd'}-${handOnName}-${index}-${n}`;
              const run = await diffTree(value, delimiter, index, handOn, tag);
              expect(
                run.lines.some((line) => line.includes('Resolved Ref to parameter: G')),
                run.lines.join('\n')
              ).toBe(true);
              runs.push({ ...run, lines: run.lines.map((line) => line.replaceAll(tag, 'T')) });
            }
            expect(runs[1]!.lines).toEqual(runs[0]!.lines);
            expect(runs[1]!.printed.replaceAll(/child-[^"]*?\.json/g, '')).toEqual(
              runs[0]!.printed.replaceAll(/child-[^"]*?\.json/g, '')
            );
          });
        }
      }
    }
  }
});
