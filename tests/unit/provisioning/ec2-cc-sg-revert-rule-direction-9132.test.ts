import { describe, it, expect } from 'vite-plus/test';
import { refuseCcGroupRevertChangingRules } from '../../../src/provisioning/providers/ec2/sg-revert-guard.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

const GROUP = 'sg-0123456789abcdef0';
const SG = 'AWS::EC2::SecurityGroup';
const LISTS = ['SecurityGroupIngress', 'SecurityGroupEgress'] as const;
const SIBLING_TYPE = {
  SecurityGroupIngress: 'AWS::EC2::SecurityGroupIngress',
  SecurityGroupEgress: 'AWS::EC2::SecurityGroupEgress',
} as const;
type List = (typeof LISTS)[number];

const rule = (port: number, description?: string): Record<string, unknown> => ({
  IpProtocol: 'tcp',
  FromPort: port,
  ToPort: port,
  CidrIp: '10.0.0.0/16',
  ...(description ? { Description: description } : {}),
});

const TARGETS: Array<[string, Record<string, unknown>, string | undefined]> = [
  ['its id', { GroupId: GROUP }, undefined],
  ['its name', { GroupName: 'web' }, 'web'],
  ['a redacted id', { GroupId: '***' }, 'web'],
  ['an unresolved id', { GroupId: { Ref: 'Sg' } }, 'web'],
];

function run(
  changedLists: readonly List[],
  siblingLists: readonly List[],
  target: Record<string, unknown>,
  groupName: string | undefined
): () => void {
  const previous: Record<string, unknown> = {};
  const desired: Record<string, unknown> = {};
  for (const key of LISTS) {
    previous[key] = [rule(443, 'recorded')];
    desired[key] = changedLists.includes(key)
      ? [rule(443, 'recorded'), rule(9999)]
      : [rule(443, 'recorded')];
  }
  const records = siblingLists.map(
    (key, i) => [`Rule${i}`, { resourceType: SIBLING_TYPE[key], properties: { ...target } }] as const
  );
  return () =>
    refuseCcGroupRevertChangingRules('Sg', GROUP, SG, desired, previous, records, groupName);
}

const subsets = <T>(items: readonly T[]): T[][] =>
  items.reduce<T[][]>((acc, item) => [...acc, ...acc.map((s) => [...s, item])], [[]]);

describe("a Cloud Control group's revert refuses only a changed list a same-direction standalone rule targets (go-to-k/cdkd#9132)", () => {
  const cases = subsets(LISTS).flatMap((changed) =>
    subsets(LISTS).flatMap((siblings) =>
      TARGETS.map(([label, target, groupName]) => ({ changed, siblings, label, target, groupName }))
    )
  );

  it('covers every combination of changed lists, sibling directions and targets', () => {
    expect(cases).toHaveLength(4 * 4 * TARGETS.length);
  });

  it.each(cases)(
    'changed=$changed siblings=$siblings targeted by $label',
    ({ changed, siblings, target, groupName }) => {
      const shouldRefuse = changed.some((key) => siblings.includes(key));
      const send = run(changed, siblings, target, groupName);
      if (shouldRefuse) {
        expect(send).toThrow(ResourceUpdateNotSupportedError);
        const refused = changed.filter((key) => siblings.includes(key));
        try {
          send();
        } catch (err) {
          const message = (err as Error).message;
          for (const key of LISTS) {
            if (refused.includes(key)) expect(message).toContain(key);
            else expect(message).not.toContain(`its ${key}`);
          }
        }
      } else {
        expect(send).not.toThrow();
      }
    }
  );

  it('the reported case: an ingress revert beside a standalone egress rule goes ahead', () => {
    expect(run(['SecurityGroupIngress'], ['SecurityGroupEgress'], { GroupId: GROUP }, undefined)).not.toThrow();
  });

  it('a standalone rule on ANOTHER group never refuses', () => {
    expect(
      run(['SecurityGroupIngress'], ['SecurityGroupIngress'], { GroupId: 'sg-0fffffffffffffff0' }, 'web')
    ).not.toThrow();
  });
});
