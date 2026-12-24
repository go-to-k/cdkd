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
// The registry schema's top-level keys holding a write-only member (SourceSecurityGroupName).
const WRITE_ONLY: ReadonlySet<string> = new Set(['SecurityGroupIngress']);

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

// Cloud Control sends SecurityGroupIngress (it holds a write-only member) whenever any key but Tags
// changes; SecurityGroupEgress only when it changes itself.
function sentLists(changed: readonly List[]): List[] {
  return LISTS.filter(
    (key) =>
      changed.includes(key) ||
      (key === 'SecurityGroupIngress' && changed.includes('SecurityGroupEgress'))
  );
}

function run(
  changedLists: readonly List[],
  siblingLists: readonly List[],
  target: Record<string, unknown>,
  groupName: string | undefined,
  extra: {
    previous?: Record<string, unknown>;
    desired?: Record<string, unknown>;
    writeOnly?: ReadonlySet<string> | 'unknown';
  } = {}
): () => void {
  const previous: Record<string, unknown> = { ...extra.previous };
  const desired: Record<string, unknown> = { ...extra.desired };
  for (const key of LISTS) {
    previous[key] = [rule(443, 'recorded')];
    desired[key] = changedLists.includes(key)
      ? [rule(443, 'recorded'), rule(9999)]
      : [rule(443, 'recorded')];
  }
  const records = siblingLists.map(
    (key, i) => [`Rule${i}`, { resourceType: SIBLING_TYPE[key], properties: { ...target } }] as const
  );
  const writeOnly = extra.writeOnly === 'unknown' ? undefined : (extra.writeOnly ?? WRITE_ONLY);
  return () =>
    refuseCcGroupRevertChangingRules('Sg', GROUP, SG, desired, previous, records, groupName, writeOnly);
}

const subsets = <T>(items: readonly T[]): T[][] =>
  items.reduce<T[][]>((acc, item) => [...acc, ...acc.map((s) => [...s, item])], [[]]);

describe("a Cloud Control group's revert refuses only a list it sends that a same-direction standalone rule targets (go-to-k/cdkd#9132)", () => {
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
      const refused = sentLists(changed).filter((key) => siblings.includes(key));
      const send = run(changed, siblings, target, groupName);
      if (refused.length === 0) {
        expect(send).not.toThrow();
        return;
      }
      expect(send).toThrow(ResourceUpdateNotSupportedError);
      expect(send).toThrow(`its ${refused.join(' and ')} would be sent,`);
    }
  );

  it('the reported case: an ingress revert beside a standalone egress rule goes ahead', () => {
    expect(
      run(['SecurityGroupIngress'], ['SecurityGroupEgress'], { GroupId: GROUP }, undefined)
    ).not.toThrow();
  });

  it('an egress revert beside a standalone ingress rule is refused: the ingress list travels with it', () => {
    expect(
      run(['SecurityGroupEgress'], ['SecurityGroupIngress'], { GroupId: GROUP }, undefined)
    ).toThrow('its SecurityGroupIngress would be sent,');
  });

  it('a Tags-only revert beside a standalone ingress rule goes ahead: the ingress list does not travel with Tags', () => {
    expect(
      run([], ['SecurityGroupIngress'], { GroupId: GROUP }, undefined, {
        previous: { Tags: [{ Key: 'k', Value: 'a' }] },
        desired: { Tags: [{ Key: 'k', Value: 'b' }] },
      })
    ).not.toThrow();
  });

  it('a change to any other key beside a standalone ingress rule is refused', () => {
    expect(
      run([], ['SecurityGroupIngress'], { GroupId: GROUP }, undefined, {
        previous: { GroupDescription: 'a' },
        desired: { GroupDescription: 'b' },
      })
    ).toThrow('its SecurityGroupIngress would be sent,');
  });

  it('a list going from absent to empty counts as sent', () => {
    const records = [
      ['Rule', { resourceType: SIBLING_TYPE.SecurityGroupEgress, properties: { GroupId: GROUP } }],
    ] as const;
    const send = (): void =>
      refuseCcGroupRevertChangingRules(
        'Sg', GROUP, SG, { SecurityGroupEgress: [] }, {}, records, undefined, WRITE_ONLY
      );
    expect(send).toThrow('its SecurityGroupEgress would be sent,');
  });

  it('an unknown write-only set counts every present list as sent once anything changes', () => {
    expect(
      run(['SecurityGroupIngress'], ['SecurityGroupEgress'], { GroupId: GROUP }, undefined, {
        writeOnly: 'unknown',
      })
    ).toThrow('its SecurityGroupEgress would be sent,');
  });

  it('a schema that makes egress write-only too sends both lists even on a Tags-only revert', () => {
    expect(
      run([], ['SecurityGroupIngress', 'SecurityGroupEgress'], { GroupId: GROUP }, undefined, {
        previous: { Tags: [{ Key: 'k', Value: 'a' }] },
        desired: { Tags: [{ Key: 'k', Value: 'b' }] },
        writeOnly: new Set(['SecurityGroupIngress', 'SecurityGroupEgress']),
      })
    ).toThrow('its SecurityGroupIngress and SecurityGroupEgress would be sent,');
  });

  it('a standalone rule on ANOTHER group never refuses', () => {
    expect(
      run(['SecurityGroupIngress'], ['SecurityGroupIngress'], { GroupId: 'sg-0fffffffffffffff0' }, 'web')
    ).not.toThrow();
  });
});
