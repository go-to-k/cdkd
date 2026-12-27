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
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { resolveChildStackParameters } from '../../../src/cli/commands/diff-recursive/child-parameters.js';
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
  // Beside a read of a resource this diff replaces: the grandchild settles it through the child.
  Moved: { 'Fn::Join': ['', [{ Ref: 'P' }, { 'Fn::GetAtt': ['Mover', 'Value'] }]] },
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

/** The security check re-resolves a grant it updates, after the walk. */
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
      Resources: {
        ...readingResources('G'),
        // A grant over G, which the checks re-resolve after the walk.
        GSg: grant('G'),
      },
    })
  );
  writeFileSync(
    childPath,
    JSON.stringify({
      Parameters: { P: { Type: 'String' } },
      Conditions: { PIs: { 'Fn::Equals': [{ Ref: 'P' }, 'zz'] } },
      Resources: {
        ...readingResources('P'),
        PSg: grant('P'),
        Mover: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Name: 'mover', Type: 'String', Value: 'm-new' },
        },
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
  const backend = backendOf(fresh ? {} : {
    Parent: st({ Child: res({ Parameters: { P: 'old' } }, 'AWS::CloudFormation::Stack') }, 'Parent'),
    'Parent~Child': st(
      {
        Grand: res({ Parameters: { G: 'old' } }, 'AWS::CloudFormation::Stack'),
        PSg: sg('10.0.0.0/8'),
        Mover: {
          ...res({ Name: 'mover', Type: 'String', Value: 'm-old' }),
          attributes: { Value: 'm-old' },
        },
      },
      'Parent~Child'
    ),
    'Parent~Child~Grand': st({ GSg: sg('10.0.0.0/8') }, 'Parent~Child~Grand'),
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
  // Run after the walk, as `--fail-on` does: outside every stack's scope.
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

describe('cdkd diff --recursive prints no piece cut from a NoEcho parameter (#9418)', () => {
  for (const [pairName, values] of Object.entries(VALUE_PAIRS)) {
    for (const delimiter of DELIMITERS) {
      const positions = values[0].split(delimiter).length;
      for (const [handOnName, handOn] of Object.entries(HAND_ONS)) {
        for (let index = 0; index < positions; index++) {
          // The same piece in both values proves nothing.
          if (values[0].split(delimiter)[index] === values[1].split(delimiter)[index]) continue;
          // A created child reads no Mover attribute, so the grandchild's G stays unresolved.
          for (const fresh of handOnName === 'Moved' ? [false] : [false, true]) {
          it(`${pairName}: piece ${index} of a split by ${JSON.stringify(delimiter)}, handed on by ${handOnName}${fresh ? ', every stack new' : ''}`, async () => {
            const runs = [];
            for (const [n, value] of values.entries()) {
              const tag = `${pairName}-${delimiter === '' ? 'e' : 'd'}-${handOnName}-${index}-${fresh ? 'f' : 'r'}-${n}`;
              const run = await diffTree(value, delimiter, index, handOn, tag, fresh);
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
  }

  it("a check run after the walk re-resolves a child's grant under the child's cut names", async () => {
    const rule = (CidrIp: unknown, Description: unknown) => ({
      GroupDescription: 'd',
      SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp, Description }],
    });
    const childPath = join(dir, 'grant-child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { P: { Type: 'String' } },
        Resources: {
          Net: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: '10.0.0.0/8' } },
          SG: {
            Type: 'AWS::EC2::SecurityGroup',
            Properties: rule(
              { 'Fn::GetAtt': ['Net', 'Value'] },
              { 'Fn::Join': ['-', ['role', { Ref: 'P' }]] }
            ),
          },
        },
      })
    );
    const old = '10.0.0.0/16';
    for (const check of ['security', 'broadening'] as const) {
      const runs: string[][] = [];
      for (const value of VALUE_PAIRS['mixed']!) {
        const root = await buildDiffTree({
          stackName: 'Parent',
          displayName: 'Parent',
          region: 'us-east-1',
          template: {
            Parameters: { S: { Type: 'String', NoEcho: true } },
            Resources: {
              Child: {
                Type: 'AWS::CloudFormation::Stack',
                Metadata: { 'aws:asset:path': 'grant-child.json' },
                Properties: {
                  Parameters: { P: { 'Fn::Select': [0, { 'Fn::Split': ['', { Ref: 'S' }] }] } },
                },
              },
            },
          } as unknown as CloudFormationTemplate,
          nestedTemplates: { Child: childPath },
          recursive: true,
          stateBackend: backendOf({
            Parent: st(
              { Child: res({ Parameters: { P: 'old' } }, 'AWS::CloudFormation::Stack') },
              'Parent'
            ),
            'Parent~Child': st(
              {
                Net: { ...res({ Type: 'String', Value: old }), attributes: { Value: old } },
                SG: res(rule(old, 'role-old'), 'AWS::EC2::SecurityGroup'),
              },
              'Parent~Child'
            ),
          }),
          diffCalculator: new DiffCalculator(),
          parameters: { S: value },
          isNestedChild: false,
        });
        const child = root.children[0]!;
        lines.length = 0;
        if (check === 'security') await child.securityDiff!();
        else await child.checkChanges!(new ChangeAllowance([]), 'broadening');
        expect(lines.some((line) => line.includes('Resolved Ref to parameter: P'))).toBe(true);
        runs.push([...lines]);
      }
      expect(runs[1]).toEqual(runs[0]);
    }
  });



  it("a new parent's row masks a piece of a NoEcho list and keeps a public value", async () => {
    const childPath = join(dir, 'list-child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { P: { Type: 'String' }, Q: { Type: 'String' } },
        Resources: { Plain: { Type: 'AWS::SNS::Topic', Properties: {} } },
      })
    );
    const runs: string[][] = [];
    for (const list of [
      ['Q7-Z9', 'tail'],
      ['K3-X5', 'tail'],
    ]) {
      lines.length = 0;
      await buildDiffTree({
        stackName: 'Parent',
        displayName: 'Parent',
        region: 'us-east-1',
        template: {
          Parameters: {
            L: { Type: 'CommaDelimitedList', NoEcho: true },
            Pub: { Type: 'String' },
          },
          Resources: {
            Child: {
              Type: 'AWS::CloudFormation::Stack',
              Metadata: { 'aws:asset:path': 'list-child.json' },
              Properties: {
                Parameters: {
                  P: {
                    'Fn::Select': [0, { 'Fn::Split': ['-', { 'Fn::Select': [0, { Ref: 'L' }] }] }],
                  },
                  Q: { Ref: 'Pub' },
                },
              },
            },
          },
        } as unknown as CloudFormationTemplate,
        nestedTemplates: { Child: childPath },
        recursive: true,
        stateBackend: backendOf({}),
        diffCalculator: new DiffCalculator(),
        parameters: { L: list, Pub: 'public-value' },
        isNestedChild: false,
      });
      expect(lines).toContain('Resolved Ref to parameter: Pub resolved to public-value');
      runs.push([...lines]);
    }
    expect(runs[1]).toEqual(runs[0]);
  });

  for (const fresh of [false, true]) {
    it(`a child that cuts a whole NoEcho value handed to it prints no piece${fresh ? ', every stack new' : ''}`, async () => {
      const grandPath = join(dir, 'inherit-grand.json');
      writeFileSync(
        grandPath,
        JSON.stringify({
          Parameters: { G: { Type: 'String' } },
          Resources: readingResources('G'),
        })
      );
      const childPath = join(dir, 'inherit-child.json');
      writeFileSync(
        childPath,
        JSON.stringify({
          Parameters: { W: { Type: 'String' } },
          Resources: {
            Grand: {
              Type: 'AWS::CloudFormation::Stack',
              Metadata: { 'aws:asset:path': 'inherit-grand.json' },
              Properties: {
                Parameters: { G: { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'W' }] }] } },
              },
            },
          },
        })
      );
      const runs: string[][] = [];
      for (const value of VALUE_PAIRS['mixed']!) {
        lines.length = 0;
        await buildDiffTree({
          stackName: 'Parent',
          displayName: 'Parent',
          region: 'us-east-1',
          template: {
            Parameters: { S: { Type: 'String', NoEcho: true } },
            Resources: {
              Child: {
                Type: 'AWS::CloudFormation::Stack',
                Metadata: { 'aws:asset:path': 'inherit-child.json' },
                Properties: { Parameters: { W: { Ref: 'S' } } },
              },
            },
          } as unknown as CloudFormationTemplate,
          nestedTemplates: { Child: childPath },
          recursive: true,
          stateBackend: backendOf(
            fresh
              ? {}
              : {
                  Parent: st(
                    { Child: res({ Parameters: { W: '***' } }, 'AWS::CloudFormation::Stack') },
                    'Parent'
                  ),
                  'Parent~Child': st(
                    { Grand: res({ Parameters: { G: 'old' } }, 'AWS::CloudFormation::Stack') },
                    'Parent~Child'
                  ),
                }
          ),
          diffCalculator: new DiffCalculator(),
          parameters: { S: value },
          isNestedChild: false,
        });
        expect(lines.some((line) => line.includes('Parameter G: using'))).toBe(true);
        runs.push([...lines]);
      }
      expect(runs[1]).toEqual(runs[0]);
    });
  }

  it("a row's own NoEcho values mask its cut piece with no printing bag, and a public list prints", async () => {
    const template = {
      Parameters: {
        S: { Type: 'CommaDelimitedList', NoEcho: true },
        Pub: { Type: 'CommaDelimitedList' },
      },
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            Parameters: {
              P: { 'Fn::Select': [0, { 'Fn::Split': ['-', { 'Fn::Select': [0, { Ref: 'S' }] }] }] },
              Q: { 'Fn::Select': [0, { Ref: 'Pub' }] },
            },
          },
        },
      },
    } as unknown as CloudFormationTemplate;
    const runs: string[][] = [];
    for (const value of ['Q7-Z9', 'K3-X5']) {
      lines.length = 0;
      const resolved = await resolveChildStackParameters(
        template.Resources['Child']!,
        template,
        st({}, 'Parent'),
        'us-east-1',
        'Parent',
        backendOf({}),
        { S: [value, 'tail'], Pub: ['public-value', 'other'] },
        undefined
      );
      expect(resolved).toEqual({ P: value.split('-')[0], Q: 'public-value' });
      expect(lines.join('\n')).toContain('"public-value"');
      runs.push([...lines]);
    }
    expect(runs[1]).toEqual(runs[0]);
  });
});
