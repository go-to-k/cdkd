/**
 * `cdkd diff --recursive` over a nested row whose whole `Parameters` value is an `Fn::If`
 * (go-to-k/cdkd#9474): the child is diffed with what the taken branch passes, as the deploy
 * passes it, and a NoEcho value inside a branch stays masked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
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
  type DiffTreeNode,
} from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const SECRET = 'pw-secret-9474-value';

function res(type: string, properties: Record<string, unknown>): ResourceState {
  return { physicalId: 'pid', resourceType: type, properties, attributes: {}, dependencies: [] };
}

function st(resources: Record<string, ResourceState>, stackName: string): StackState {
  return { stackName, region: 'us-east-1', resources, outputs: {}, version: 6, lastModified: 0 };
}

function backendOf(states: Record<string, StackState>): S3StateBackend {
  return {
    getState: async (stackName: string) => {
      const state = states[stackName];
      return state ? { state, etag: 'e' } : null;
    },
    saveState: vi.fn(),
    putState: vi.fn(),
    deleteState: vi.fn(),
  } as unknown as S3StateBackend;
}

function printed(node: DiffTreeNode): string {
  const lines: string[] = [];
  renderChangeLines(node.changes, (line) => lines.push(line));
  return `${lines.join('\n')}\n${JSON.stringify(diffTreeToJson(node))}`;
}

describe('cdkd diff --recursive reads a whole-block Fn::If nested row Parameters (#9474)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-9474-'));
    vi.clearAllMocks();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function treeOf(args: {
    stage: string;
    rowParameters: unknown;
    storedRowParameters: Record<string, unknown>;
    storedChildValue: unknown;
  }): Promise<DiffTreeNode> {
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { P: { Type: 'String', Default: 'dflt' } },
        Resources: {
          ChildRes: { Type: 'AWS::SSM::Parameter', Properties: { Value: { Ref: 'P' } } },
        },
      })
    );
    const backend = backendOf({
      Root: st(
        {
          Child: res('AWS::CloudFormation::Stack', { Parameters: args.storedRowParameters }),
        },
        'Root'
      ),
      'Root~Child': st(
        { ChildRes: res('AWS::SSM::Parameter', { Value: args.storedChildValue }) },
        'Root~Child'
      ),
    });
    return buildDiffTree({
      stackName: 'Root',
      displayName: 'Root',
      region: 'us-east-1',
      template: {
        Parameters: {
          Stage: { Type: 'String', Default: args.stage },
          Pw: { Type: 'String', NoEcho: true, Default: SECRET },
        },
        Conditions: { UseA: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
        Resources: {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: args.rowParameters },
          },
        },
      } as CloudFormationTemplate,
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: backend,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
  }

  const BOTH = { 'Fn::If': ['UseA', { P: 'a' }, { P: 'b' }] };
  const NO_VALUE_FALSE = { 'Fn::If': ['UseA', { P: 'a' }, { Ref: 'AWS::NoValue' }] };

  it.each([
    ['prod', 'a'],
    ['dev', 'b'],
  ])('Stage=%s passes P=%s: the child diffs clean', async (stage, value) => {
    const root = await treeOf({
      stage,
      rowParameters: BOTH,
      storedRowParameters: { P: value },
      storedChildValue: value,
    });
    expect(root.changes.get('Child')?.changeType).toBe('NO_CHANGE');
    expect(root.children[0]!.changes.get('ChildRes')?.changeType).toBe('NO_CHANGE');
  });

  it('shows the taken branch value as the change, not the Default', async () => {
    const root = await treeOf({
      stage: 'dev',
      rowParameters: BOTH,
      storedRowParameters: { P: 'a' },
      storedChildValue: 'a',
    });
    expect(root.children[0]!.changes.get('ChildRes')?.propertyChanges).toEqual([
      expect.objectContaining({ path: 'Value', oldValue: 'a', newValue: 'b' }),
    ]);
  });

  it('an AWS::NoValue branch passes nothing, so the child takes its Default', async () => {
    const root = await treeOf({
      stage: 'dev',
      rowParameters: NO_VALUE_FALSE,
      storedRowParameters: { P: 'a' },
      storedChildValue: 'a',
    });
    expect(root.children[0]!.changes.get('ChildRes')?.propertyChanges).toEqual([
      expect.objectContaining({ path: 'Value', oldValue: 'a', newValue: 'dflt' }),
    ]);
  });

  it('a NoEcho value inside the taken branch stays masked in the child', async () => {
    const root = await treeOf({
      stage: 'prod',
      rowParameters: { 'Fn::If': ['UseA', { P: { Ref: 'Pw' } }, { P: 'b' }] },
      storedRowParameters: { P: '***' },
      storedChildValue: 'old-value',
    });
    const child = root.children[0]!;
    expect(child.changes.get('ChildRes')?.propertyChanges).toEqual([
      expect.objectContaining({
        path: 'Value',
        oldValue: '(previous NoEcho value)',
        newValue: '***',
      }),
    ]);
    expect(printed(child)).not.toContain(SECRET);
    expect(printed(root)).not.toContain(SECRET);
  });

  it('control: a plain parameter in the taken branch is shown in plaintext', async () => {
    const root = await treeOf({
      stage: 'prod',
      rowParameters: { 'Fn::If': ['UseA', { P: { Ref: 'Stage' } }, { P: 'b' }] },
      storedRowParameters: { P: 'prod' },
      storedChildValue: 'old-value',
    });
    expect(root.children[0]!.changes.get('ChildRes')?.propertyChanges).toEqual([
      expect.objectContaining({ path: 'Value', oldValue: 'old-value', newValue: 'prod' }),
    ]);
  });
});
