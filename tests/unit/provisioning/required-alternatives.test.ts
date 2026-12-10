/**
 * Member-alternatives pre-flight (issue #7942): a block that declares none of
 * its measured alternatives, or several where two were measured refused.
 *
 * The cases are GENERATED over every rule of `REQUIRED_ALTERNATIVES`, each
 * placed at its own path both as plain objects and with every segment inside
 * an array, so a rule added later is checked by the same invariants. The
 * hand-written cases below pin the issue's own templates and the registry
 * entry point.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  REQUIRED_ALTERNATIVES,
  buildRequiredAlternativesMessage,
  findRequiredAlternativesViolations,
  type RequiredAlternativesRule,
} from '../../../src/provisioning/required-alternatives.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const REF = { Ref: 'SomeParameter' };
const IF_NO_VALUE = { 'Fn::If': ['IsProd', 'x', { Ref: 'AWS::NoValue' }] };

/** Place `block` at `path`; `arrays` wraps every segment's value in a one-element list. */
function placed(path: string, block: unknown, arrays: boolean): Record<string, unknown> {
  if (path === '') return block as Record<string, unknown>;
  let value: unknown = block;
  for (const segment of path.split('.').reverse()) {
    value = { [segment]: arrays ? [value] : value };
  }
  return value as Record<string, unknown>;
}

const fill = (members: readonly string[], value: unknown = 'v'): Record<string, unknown> =>
  Object.fromEntries(members.map((member) => [member, value]));

/** Members shared by EVERY arm (e.g. `Version`): present in each case, so no arm fails on them. */
const shared = (rule: RequiredAlternativesRule): string[] =>
  rule.arms.length < 2
    ? []
    : rule.arms[0]!.filter((member) => rule.arms.every((arm) => arm.includes(member)));

const ruleCases = [...REQUIRED_ALTERNATIVES].flatMap(([resourceType, rules]) =>
  rules.flatMap((rule) =>
    [false, true]
      .filter((arrays) => !(arrays && rule.path === ''))
      .map((arrays) => ({
        name: `${resourceType} ${rule.path || '(top)'}${arrays ? ' [arrays]' : ''}`,
        resourceType,
        rule,
        arrays,
      }))
  )
);

function check(resourceType: string, rule: RequiredAlternativesRule, block: unknown, arrays: boolean) {
  return findRequiredAlternativesViolations(resourceType, placed(rule.path, block, arrays), [rule]);
}

describe.each(ruleCases)('$name', ({ resourceType, rule, arrays }) => {
  it('refuses a block that declares no alternative', () => {
    const violations = check(resourceType, rule, { ...fill(shared(rule)), Unrelated: 1 }, arrays);
    expect(violations.map((v) => v.kind)).toEqual(['none']);
    expect(violations[0]!.path.replace(/\[0\]/g, '')).toBe(rule.path);
  });

  it('passes each single alternative', () => {
    for (const arm of rule.arms) {
      expect(check(resourceType, rule, fill(arm), arrays), arm.join('+')).toEqual([]);
    }
  });

  it('treats an intrinsic or null member as possibly present', () => {
    for (const arm of rule.arms) {
      for (const value of [REF, IF_NO_VALUE, null]) {
        const block = { ...fill(arm), [arm[arm.length - 1]!]: value };
        expect(check(resourceType, rule, block, arrays)).toEqual([]);
      }
    }
  });

  it('skips a block, or an ancestor, that is an unresolved intrinsic', () => {
    expect(check(resourceType, rule, IF_NO_VALUE, arrays)).toEqual([]);
    if (rule.path !== '') {
      const [top] = rule.path.split('.');
      expect(findRequiredAlternativesViolations(resourceType, { [top!]: REF }, [rule])).toEqual([]);
    }
  });

  it('skips an absent block', () => {
    expect(findRequiredAlternativesViolations(resourceType, {}, [rule])).toEqual(
      rule.path === '' ? [expect.objectContaining({ kind: 'none' })] : []
    );
  });

  if (rule.arms.length >= 2) {
    it(rule.refuseSeveral ? 'refuses two concrete alternatives' : 'passes two alternatives (not measured refused)', () => {
      const both = { ...fill(rule.arms[0]!), ...fill(rule.arms[1]!) };
      const violations = check(resourceType, rule, both, arrays);
      expect(violations.map((v) => v.kind)).toEqual(rule.refuseSeveral ? ['several'] : []);
    });

    it('passes two alternatives when one of them is only an intrinsic or null', () => {
      const second = rule.arms[1]!;
      for (const value of [REF, IF_NO_VALUE, null]) {
        const both = {
          ...fill(rule.arms[0]!),
          ...fill(second),
          [second.find((member) => !rule.arms[0]!.includes(member))!]: value,
        };
        expect(check(resourceType, rule, both, arrays), JSON.stringify(value)).toEqual([]);
      }
    });
  }
});

describe('the #7942 templates', () => {
  const ASG = 'AWS::AutoScaling::AutoScalingGroup';

  it('refuses ASG LaunchTemplate with only Version', () => {
    const violations = findRequiredAlternativesViolations(ASG, {
      MinSize: '0',
      MaxSize: '1',
      LaunchTemplate: { Version: '1' },
    });
    expect(violations).toHaveLength(1);
    expect(buildRequiredAlternativesMessage('A', violations[0]!)).toBe(
      '  - A (AWS::AutoScaling::AutoScalingGroup): LaunchTemplate declares none of the ' +
        'alternatives; declare one of: LaunchTemplateId / LaunchTemplateName'
    );
  });

  it('refuses each Overrides element and the MixedInstancesPolicy spec with only Version, by index', () => {
    const violations = findRequiredAlternativesViolations(ASG, {
      MixedInstancesPolicy: {
        LaunchTemplate: {
          LaunchTemplateSpecification: { Version: '1' },
          Overrides: [
            { InstanceType: 't3.micro', LaunchTemplateSpecification: { LaunchTemplateId: 'lt-1', Version: '1' } },
            { InstanceType: 't3.small' },
            { InstanceType: 't3.large', LaunchTemplateSpecification: { Version: '1' } },
          ],
        },
      },
    });
    expect(violations.map((v) => v.path)).toEqual([
      'MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification',
      'MixedInstancesPolicy.LaunchTemplate.Overrides[2].LaunchTemplateSpecification',
    ]);
  });

  it('names the matched alternatives for a several-violation', () => {
    const [violation] = findRequiredAlternativesViolations('AWS::EC2::Instance', {
      LaunchTemplate: { LaunchTemplateId: 'lt-1', LaunchTemplateName: 'n', Version: '1' },
    });
    expect(buildRequiredAlternativesMessage('I', violation!)).toBe(
      '  - I (AWS::EC2::Instance): LaunchTemplate declares LaunchTemplateId + Version and ' +
        'LaunchTemplateName + Version; declare exactly one of: LaunchTemplateId + Version / ' +
        'LaunchTemplateName + Version'
    );
  });

  it('refuses a Route53 GeoProximityLocation with no or two alternatives (measured, #7953)', () => {
    const kinds = (geo: Record<string, unknown>) =>
      findRequiredAlternativesViolations('AWS::Route53::RecordSet', {
        HostedZoneName: 'example.com.',
        GeoProximityLocation: geo,
      }).map((v) => [v.path, v.kind]);
    expect(kinds({ Bias: 10 })).toEqual([['GeoProximityLocation', 'none']]);
    expect(kinds({ AWSRegion: 'us-east-1', LocalZoneGroup: 'z' })).toEqual([
      ['GeoProximityLocation', 'several'],
    ]);
    expect(kinds({ AWSRegion: 'us-east-1' })).toEqual([]);
    expect(kinds({ LocalZoneGroup: 'z', Bias: 1 })).toEqual([]);
  });

  it('names its properties for a top-level rule', () => {
    const [violation] = findRequiredAlternativesViolations('AWS::Route53::RecordSet', {
      Name: 'a.example.com.',
      Type: 'A',
    });
    expect(buildRequiredAlternativesMessage('R', violation!)).toContain(
      'R (AWS::Route53::RecordSet): the resource declares none'
    );
  });

  it('refuses through the registry pre-flight, aggregated into one error', () => {
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: unknown }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    const bad = (logicalId: string) => ({
      logicalId,
      resourceType: ASG,
      properties: { MinSize: '0', MaxSize: '1', LaunchTemplate: { Version: '1' } },
    });
    expect(() => registry.validateResourceProperties([bad('GroupA'), bad('GroupB')])).toThrow(
      /GroupA.*LaunchTemplate declares none.*GroupB.*LaunchTemplate declares none/s
    );
  });
});
