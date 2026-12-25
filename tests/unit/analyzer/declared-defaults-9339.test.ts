import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
    },
  }),
}));

import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import {
  DECLARED_DEFAULTS,
  namesSameCreateTimeValue,
} from '../../../src/analyzer/replacement-rules/declared-defaults.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import { REFUSED_IN_PLACE_UPDATES } from '../../../src/deployment/refused-in-place-update-rows.js';
import { unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { EventBridgeRuleProvider } from '../../../src/provisioning/providers/eventbridge-rule-provider.js';
import { scheduleGroupNameOf } from '../../../src/provisioning/providers/scheduler-schedule/group-name.js';
import type { ResourceState } from '../../../src/types/state.js';

const RULE = 'AWS::Events::Rule';
const ruleOn = (account: string, bus = '') =>
  `arn:aws:events:us-east-1:${account}:rule/${bus}my-rule`;
const busArn = (account: string, bus: string) =>
  `arn:aws:events:us-east-1:${account}:event-bus/${bus}`;
const A = '111111111111';
const B = '222222222222';

async function verdict(
  type: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  resource: { physicalId?: string; observedProperties?: Record<string, unknown> } = {}
) {
  const changes = await new DiffCalculator().compareProperties(
    type,
    before,
    after,
    undefined,
    resource
  );
  return changes.map((c) => c.requiresReplacement);
}

const CASES = [...DECLARED_DEFAULTS].map(([key, row]) => {
  const [type, property] = key.split('#') as [string, string];
  const other = typeof row.value === 'boolean' ? !row.value : `${row.value}-other`;
  return { key, type, property, value: row.value, other };
});

describe('declaring an AWS default (#9339)', () => {
  it.each(CASES)('$key: naming or dropping the default stays in place', async (c) => {
    expect(await verdict(c.type, {}, { [c.property]: c.value })).toEqual([false]);
    expect(await verdict(c.type, { [c.property]: c.value }, {})).toEqual([false]);
  });

  it.each(CASES)('$key: any other value still replaces', async (c) => {
    expect(await verdict(c.type, {}, { [c.property]: c.other })).toEqual([true]);
    expect(await verdict(c.type, { [c.property]: c.value }, { [c.property]: c.other })).toEqual([
      true,
    ]);
    expect(await verdict(c.type, { [c.property]: c.other }, { [c.property]: c.value })).toEqual([
      true,
    ]);
  });

  it.each(CASES)('$key: a record AWS contradicts is not the default', async (c) => {
    const observed = { observedProperties: { [c.property]: c.other } };
    expect(await verdict(c.type, {}, { [c.property]: c.value }, observed)).toEqual([true]);
    const agreeing = { observedProperties: { [c.property]: c.value } };
    expect(await verdict(c.type, {}, { [c.property]: c.value }, agreeing)).toEqual([false]);
  });

  it.each(CASES)('$key: an unresolved value is not taken for the default', async (c) => {
    expect(await verdict(c.type, {}, { [c.property]: { Ref: 'X' } })).toEqual([true]);
  });

  it('keeps the probe of a moved reference a replacement', () => {
    const rules = new ReplacementRulesRegistry();
    expect(rules.requiresReplacement(RULE, 'EventBusName', undefined, undefined)).toBe(true);
    expect(namesSameCreateTimeValue(RULE, 'EventBusName', undefined, undefined)).toBe(false);
  });

  it('reads a bus ARN of the rule account and region as the bus name', async () => {
    const onDefault = { physicalId: ruleOn(A) };
    const onBus = { physicalId: ruleOn(A, 'bus/') };
    const to = (EventBusName: string) => ({ EventBusName });
    expect(await verdict(RULE, {}, to(busArn(A, 'default')), onDefault)).toEqual([false]);
    expect(await verdict(RULE, to('bus'), to(busArn(A, 'bus')), onBus)).toEqual([false]);
    expect(await verdict(RULE, to('bus'), to(busArn(A, 'other')), onBus)).toEqual([true]);
    expect(await verdict(RULE, to('bus'), to(busArn(B, 'bus')), onBus)).toEqual([true]);
    expect(await verdict(RULE, to('bus'), to(busArn(A, 'bus')))).toEqual([true]);
  });

  it('accepts the string spelling of a boolean', async () => {
    expect(await verdict('AWS::EC2::NetworkAclEntry', {}, { Egress: 'false' })).toEqual([false]);
  });
});

describe('refusals of the same change (#9339)', () => {
  const judge = async (
    type: string,
    property: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>
  ) => {
    const row = REFUSED_IN_PLACE_UPDATES.get(type)?.find((r) => r.property === property);
    if (row === undefined) throw new Error(`no row for ${type}#${property}`);
    return row.judge(after, before, 'id');
  };

  it.each([
    ['AWS::Scheduler::Schedule', 'GroupName', 'default'],
    ['AWS::RDS::DBProxyEndpoint', 'TargetRole', 'READ_WRITE'],
  ])('%s#%s: the default is no change, another value is', async (type, property, value) => {
    expect(await judge(type, property, {}, { [property]: value })).toBeUndefined();
    expect(await judge(type, property, { [property]: value }, {})).toBeUndefined();
    expect(await judge(type, property, {}, { [property]: 'x' })).toBeDefined();
  });

  it('reads the default schedule group as undeclared', () => {
    expect(scheduleGroupNameOf({ GroupName: 'default' })).toBeUndefined();
    expect(scheduleGroupNameOf({ GroupName: 'g' })).toBe('g');
  });
});

describe('the bus spelling AWS answers (#9339)', () => {
  const drift = (sent: string, read: string, own: string) =>
    calculateResourceDrift(
      { EventBusName: sent },
      { EventBusName: read },
      { resourceType: RULE, ownArns: [own] }
    ).length;

  it('is no drift for the same bus, and is for another one', () => {
    expect(drift(busArn(A, 'bus'), 'bus', ruleOn(A, 'bus/'))).toBe(0);
    expect(drift('bus', 'bus', ruleOn(A, 'bus/'))).toBe(0);
    expect(drift(busArn(A, 'other'), 'bus', ruleOn(A, 'bus/'))).toBe(1);
    expect(drift(busArn(B, 'bus'), 'bus', ruleOn(A, 'bus/'))).toBe(1);
  });

  it('settles an update from the bus name to its ARN', async () => {
    const physicalId = ruleOn(A, 'bus/');
    const record = (EventBusName: string) =>
      ({
        physicalId,
        resourceType: RULE,
        properties: { EventBusName, State: 'DISABLED' },
        observedProperties: { EventBusName: 'bus', State: 'DISABLED' },
        attributes: {},
        dependencies: [],
      }) as unknown as ResourceState;
    const unapplied = (to: string) =>
      unappliedSentKeys({
        provider: new EventBridgeRuleProvider(),
        prior: record('bus'),
        record: record(to),
        readback: { EventBusName: 'bus', State: 'DISABLED' },
      });
    expect(await unapplied(busArn(A, 'bus'))).toEqual([]);
    expect(await unapplied(busArn(A, 'other'))).toEqual(['EventBusName']);
  });
});

/**
 * Replacing properties the registry schema leaves mutable, whose default declaration therefore may
 * be in place in CloudFormation. A new `replace` row states its default or why it has none.
 */
const NO_DEFAULT: Readonly<Record<string, string>> = {
  'AWS::DynamoDB::Table#KeySchema': 'required',
  'AWS::WAFv2::RuleGroup#Capacity': 'required',
  'AWS::EC2::Volume#AvailabilityZone': 'no default',
  'AWS::EC2::Volume#AvailabilityZoneId': 'no default',
  'AWS::EC2::Volume#Encrypted':
    'an undeclared volume follows the account setting; CloudFormation failed the update that added false',
  'AWS::EC2::Volume#KmsKeyId': 'the default key is an account setting',
  'AWS::EC2::Volume#OutpostArn': 'no default',
  'AWS::EC2::Volume#SnapshotId': 'no default',
  'AWS::Route53Resolver::ResolverRule#DomainName': 'no default',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration': 'no default',
  'AWS::ElastiCache::ReplicationGroup#NumNodeGroups':
    'CloudFormation replaced the group when 1 was added',
  'AWS::Elasticsearch::Domain#ElasticsearchVersion': 'the default is a retired version',
  'AWS::Elasticsearch::Domain#EncryptionAtRestOptions.KmsKeyId': 'the default key is AWS-chosen',
  'AWS::SageMaker::Domain#VpcId': 'no default',
  'AWS::Batch::ComputeEnvironment#EksConfiguration': 'no default',
  'AWS::DataZone::Project#ProjectProfileId': 'no default',
  'AWS::CloudFront::KeyValueStore#ImportSource': 'no default',
};

/** CloudFormation replaced an OpenZFS file system when members were declared with their defaults. */
const REPLACED_FOR_A_DEFAULT_TOO = 'AWS::FSx::FileSystem#';

describe('population (#9339)', () => {
  it('every hand-listed replacement states its default', () => {
    const rows = [...REPLACEMENT_EVIDENCE]
      .filter(([, row]) => row.verdict === 'replace')
      .map(([key]) => key);
    expect(rows.length).toBeGreaterThan(30);
    const unstated = rows.filter(
      (k) =>
        !DECLARED_DEFAULTS.has(k) &&
        !(k in NO_DEFAULT) &&
        !k.startsWith(REPLACED_FOR_A_DEFAULT_TOO)
    );
    expect(unstated).toEqual([]);
    expect(Object.keys(NO_DEFAULT).filter((k) => !rows.includes(k))).toEqual([]);
    expect(Object.keys(NO_DEFAULT).filter((k) => DECLARED_DEFAULTS.has(k))).toEqual([]);
  });
});
