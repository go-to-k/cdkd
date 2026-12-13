import { describe, expect, it, vi } from 'vite-plus/test';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import {
  buildStackState,
  dropExcludedDependencies,
  rebuiltLogicalIdsFrom,
} from '../../../src/cli/commands/import/stack-state.js';
import {
  extractAllDependencies,
  withTemplateDependencies,
} from '../../../src/deployment/deploy-engine/record-shape.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const parser = new TemplateParser();
const queue = { Type: 'AWS::SQS::Queue', Properties: {} };
const row = (logicalId: string) => ({
  logicalId,
  resourceType: queue.Type,
  physicalId: logicalId,
  outcome: 'imported' as const,
});

describe('record only resource targets in the effective template (#8226)', () => {
  for (const target of ['Optional', 'constructor']) {
    for (const reference of [
      { Ref: target },
      { 'Fn::GetAtt': [target, 'Arn'] },
      { 'Fn::GetAtt': target + '.Arn' },
      { 'Fn::Sub': '${' + target + '.Arn}' },
    ]) {
      const source: CloudFormationTemplate = {
        Conditions: { Enabled: { 'Fn::Equals': ['dev', 'prod'] } },
        Parameters: { Stage: { Type: 'String' } },
        Resources: {
          [target]: { ...queue, Condition: 'Enabled' },
          Always: queue,
          Reader: {
            ...queue,
            DependsOn: 'Always',
            Properties: { Value: { 'Fn::If': ['Enabled', reference, { Ref: 'Stage' }] } },
          },
        },
      };
      it('filters ' + JSON.stringify(reference) + ' on deploy, refresh and import', () => {
        const active = parser.filterResourcesByCondition(source, { Enabled: true });
        const inactive = parser.filterResourcesByCondition(source, { Enabled: false });
        const before = ['Always', target];
        expect(extractAllDependencies(active, 'Reader')).toEqual(before);
        expect(extractAllDependencies(inactive, 'Reader')).toEqual(['Always']);
        const old = {
          Reader: {
            resourceType: queue.Type,
            physicalId: 'reader',
            properties: {},
            dependencies: before,
          },
        };
        for (const removalsOnly of [true, false]) {
          expect(
            withTemplateDependencies(old, inactive, { removalsOnly })?.Reader?.dependencies
          ).toEqual(['Always']);
        }
        for (const template of [active, inactive]) {
          const rows = Object.keys(template.Resources).map(row);
          const saved = buildStackState('S', 'us-east-1', rows, parser, source, null, false);
          dropExcludedDependencies(saved, source, rebuiltLogicalIdsFrom(rows, source), {
            Enabled: template === active,
          });
          expect(saved.resources.Reader?.dependencies).toEqual(
            template === active ? before : ['Always']
          );
        }
      });
    }
  }
  it('distinguishes excluded resources from typos when building the deploy graph', () => {
    const builder = new DagBuilder();
    const warn = vi.spyOn(builder['logger'], 'warn');
    const declared = {
      Guard: { ...queue, Condition: 'Enabled' },
      Reader: {
        ...queue,
        Properties: { Value: { 'Fn::If': ['Enabled', { Ref: 'Guard' }, { Ref: 'Typo' }] } },
      },
    };
    const effective = parser.filterResourcesByCondition(
      { Resources: declared },
      { Enabled: false }
    );
    const graph = builder.buildGraph(effective, { declaredResources: declared, conditions: { Enabled: false } });
    expect(graph.hasNode('Guard')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Typo not found'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Guard not found'));
  });

  it.each([
    { DependsOn: 'Guard' },
    { Properties: { Value: { Ref: 'Guard' } } },
    { Properties: { Value: { 'Fn::If': ['Enabled', 'x', { 'Fn::Sub': '${Guard.Arn}' }] } } },
  ])('still diagnoses an active reference to an absent target %j', (reader) => {
    const builder = new DagBuilder();
    const warn = vi.spyOn(builder['logger'], 'warn');
    const declaredResources = {
      Guard: { ...queue, Condition: 'Enabled' },
      Reader: { ...queue, ...reader },
    };
    const conditions = { Enabled: false };
    const effective = parser.filterResourcesByCondition({ Resources: declaredResources }, conditions);
    builder.buildGraph(effective, { declaredResources, conditions });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Guard not found'));
  });
});
