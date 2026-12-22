import { describe, expect, it } from 'vite-plus/test';
import { ChangeAllowance, formatAllowedChanges } from '../../../src/analyzer/allow-change.js';
import { findDestructiveChanges } from '../../../src/analyzer/destructive-changes.js';
import type { ResourceChange, ResourceState, PropertyChange } from '../../../src/types/state.js';

const type = 'AWS::Lambda::Function';
const records = {
  F: { resourceType: type, constructPath: '/Stack/Fn/Resource', properties: {} } as ResourceState,
};
const pc = (
  path: string,
  oldValue: unknown,
  newValue: unknown,
  requiresReplacement = false
): PropertyChange => ({ path, oldValue, newValue, requiresReplacement });
const key = pc(
  'Code',
  { S3Key: 'private-before', S3Bucket: 'bucket' },
  { S3Key: 'private-after', S3Bucket: 'bucket' }
);
const update: ResourceChange = {
  logicalId: 'F',
  resourceType: type,
  changeType: 'UPDATE',
  propertyChanges: [key],
};
function apply(
  values: string[],
  change: ResourceChange = update,
  check: 'any-change' | 'destructive' | 'broadening' = 'any-change'
) {
  return new ChangeAllowance(values).filter({ check, records, changes: [change] });
}

describe('allow-change', () => {
  it.each([
    '',
    ' a',
    'a ',
    '#Code',
    '///',
    'any-change=',
    '!Stack/**',
    'Stack/F#!Prop',
    'Stack/F#',
    'Stack/F#.a',
    'Stack/F#a.',
    'destrucitve=Stack/**',
    'destructive =Stack/**',
    'destructive= Stack/**',
    'destructive, broadening=Stack/**',
  ])('rejects invalid selector %j', (text) => {
    expect(() => new ChangeAllowance([text])).toThrow(/allow-change/);
  });
  it.each([
    'Stack/Fn',
    '/Stack/Fn/Resource/',
    'Stack/F?',
    'St*/**',
    '**#[CT]ode',
    'AWS::*::Function#Code.S3Key',
    'Stack/Fn#{Code,Handler}',
    '**#**.S3Key',
  ])('allows %s and reports no values', (text) => {
    const { changes, allowed } = apply([text]);
    expect(changes).toEqual([]);
    expect(allowed).toHaveLength(1);
    const report = formatAllowedChanges(allowed, '--fail-on=any-change');
    expect(report).toContain('Stack/Fn');
    expect(report).toContain(text);
    expect(report).not.toContain('private');
  });
  it('preserves literal equals signs in construct paths and scopes rules to checks', () => {
    const allowance = new ChangeAllowance(['destructive,broadening=Stack/a=b#Code']);
    expect(allowance.appliesTo('any-change')).toBe(false);
    expect(allowance.appliesTo('destructive')).toBe(true);
    expect(allowance.appliesTo('broadening')).toBe(true);
    const template = { Resources: { F: { Type: type, Metadata: { 'aws:cdk:path': 'Stack/a=b/Default' } } } };
    const plan = { check: 'any-change' as const, records, template, changes: [update] };
    expect(new ChangeAllowance(['Stack/a=b']).filter(plan).changes).toEqual([]);
    expect(new ChangeAllowance([]).filter(plan)).toEqual({ changes: [update], allowed: [] });
  });

  it('matches unchanged and deleted resources for warnings and uses the current path first', () => {
    const allowance = new ChangeAllowance(['Stack/Fn#Unused', 'Stack/New', type, 'Other', 'F']);
    const template = {
      Resources: { F: { Type: type, Metadata: { 'aws:cdk:path': 'Stack/New/Default' } } },
    };
    allowance.recordResources(records, template);
    expect(allowance.unmatchedRules).toEqual(['Other', 'F']);
    const rules = new ChangeAllowance(['Stack/Fn', 'Stack/New']);
    expect(
      rules.filter({ check: 'any-change', records, changes: [update], template }).allowed[0]?.rule
    ).toBe('Stack/New');
    expect(apply(['F']).changes).toEqual([update]);
    expect(apply(['Stack/Fn'], { ...update, changeType: 'DELETE' }).changes).toEqual([]);
  });
  it('identifies a resource without construct metadata by stack, type and logical ID', () => {
    const { allowed } = new ChangeAllowance([type]).filter({
      stackName: 'Stack', check: 'any-change', records: {}, changes: [update],
    });
    expect(formatAllowedChanges(allowed, '--fail-on=any-change')).toContain('Stack: AWS::Lambda::Function F');
  });
  it('keeps checks independent, even with repeated check names', () => {
    const values = ['destructive,broadening,destructive=Stack/Fn'];
    expect(apply(values).changes).toEqual([update]);
    expect(apply(values, update, 'destructive').changes).toEqual([]);
    expect(apply(values, update, 'broadening').changes).toEqual([]);
    expect(new ChangeAllowance(values).appliesTo('never')).toBe(false);
  });
  it.each(['CREATE', 'DELETE'] as const)('a property rule cannot authorize %s', (changeType) => {
    expect(apply(['**#*'], { ...update, changeType }).changes).toHaveLength(1);
  });
  it('allows all resource changes of the selected type and keeps unrelated resources', () => {
    const other = { ...update, logicalId: 'Other', resourceType: 'AWS::SQS::Queue' };
    const changes = [
      { ...update, logicalId: 'New', changeType: 'CREATE' as const },
      { ...update, changeType: 'DELETE' as const },
      other,
    ];
    const result = new ChangeAllowance([type]).filter({ check: 'any-change', records, changes });
    expect(result.changes).toEqual([other]);
    expect(result.allowed.map((entry) => entry.logicalId)).toEqual(['New', 'F']);
  });
  it('allows a nested image update by its containing property but keeps unrelated changes', () => {
    const resourceType = 'AWS::ECS::TaskDefinition';
    const image = pc('ContainerDefinitions', [{ Image: 'repo:v1' }], [{ Image: 'repo:v2' }]);
    const cpu = pc('Cpu', '256', '512');
    const plan = {
      check: 'any-change' as const,
      records: {},
      changes: [{ ...update, resourceType, propertyChanges: [image, cpu] }],
    };
    for (const property of ['ContainerDefinitions', 'ContainerDefinitions.*.Image']) {
      const result = new ChangeAllowance([resourceType + '#' + property]).filter(plan);
      expect(result.changes[0]?.propertyChanges).toEqual([cpu]);
      expect(result.allowed[0]?.property).toBe('ContainerDefinitions');
    }
  });
  it('keeps all differences of a partially covered property and leaves the plan untouched', () => {
    const change = {
      ...update,
      propertyChanges: [{ ...key, newValue: { S3Key: 'k', S3Bucket: 'new' } }],
    };
    const before = structuredClone(change);
    expect(apply(['**#Code.S3Key'], change)).toEqual({ changes: [change], allowed: [] });
    expect(apply(['**#Code.S3Key', '**#Code.S3Bucket'], change).changes).toEqual([]);
    expect(change).toEqual(before);
  });
  it('checks every changed array element and treats a resized list as a whole', () => {
    const change = (rows: unknown[]) => ({
      ...update,
      propertyChanges: [pc('Tags', [{ Value: 'a' }], rows)],
    });
    expect(apply(['**#Tags.*.Value'], change([{ Value: 'b' }])).changes).toEqual([]);
    expect(apply(['**#Tags.*.Value'], change([])).changes).toHaveLength(1);
    expect(apply(['**#Tags.*.Value'], change([{ Value: 'b', Key: 'other' }])).changes).toHaveLength(
      1
    );
  });
  it('keeps attribute changes, masked changes and unresolved siblings', () => {
    const attributeChanges = [
      { attribute: 'DeletionPolicy' as const, oldValue: 'Delete', newValue: 'Retain' },
    ];
    expect(
      apply(['**#Code'], { ...update, attributeChanges }).changes[0]?.attributeChanges
    ).toEqual(attributeChanges);
    for (const flags of [
      { newValueKnownAfterDeploy: true },
      { provisionalReplacement: true as const },
      { maskedExpressionChanged: true as const },
      { replacementPropagated: true },
    ]) {
      expect(
        apply(['**#Code.S3Key'], { ...update, propertyChanges: [{ ...key, ...flags }] }).changes
      ).toHaveLength(1);
    }
  });
  it.each(['***', 'prefix-***', ['***'], { hidden: '***' }].map(token => ({ token })))(
    'does not infer that an indistinguishable sibling stayed unchanged (%j)',
    ({ token }) => {
      const env = (mode: string) => ({ Variables: { MODE: mode, TOKEN: token } });
      const change = { ...update, propertyChanges: [pc('Environment', env('old'), env('new'))] };
      expect(apply(['**#Environment.Variables.MODE'], change).changes).toEqual([change]);
      expect(apply(['**#Environment.Variables.MODE', '**#Environment.Variables.TOKEN'], change).changes).toEqual([]);
      expect(apply(['**#Environment'], change).changes).toEqual([]);
    }
  );
  it('does not mistake a key containing a separator for a nested path', () => {
    const change = { ...update, propertyChanges: [pc('Data', { 'A/B': 1 }, { 'A/B': 2 })] };
    expect(apply(['**#Data.A.B'], change).changes).toHaveLength(1);
  });
  it('checks old and new types together and refuses property rules across a type change', () => {
    const change = { ...update, resourceType: 'AWS::S3::Bucket' };
    for (const rule of [type, change.resourceType, '**#*'])
      expect(apply([rule], change).changes).toHaveLength(1);
    expect(apply(['AWS::*'], change).changes).toEqual([]);
  });
  it.each(['AWS::CloudFormation::Stack', 'AWS::Serverless::Application'])(
    'keeps a nested %s in any-change and destructive checks',
    (resourceType) => {
      const nested = { ...update, resourceType };
      expect(apply(['**'], nested).changes).toEqual([nested]);
      expect(apply(['**'], nested, 'destructive').changes).toEqual([nested]);
    }
  );
  it('recomputes replacement impact but preserves explicit recreation and prefix renames', () => {
    const change = { ...update, propertyChanges: [pc('FunctionName', 'a', 'b', true), key] };
    const rules = new ChangeAllowance(['**#FunctionName']);
    const plan = { check: 'destructive' as const, records, changes: [change] };
    const result = rules.filter(plan);
    expect(result.allowed).toHaveLength(1);
    expect(findDestructiveChanges('Stack', result.changes, records)).toEqual([]);
    expect(rules.filter({ ...plan, recreateTargets: new Set(['F']) }).changes).toEqual([change]);
    expect(
      apply(['**#*'], { ...change, prefixRename: 'adds-prefix' }, 'destructive').changes
    ).toHaveLength(1);
    expect(apply(['**#Code'], change, 'destructive').allowed).toEqual([]);
  });
  it('does not report a role description as an allowed permission change', () => {
    const resourceType = 'AWS::IAM::Role';
    const result = new ChangeAllowance([resourceType]).filter({
      check: 'broadening',
      records: {},
      changes: [{ ...update, resourceType, propertyChanges: [pc('Description', 'old', 'new')] }],
    });
    expect(result.allowed).toEqual([]);
  });
});
