/**
 * go-to-k/cdkd#9462, the `cdkd diff --recursive` route: a `NoEcho` value below the value scan's
 * floor, embedded by the parent in a longer string handed to a nested stack, prints in no line of
 * the child or of the grandchild the child hands it on to. Differential: each case runs with two
 * `NoEcho` values of the same shape, and every logged line and the rendered tree must be identical.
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
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

/** Below the floor, same shape, no character shared within a pair. */
const VALUE_PAIRS: Record<string, readonly [string, string]> = {
  three: ['Q-7', 'K-3'],
  two: ['Q7', 'K3'],
  one: ['Q', 'K'],
};

/** How the parent embeds its `NoEcho` `S` in the string it hands the child's `W`. */
const EMBEDS: Record<string, unknown> = {
  Sub: { 'Fn::Sub': 'p${S}' },
  SubVar: { 'Fn::Sub': ['p${X}', { X: { Ref: 'S' } }] },
  Join: { 'Fn::Join': ['', ['p', { Ref: 'S' }, '-z']] },
  If: { 'Fn::If': ['Always', { 'Fn::Sub': 'p${S}' }, 'other'] },
  // An element of a `NoEcho` list, and the digits of a `NoEcho` `Number`.
  List: { 'Fn::Join': ['', ['p', { 'Fn::Select': [0, { Ref: 'L' }] }]] },
  Number: { 'Fn::Sub': 'p${N}' },
};

/** Digits of the value's shape, so a pair's two `Number` values differ in every position. */
const digitsOf = (value: string): string => [...value].map((c) => c.charCodeAt(0) % 10).join('');
const parentParameters = (value: string) => ({ S: value, L: [value, 'tail'], N: digitsOf(value) });
const PARENT_PARAMETERS = {
  S: { Type: 'String', NoEcho: true },
  L: { Type: 'CommaDelimitedList', NoEcho: true },
  N: { Type: 'Number', NoEcho: true },
};

/** How a stack reads the parameter it was handed. */
const READS = (name: string): Record<string, unknown> => ({
  Plain: { Ref: name },
  Joined: { 'Fn::Join': ['+', [{ Ref: name }, 'c']] },
  Subbed: { 'Fn::Sub': `\${${name}}+d` },
  Cut: { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: name }] }] },
});

/** How the child hands its `W` on to the grandchild's `G`. */
const HAND_ONS: Record<string, unknown> = {
  Ref: { Ref: 'W' },
  Sub: { 'Fn::Sub': '${W}' },
  Join: { 'Fn::Join': ['', [{ Ref: 'W' }, 'g']] },
  Cut: { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'W' }] }] },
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

function readingResources(name: string): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(READS(name)).map(([id, value]) => [
      `${name}${id}`,
      { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: value } },
    ])
  );
}

const grant = (name: string) => ({
  Type: 'AWS::EC2::SecurityGroup',
  Properties: {
    GroupDescription: 'd',
    SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: { Ref: name } }],
  },
});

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
  dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-embed-9462-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function diffTree(
  value: string,
  embed: unknown,
  handOn: unknown,
  tag: string,
  fresh: boolean
): Promise<{ lines: string[]; printed: string }> {
  const childPath = join(dir, `child-${tag}.json`);
  const grandchildPath = join(dir, `grandchild-${tag}.json`);
  writeFileSync(
    grandchildPath,
    JSON.stringify({
      Parameters: { G: { Type: 'String' } },
      Conditions: { GIs: { 'Fn::Equals': [{ Ref: 'G' }, 'zz'] } },
      Resources: { ...readingResources('G'), GSg: grant('G') },
    })
  );
  writeFileSync(
    childPath,
    JSON.stringify({
      Parameters: { W: { Type: 'String' } },
      Conditions: { WIs: { 'Fn::Equals': [{ Ref: 'W' }, 'zz'] } },
      Resources: {
        ...readingResources('W'),
        WSg: grant('W'),
        Grand: {
          Type: 'AWS::CloudFormation::Stack',
          Metadata: { 'aws:asset:path': `grandchild-${tag}.json` },
          Properties: { Parameters: { G: handOn } },
        },
      },
    })
  );
  const sg = (cidr: string) =>
    res(
      {
        GroupDescription: 'd',
        SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: cidr }],
      },
      'AWS::EC2::SecurityGroup'
    );
  const backend = backendOf(
    fresh
      ? {}
      : {
          Parent: st(
            { Child: res({ Parameters: { W: 'old' } }, 'AWS::CloudFormation::Stack') },
            'Parent'
          ),
          'Parent~Child': st(
            {
              Grand: res({ Parameters: { G: 'old' } }, 'AWS::CloudFormation::Stack'),
              WSg: sg('10.0.0.0/8'),
            },
            'Parent~Child'
          ),
          'Parent~Child~Grand': st({ GSg: sg('10.0.0.0/8') }, 'Parent~Child~Grand'),
        }
  );
  lines.length = 0;
  const root = await buildDiffTree({
    stackName: 'Parent',
    displayName: 'Parent',
    region: 'us-east-1',
    template: {
      Parameters: PARENT_PARAMETERS,
      Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Metadata: { 'aws:asset:path': `child-${tag}.json` },
          // A node of its own per run: a note on a node outlives the run that made it.
          Properties: { Parameters: { W: structuredClone(embed) } },
        },
      },
    } as unknown as CloudFormationTemplate,
    nestedTemplates: { Child: childPath },
    recursive: true,
    stateBackend: backend,
    diffCalculator: new DiffCalculator(),
    parameters: parentParameters(value),
    isNestedChild: false,
  });
  const walk = async (n: DiffTreeNode): Promise<void> => {
    await n.securityDiff?.();
    await n.securityDiff?.(new ChangeAllowance(['AWS::EC2::SecurityGroup#SecurityGroupIngress']));
    await n.checkChanges?.(new ChangeAllowance([]), 'broadening');
    await n.checkChanges?.(new ChangeAllowance([]), 'destructive');
    for (const child of n.children) await walk(child);
  };
  await walk(root);
  return { lines: [...lines], printed: printed(root) };
}

describe('cdkd diff --recursive prints no sub-floor NoEcho value a parent embeds in a nested parameter (#9462)', () => {
  for (const [pairName, values] of Object.entries(VALUE_PAIRS)) {
    for (const [embedName, embed] of Object.entries(EMBEDS)) {
      for (const [handOnName, handOn] of Object.entries(HAND_ONS)) {
        for (const fresh of [false, true]) {
          it(`${pairName}: embedded by ${embedName}, handed on by ${handOnName}${fresh ? ', every stack new' : ''}`, async () => {
            const runs = [];
            for (const [n, value] of values.entries()) {
              const tag = `${pairName}-${embedName}-${handOnName}-${fresh ? 'f' : 'r'}-${n}`;
              const run = await diffTree(value, embed, handOn, tag, fresh);
              expect(
                run.lines.some((line) => line.includes('Resolved Ref to parameter: W')),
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
