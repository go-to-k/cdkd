/**
 * go-to-k/cdkd#8154: `cdkd diff` prints a line above each stateful
 * replacement refusal it previews. It said "cdkd deploy refuses this plan
 * unless --force-stateful-recreation is passed", while the refusal below it
 * can say the flag alone cannot replace the resource (a declared name the
 * replacement would reuse, #8122; a name CloudFormation was measured keeping,
 * #7126) or that the resource's protection must go first (#2610).
 *
 * Every arm the refusal body can take, through both preview sites (the
 * template's plan refusal, `deployRefusalWarnings`, and a `--replace-resource`
 * target's, `previewReplaceResourceTargets`): the line above it names no
 * flag, so it cannot advise one the body refuses, and the body still names
 * its own next step.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  deployRefusalWarnings,
  STATEFUL_REFUSAL_LEAD_IN,
} from '../../../src/cli/commands/diff-recursive/refusals.js';
import { previewReplaceResourceTargets } from '../../../src/cli/commands/diff-recursive/replace-resource-preview.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const REGION = 'us-east-1';
const TABLE = 'AWS::DynamoDB::Table';
const ALONE = '--force-stateful-recreation alone cannot replace it';

interface Arm {
  name: string;
  resourceType: string;
  recorded: Record<string, unknown>;
  desired: Record<string, unknown>;
  replacing: string;
  /** What the body says in this arm (the premise that the arm was reached). */
  body: string;
}

const ARMS: Arm[] = [
  {
    name: 'plain: the flag alone lifts it',
    resourceType: TABLE,
    recorded: { KeySchema: 'a' },
    desired: { KeySchema: 'b' },
    replacing: 'KeySchema',
    body: 'Re-run with --force-stateful-recreation to confirm the data loss',
  },
  {
    name: 'declared name kept (#8122)',
    resourceType: TABLE,
    recorded: { TableName: 'tbl', KeySchema: 'a' },
    desired: { TableName: 'tbl', KeySchema: 'b' },
    replacing: 'KeySchema',
    body: `${ALONE}: the template declares TableName`,
  },
  {
    name: 'measured kept name (#7126)',
    resourceType: 'AWS::SageMaker::Domain',
    recorded: { DomainName: 'd', VpcId: 'vpc-a' },
    desired: { DomainName: 'd', VpcId: 'vpc-b' },
    replacing: 'VpcId',
    body: `${ALONE}: the new resource would keep the same DomainName`,
  },
  {
    name: 'recorded protection (#2610)',
    resourceType: 'AWS::RDS::DBInstance',
    recorded: { DeletionProtection: true, Engine: 'a' },
    desired: { DeletionProtection: true, Engine: 'b' },
    replacing: 'Engine',
    body: '--force-stateful-recreation alone does not remove the old resource',
  },
];

const record = (arm: Arm): ResourceState =>
  ({
    physicalId: 'r-old',
    resourceType: arm.resourceType,
    properties: arm.recorded,
    observedProperties: arm.recorded,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  }) as ResourceState;

const change = (arm: Arm, requiresReplacement: boolean): ResourceChange =>
  ({
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: arm.resourceType,
    currentProperties: arm.recorded,
    desiredProperties: arm.desired,
    propertyChanges: [
      {
        path: arm.replacing,
        oldValue: arm.recorded[arm.replacing],
        newValue: arm.desired[arm.replacing],
        requiresReplacement,
      },
    ],
  }) as ResourceChange;

const template = (arm: Arm): CloudFormationTemplate => ({
  Resources: { R: { Type: arm.resourceType, Properties: arm.desired } },
});

/** The invariant: one lead-in line, naming no flag, above a body naming its own step. */
function assertAgrees(text: string, body: string): void {
  const [lead, ...rest] = text.split('\n');
  expect(lead).toBe(STATEFUL_REFUSAL_LEAD_IN);
  expect(lead).not.toMatch(/--[a-z]/);
  expect(rest.join('\n')).toContain(body);
  expect(text).not.toContain('unless --force-stateful-recreation');
}

describe('the stateful refusal lead-in never contradicts its body (go-to-k/cdkd#8154)', () => {
  it('names no flag', () => {
    expect(STATEFUL_REFUSAL_LEAD_IN).not.toMatch(/--[a-z]/);
  });

  describe("the template's plan refusal (deployRefusalWarnings)", () => {
    it.each(ARMS.map((arm) => [arm.name, arm] as const))('%s', async (_name, arm) => {
      const reasons = await deployRefusalWarnings(
        new Map([['R', change(arm, true)]]),
        { R: record(arm) },
        {
          template: template(arm),
          ccRouteUnavailableReason: undefined,
          conditionSettled: () => true,
          stackName: 'S', stackRegion: REGION,
        }
      );
      expect(reasons).toHaveLength(1);
      assertAgrees(reasons[0]!, arm.body);
    });
  });

  describe("a --replace-resource target's refusal (previewReplaceResourceTargets)", () => {
    const targetArms: Array<readonly [string, Arm, string]> = [
      [ARMS[0]!.name, ARMS[0]!, 'Re-run with --force-stateful-recreation to confirm the data loss'],
      [ARMS[1]!.name, ARMS[1]!, 'the template declares TableName'],
    ];
    it.each(targetArms)('%s', async (_name, arm, body) => {
      const warned: string[] = [];
      const state: StackState = {
        version: STATE_SCHEMA_VERSION_CURRENT,
        region: REGION,
        stackName: 'S',
        resources: { R: record(arm) },
        outputs: {},
        lastModified: 0,
      };
      const { blocking } = await previewReplaceResourceTargets({
        changes: new Map([['R', change(arm, false)]]),
        targetIds: new Set(['R']),
        stackName: 'S',
        state,
        template: template(arm),
        conditions: {},
        scope: { stackName: 'S', template: template(arm), conditions: {}, stillUnknown: [] },
        warn: (message) => void warned.push(message),
      });
      expect(blocking).toEqual([]);
      const stateful = warned.filter((w) => w.startsWith(STATEFUL_REFUSAL_LEAD_IN));
      expect(stateful).toHaveLength(1);
      assertAgrees(stateful[0]!, body);
    });
  });
});
