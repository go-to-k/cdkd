/** Which properties below a nested stack `--prefer-sdk-route` may have left unsent, and which rows run. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { mayBeUnsentProperty } from '../../../src/deployment/nested-unsent-properties.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import { hasNoCloudControlHandlers } from '../../../src/provisioning/unsupported-types.js';
import { aws, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

beforeEach(resetDoubles);

const ZONE = 'AWS::Route53::HostedZone';
const FEATURES = `${ZONE}:HostedZoneFeatures`;
const GUARDRAILS = [{ Name: 'NS_OCCLUSION_CHECK', Status: 'ENABLED' }];

const WHOLE = [...PROPERTY_COVERAGE_BY_TYPE].flatMap(([type, coverage]) =>
  [...coverage.sdkUnwired.keys()].map((name) => ({ type, name, coverage }))
);

describe('mayBeUnsentProperty', () => {
  it('takes a whole property exactly where Cloud Control can send it in place', () => {
    const taken = WHOLE.filter(({ type, name }) => mayBeUnsentProperty(type, name, 'x', undefined));
    expect(taken.length).toBeGreaterThan(20);
    for (const { type, name, coverage } of taken) {
      expect(coverage.createOnlyDrops?.has(name) ?? false, `${type} ${name}`).toBe(false);
      expect(coverage.ccRouteUnavailable ?? false, type).toBeFalsy();
      expect(hasNoCloudControlHandlers(type), type).toBe(false);
      expect(mayBeUnsentProperty(type, name, 'x', new Set([`${type}:${name}`]))).toBe(false);
    }
    const createOnly = WHOLE.filter(({ name, coverage }) => coverage.createOnlyDrops?.has(name));
    expect(createOnly.length).toBeGreaterThan(0);
    for (const { type, name } of createOnly) {
      expect(mayBeUnsentProperty(type, name, 'x', undefined), `${type} ${name}`).toBe(false);
    }
  });

  it.each<[string, string, unknown, boolean]>([
    ['a nested member', 'HostedZoneFeatures', { ChangeGuardrails: GUARDRAILS }, true],
    ['an empty list', 'HostedZoneFeatures', { ChangeGuardrails: [] }, false],
    ['a value not resolved yet', 'HostedZoneFeatures', { 'Fn::Select': [0, []] }, true],
    ['a member the SDK provider sends', 'HostedZoneConfig', { Comment: 'c' }, false],
    ['a property missing from the schema snapshot', 'NoSuchProperty', 'x', false],
  ])('judges %s', (_label, key, value, expected) => {
    expect(mayBeUnsentProperty(ZONE, key, value, undefined)).toBe(expected);
  });
});

/** Deploys a nested zone under the flag, then without it, and says what each later deploy ran. */
async function afterTheFlag(features: unknown, more: Bag = {}, passed: Bag = {}) {
  const w = new World();
  const child = {
    ...more,
    Resources: { T: { Type: ZONE, Properties: { Name: 'e.com.', HostedZoneFeatures: features } } },
  };
  const template = { Resources: { C: w.nested(child, passed) } };
  const spy = vi.spyOn(DeployEngine.prototype, 'deploy');
  const ran = async (): Promise<string[]> => {
    spy.mockClear();
    expect(await w.deploy(template)).toBeUndefined();
    return spy.mock.calls.map(([name]) => name).filter((name) => name !== 'R');
  };
  try {
    w.preferSdkRoute = { types: [ZONE], keys: new Set([FEATURES]) };
    await ran();
    const kept = await ran();
    w.preferSdkRoute = { types: [ZONE], keys: new Set() };
    const shown = (await w.diff(template)).changed;
    const dropped = await ran();
    const said = logged.all.map(String).join('\n');
    return { kept, shown, dropped, again: await ran(), said, w };
  } finally {
    spy.mockRestore();
  }
}

const INDEX = { Parameters: { I: { Type: 'String' } } };
const RUNS = { kept: [], shown: ['R/C', 'R~C/T'], dropped: ['R~C'], again: [] };
const NEVER = { kept: [], shown: [], dropped: [], again: [] };

describe('a nested stack after --prefer-sdk-route is dropped', () => {
  it.each<[string, unknown, string, object]>([
    ['a list a parameter selects', { ChangeGuardrails: { 'Fn::Select': [{ Ref: 'I' }, [[], GUARDRAILS]] } }, '1', RUNS],
    ['an empty list a parameter selects', { ChangeGuardrails: { 'Fn::Select': [{ Ref: 'I' }, [[], GUARDRAILS]] } }, '0', NEVER],
    ['an object a parameter selects', { 'Fn::Select': [{ Ref: 'I' }, [{}, { ChangeGuardrails: GUARDRAILS }]] }, '1', RUNS],
  ])('settles %s', async (_label, features, I, expected) => {
    expect(await afterTheFlag(features, INDEX, { I })).toMatchObject(expected);
  });

  it.each([
    ['takes', 'yes', RUNS],
    ['skips', 'no', NEVER],
  ] as const)('settles a value whose condition %s it', async (_label, I, expected) => {
    const features = { 'Fn::If': ['On', { ChangeGuardrails: GUARDRAILS }, { Ref: 'AWS::NoValue' }] };
    const more = { ...INDEX, Conditions: { On: { 'Fn::Equals': [{ Ref: 'I' }, 'yes'] } } };
    expect(await afterTheFlag(features, more, { I })).toMatchObject(expected);
  });

  it('names a row it cannot force, over a stored mask nothing explains, and leaves it', async () => {
    const w = new World();
    const zone = { Name: 'e.com.', HostedZoneFeatures: { ChangeGuardrails: GUARDRAILS } };
    const child = {
      Parameters: { S: { Type: 'String', Default: 's' } },
      Resources: { T: { Type: ZONE, Properties: zone } },
    };
    const over = (S: unknown): Bag => ({
      Resources: {
        C: w.nested(child, { S }),
        A: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: 'a' } },
      },
    });
    w.preferSdkRoute = { types: [ZONE], keys: new Set([FEATURES]) };
    expect(await w.deploy(over('x'))).toBeUndefined();
    const { C, A } = w.states.get('R')!.resources;
    (C!.properties['Parameters'] as Bag)['S'] = '***';
    A!.attributes = { Secret: '***' };
    w.preferSdkRoute = { types: [ZONE], keys: new Set() };
    const template = over({ 'Fn::GetAtt': ['A', 'Secret'] });
    const told = 'does not run it to send the property';
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(logged.all.join('\n')).toContain(told);
    const { changed, text } = await w.diff(template);
    expect(changed).not.toContain('R/C');
    expect(text).toContain(told);
  });

  const DROPPED = { types: [ZONE], keys: new Set<string>() };
  const FLAGGED = { types: [ZONE], keys: new Set([FEATURES]) };
  const CONDITIONAL = { 'Fn::If': ['On', { ChangeGuardrails: GUARDRAILS }, { Ref: 'AWS::NoValue' }] };
  const RUN = 'declares a property cdkd has not sent yet, so this deploy updates';
  const NOTE = 'may declare a property cdkd has not sent yet';
  const zoneOver = (Properties: Bag): Bag => ({
    Parameters: { S: { Type: 'String', Default: 's' } },
    Conditions: { On: { 'Fn::Equals': [{ Ref: 'S' }, 'yes'] } },
    Resources: { T: { Type: ZONE, Properties: { Name: 'e.com.', ...Properties } } },
  });
  /** Deploys under the flag, then makes `row` of `stack` hold a mask nothing explains. */
  async function masked(w: World, stack: string, row: string, first: Bag): Promise<void> {
    w.preferSdkRoute = FLAGGED;
    expect(await w.deploy(first)).toBeUndefined();
    const { resources } = w.states.get(stack)!;
    (resources[row]!.properties['Parameters'] as Bag)['S'] = '***';
    resources['A']!.attributes = { Secret: '***' };
    w.preferSdkRoute = DROPPED;
  }
  const A = { Type: 'AWS::SNS::Topic', Properties: { DisplayName: 'a' } };
  const SECRET = { 'Fn::GetAtt': ['A', 'Secret'] };

  it('is not deferred over an intrinsic that cannot supply such a property', async () => {
    const w = new World();
    const child = zoneOver({ HostedZoneConfig: { Comment: { 'Fn::If': ['On', 'a', 'b'] } } });
    const over = (S: unknown): Bag => ({ Resources: { C: w.nested(child, { S }), A } });
    await masked(w, 'R', 'C', over('x'));
    expect(await w.deploy(over(SECRET))).toBeUndefined();
    expect(logged.all.join('\n')).not.toContain(NOTE);
    expect((await w.diff(over(SECRET))).text).not.toContain(NOTE);
  });

  it('names a deferred row whose policy alone changes', async () => {
    const w = new World();
    const child = zoneOver({ HostedZoneFeatures: { ChangeGuardrails: GUARDRAILS } });
    const over = (S: unknown, more: Bag = {}): Bag => ({
      Resources: { C: { ...w.nested(child, { S }), ...more }, A },
    });
    await masked(w, 'R', 'C', over('x'));
    const retained = over(SECRET, { DeletionPolicy: 'Retain' });
    expect((await w.diff(retained)).text).toContain(NOTE);
    expect(await w.deploy(retained)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(logged.all.join('\n')).toContain(NOTE);
  });

  it('does not run a child whose own nested row cannot be forced', async () => {
    const w = new World();
    const grandchild = zoneOver({ HostedZoneFeatures: { ChangeGuardrails: GUARDRAILS } });
    const over = (S: unknown): Bag => ({
      Resources: { C: w.nested({ Resources: { G: w.nested(grandchild, { S }), A } }) },
    });
    await masked(w, 'R~C', 'G', over('x'));
    // As if it had always been deployed from this template: its own row is unchanged.
    const { TemplateURL } = (over(SECRET) as { Resources: { C: { Properties: Bag } } }).Resources.C
      .Properties;
    w.states.get('R')!.resources['C']!.properties['TemplateURL'] = TemplateURL;
    const spy = vi.spyOn(DeployEngine.prototype, 'deploy');
    try {
      expect(await w.deploy(over(SECRET))).toBeUndefined();
      expect(spy.mock.calls.map(([name]) => name)).toEqual(['R']);
    } finally {
      spy.mockRestore();
    }
    expect(logged.all.join('\n')).toContain(NOTE);
  });

  it('claims nothing in a diff about a value that hangs on a NoEcho parameter', async () => {
    const w = new World();
    const template = {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: 'yes' } },
      Resources: { C: w.nested(zoneOver({ HostedZoneFeatures: CONDITIONAL }), { S: { Ref: 'P' } }) },
    };
    w.preferSdkRoute = FLAGGED;
    expect(await w.deploy(template)).toBeUndefined();
    w.preferSdkRoute = DROPPED;
    const { text } = await w.diff(template);
    expect(text).toContain('the deploy sends the property if it runs the nested stack');
    expect(text).not.toContain('does not run it to send the property');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toHaveLength(1);
    expect((await w.diff(template)).text).not.toContain(NOTE);
  });

  it('names a row whose record it cannot read', async () => {
    const w = new World();
    const template = {
      Resources: { C: w.nested(zoneOver({ HostedZoneFeatures: { ChangeGuardrails: GUARDRAILS } })) },
    };
    w.preferSdkRoute = FLAGGED;
    expect(await w.deploy(template)).toBeUndefined();
    w.preferSdkRoute = DROPPED;
    const { getState } = w.backend;
    vi.spyOn(w.backend, 'getState').mockImplementation(async (name: string) => {
      if (name === 'R~C') throw new Error('AccessDenied');
      return getState(name);
    });
    await w.deploy(template);
    expect(w.sent).toEqual([]);
    expect(logged.all.join('\n')).toContain(NOTE);
  });

  it('says nothing over a settled child whose NoEcho list it cannot take apart', async () => {
    const w = new World();
    const zone = zoneOver({ HostedZoneFeatures: CONDITIONAL });
    const child = {
      ...zone,
      Parameters: { L: { Type: 'CommaDelimitedList', NoEcho: true } },
      Conditions: { On: { 'Fn::Equals': [{ 'Fn::Select': [1, { Ref: 'L' }] }, 'yes'] } },
    };
    const template = {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: 'a,yes' } },
      Resources: { C: w.nested(child, { L: { Ref: 'P' } }) },
    };
    w.preferSdkRoute = DROPPED;
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.resources['T']!.provisionedBy).toBe('cc-api');
    expect((await w.diff(template)).text).not.toContain(NOTE);
  });

  it('reads a parameter of the child from Parameter Store once for both row checks', async () => {
    const w = new World();
    const zone = zoneOver({ HostedZoneFeatures: { ChangeGuardrails: GUARDRAILS } });
    const child = {
      ...zone,
      Parameters: {
        S: { Type: 'String', Default: 's' },
        F: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/feed' },
      },
      Outputs: { F: { Value: { Ref: 'F' } } },
    };
    const template = { Resources: { C: w.nested(child) } };
    const { ssm } = aws;
    let count = 0;
    aws.ssm = async () => {
      count++;
      return { Parameter: { Value: 'one', Type: 'String', Version: 1 } };
    };
    const reads = async (): Promise<number> => {
      count = 0;
      await w.diff(template);
      return count;
    };
    w.preferSdkRoute = FLAGGED;
    expect(await w.deploy(template)).toBeUndefined();
    const { T } = w.states.get('R~C')!.resources;
    const both = await reads();
    // With the zone on Cloud Control, only the check for outside reads resolves the parameter.
    T!.provisionedBy = 'cc-api';
    T!.properties['HostedZoneFeatures'] = { ChangeGuardrails: GUARDRAILS };
    expect(both).toBeGreaterThan(0);
    expect(both).toBe(await reads());
  });

  it('says nothing over a value it cannot compare while the flag still names the property', async () => {
    const w = new World();
    const child = zoneOver({ HostedZoneFeatures: CONDITIONAL });
    const over = (S: unknown): Bag => ({ Resources: { C: w.nested(child, { S }), A } });
    await masked(w, 'R', 'C', over('yes'));
    w.preferSdkRoute = FLAGGED;
    expect(await w.deploy(over(SECRET))).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(logged.all.join('\n')).not.toContain(NOTE);
  });

  it('names why it runs a row that did not change', async () => {
    const w = new World();
    const template = {
      Resources: { C: w.nested(zoneOver({ HostedZoneFeatures: { ChangeGuardrails: GUARDRAILS } })) },
    };
    w.preferSdkRoute = FLAGGED;
    expect(await w.deploy(template)).toBeUndefined();
    w.preferSdkRoute = DROPPED;
    expect((await w.diff(template)).text).toContain(RUN);
    logged.all.length = 0;
    expect(await w.deploy(template)).toBeUndefined();
    expect(logged.all.join('\n')).toContain(RUN);
  });

  it('names no deferred row that new stack tags run or that is deleted', async () => {
    const w = new World();
    const child = zoneOver({ HostedZoneFeatures: { ChangeGuardrails: GUARDRAILS } });
    // Takes no tags, so new stack tags reach only the nested stack.
    const Untagged = { Type: 'AWS::Logs::MetricFilter', Properties: { FilterPattern: 'a' } };
    const over = (S: unknown, more: Bag = {}): Bag => ({
      Conditions: { Off: { 'Fn::Equals': ['a', 'b'] } },
      Resources: { C: { ...w.nested(child, { S }), ...more }, A: Untagged },
    });
    await masked(w, 'R', 'C', over('x'));
    const planned = async (template: Bag, stackTags?: Record<string, string>) => {
      const { json, text } = await w.diff(template, { ...(stackTags && { stackTags }) });
      const { changes } = JSON.parse(json) as { changes: Bag[] };
      return { row: changes.find((c) => c['logicalId'] === 'C'), named: text.includes(NOTE) };
    };
    expect(await planned(over(SECRET))).toMatchObject({ named: true });
    const tagged = await planned(over(SECRET), { k: 'v' });
    expect(tagged).toMatchObject({ row: { nestedStackTagsChanged: true }, named: false });
    expect(tagged.row).not.toHaveProperty('propertyChanges');
    const gone = await planned(over(SECRET, { Condition: 'Off' }));
    expect(gone).toMatchObject({ row: { changeType: 'DELETE' }, named: false });
  });
});
