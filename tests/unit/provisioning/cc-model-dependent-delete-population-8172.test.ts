/**
 * go-to-k/cdkd#8172: every Cloud Control type whose delete handler may read
 * the previous resource model (a delete that removes nothing, or one that
 * detaches or writes beside its removal; classified from the delete
 * handler's declared IAM actions in the committed schema capture) has
 * a verdict:
 *
 * - a `MODEL_DEPENDENT_DELETES` row: measured to need the model, deleted with
 *   CloudFormation's calls;
 * - an `IDENTIFIER_ONLY_DELETES` entry: measured to delete from the
 *   identifier alone;
 * - or a line of `scripts/cc-model-dependent-delete-unreviewed-baseline.txt`,
 *   a ratchet that only shrinks.
 *
 * A type new to the capture fails until decided; a baseline line naming a
 * decided type, or one the population no longer holds, fails as stale.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  deleteShape,
  modelDependentDeletePopulation,
  parseBaseline,
} from '../../../scripts/cc-model-dependent-delete-population.ts';
import { MODEL_DEPENDENT_DELETES } from '../../../src/provisioning/cloud-control/model-dependent-deletes.js';

const root = resolve(__dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');

/** Measured to delete from the identifier alone, each with its evidence. */
const IDENTIFIER_ONLY_DELETES: Readonly<Record<string, string>> = {
  'AWS::CloudFormation::TypeActivation':
    'measured 2026-12-12 (CloudTrail, us-east-1): a bare DeleteResource by the type ARN made the ' +
    'handler send DescribeType(HOOK, the name derived from the ARN) then DeactivateType(arn), the ' +
    'calls CloudFormation sends; afterwards DescribeType by name answers TypeNotFoundException ' +
    '(by ARN it keeps answering the type as DEPRECATED); a CloudFormation stack delete sent the same DeactivateType(arn). No integ covers it: ' +
    'cc-model-dependent-deletes activates its hook out of band until go-to-k/cdkd#8179 is fixed',
};

const capture = read('tests/fixtures/cfn-delete-handler-actions.json');
const population = modelDependentDeletePopulation(capture);
const baseline = parseBaseline(read('scripts/cc-model-dependent-delete-unreviewed-baseline.txt'));
const rows = new Set(MODEL_DEPENDENT_DELETES.keys());
const reviewed = new Set(Object.keys(IDENTIFIER_ONLY_DELETES));

describe('model-dependent delete population (#8172)', () => {
  it('the capture is the full schema bundle, and the population is not vacuous', () => {
    // Literal floors, not read from the pool they guard: a capture or a
    // classifier that silently shrank would otherwise pass every check below.
    expect(Object.keys(JSON.parse(capture).deleteActions).length).toBeGreaterThanOrEqual(1800);
    expect(population.size).toBeGreaterThanOrEqual(260);
    expect([...population.values()].filter((s) => s === 'no-removal').length).toBeGreaterThanOrEqual(
      120
    );
    expect([...population.values()].filter((s) => s === 'write-first').length).toBeGreaterThanOrEqual(
      50
    );
    expect([...population.values()].filter((s) => s === 'detach-first').length).toBeGreaterThanOrEqual(
      60
    );
  });

  it('flags both measured types, each by its own shape', () => {
    expect(population.get('AWS::CloudFormation::HookTypeConfig')).toBe('no-removal');
    expect(population.get('AWS::IAM::VirtualMFADevice')).toBe('detach-first');
  });

  it('every type of the population has a verdict', () => {
    const inBaseline = new Set(baseline);
    const undecided = [...population.keys()].filter(
      (t) => !rows.has(t) && !reviewed.has(t) && !inBaseline.has(t)
    );
    expect(
      undecided,
      'measure each (bare Cloud Control delete vs CloudFormation delete) and add a MODEL_DEPENDENT_DELETES ' +
        'row or an IDENTIFIER_ONLY_DELETES entry; never add it to the baseline'
    ).toEqual([]);
  });

  it('the baseline only shrinks: no decided type, no type outside the population, no duplicate', () => {
    expect(baseline.filter((t) => rows.has(t) || reviewed.has(t))).toEqual([]);
    expect(baseline.filter((t) => !population.has(t))).toEqual([]);
    expect(baseline.length).toBe(new Set(baseline).size);
    // The ratchet's ceiling: a literal, lowered when a line leaves.
    expect(baseline.length).toBeLessThanOrEqual(310);
  });

  it('every row and reviewed entry names a type of the population (the classifier sees it)', () => {
    expect([...rows, ...reviewed].filter((t) => !population.has(t))).toEqual([]);
    expect([...rows].filter((t) => reviewed.has(t))).toEqual([]);
  });
});

describe('deleteShape (#8172)', () => {
  it.each([
    [['cloudformation:SetTypeConfiguration'], 'no-removal'],
    [[], 'no-removal'],
    [['acm:GetAccountConfiguration', 'acm:PutAccountConfiguration'], 'no-removal'],
    [['geo:DisassociateTrackerConsumer'], 'no-removal'],
    [['securityhub:BatchDisableStandards'], 'no-removal'],
    [['batch:UpdateJobQueue', 'batch:DeleteJobQueue'], 'write-first'],
    [['iam:PutRolePolicy', 'cognito-idp:DeleteGroup'], 'write-first'],
    [['route53:ChangeCidrCollection', 'route53:DeleteCidrCollection'], 'write-first'],
    [['securitylake:*', 'securitylake:DeleteDataLake'], 'write-first'],
    [['kms:CreateGrant', 'kms:RetireGrant', 'x:DeleteThing'], undefined],
    [['iam:DeactivateMFADevice', 'iam:DeleteVirtualMFADevice'], 'detach-first'],
    [['sagemaker:StopNotebookInstance', 'sagemaker:DeleteNotebookInstance'], 'detach-first'],
    [['guardduty:DisassociateMembers', 'guardduty:DeleteMembers'], 'detach-first'],
    [['sqs:DeleteQueue', 'sqs:GetQueueAttributes'], undefined],
    [['codestar-notifications:deleteNotificationRule'], undefined],
    [['cognito-idp:AdminDeleteUser'], undefined],
    [['kms:ScheduleKeyDeletion', 'kms:DescribeKey'], undefined],
    [['ssm:ResetServiceSetting'], undefined],
  ] as const)('%j -> %s', (actions, shape) => {
    expect(deleteShape(actions)).toBe(shape);
  });

  it('refuses an empty capture instead of reading an empty population', () => {
    expect(() => modelDependentDeletePopulation('{"deleteActions":{}}')).toThrow(/no deleteActions/);
  });
});
