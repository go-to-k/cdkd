/**
 * go-to-k/cdkd#9643: a deploy flag that names one resource is judged over the
 * whole run, before any stack changes, and never refused because ANOTHER stack
 * of the run does not declare the id.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { createDeployCommand } from '../../../src/cli/commands/deploy.js';
import { checkPinCcApiOptions } from '../../../src/cli/commands/deploy/pin-cc-api-checks.js';
import { checkReplaceResourceOptions } from '../../../src/cli/commands/deploy/replace-resource-checks.js';
import {
  checkRecreateTargetOptions,
  recreateTargetsForStack,
} from '../../../src/cli/commands/deploy/recreate-target-checks.js';
import type { DeployCommandOptions } from '../../../src/cli/commands/deploy/types.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import { consumersLeftBehind } from '../../../src/cli/commands/recreate-downstream-consumers.js';
import { inRunStackKey } from '../../../src/deployment/export-change-guard.js';
import { inRunConsumersOf } from '../../../src/deployment/in-run-consumers.js';
import { validateRecreateTargets } from '../../../src/deployment/recreate-targets.js';
import { readDeployModule } from './_deploy-source.js';

const stack = (stackName: string, ids: readonly string[], nested: readonly string[] = []) =>
  ({
    stackName,
    template: {
      Resources: Object.fromEntries([
        ...ids.map((id) => [id, { Type: 'AWS::ApiGatewayV2::Api', Properties: {} }]),
        ...nested.map((id) => [id, { Type: 'AWS::CloudFormation::Stack', Properties: {} }]),
      ]),
    },
  }) as unknown as StackInfo;

const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as never;
const options = (bag: Partial<DeployCommandOptions>) => bag as DeployCommandOptions;

const runChecks = (bag: Partial<DeployCommandOptions>, stacks: StackInfo[]): void => {
  checkPinCcApiOptions(options(bag), stacks, logger);
  checkReplaceResourceOptions(options(bag), stacks);
  checkRecreateTargetOptions(options(bag), stacks, () => true);
};

const LOGICAL_ID_FLAGS: Record<string, keyof DeployCommandOptions> = {
  '--pin-cc-api': 'pinCcApi',
  '--replace-resource': 'replaceResource',
  '--recreate-via-cc-api': 'recreateViaCcApi',
  '--recreate-via-sdk-provider': 'recreateViaSdkProvider',
};

describe('deploy flags naming a logical id, over a run of several stacks', () => {
  it('covers every deploy flag that takes a logical id', () => {
    const flags = createDeployCommand()
      .options.filter((o) => /<logicalId>/i.test(o.flags))
      .map((o) => o.long);
    expect(flags.sort()).toEqual(Object.keys(LOGICAL_ID_FLAGS).sort());
  });

  // Every way one id can be declared over runs of one to three stacks.
  const layouts = [1, 2, 3].flatMap((n) =>
    Array.from({ length: 2 ** n }, (_, bits) =>
      Array.from({ length: n }, (_, i) => (bits & (1 << i)) !== 0)
    )
  );

  for (const [flag, key] of Object.entries(LOGICAL_ID_FLAGS)) {
    it.each(layouts.map((l) => [l.map((d) => (d ? 'declares' : '-')).join(' '), l] as const))(
      `${flag}: %s`,
      (_, layout) => {
        const stacks = layout.map((declares, i) =>
          stack(`Stack${i}`, ['Other', ...(declares ? ['Target'] : [])])
        );
        const declaring = layout.filter(Boolean).length;
        const refuses = declaring === 0 || (key === 'replaceResource' && declaring > 1);
        const run = () => runChecks({ [key]: ['Target'] }, stacks);
        if (refuses) expect(run).toThrow(/Target/);
        else expect(run).not.toThrow();
      }
    );
  }

  it('runs every check before an asset or a stack changes', () => {
    const source = readDeployModule('command.ts');
    const graph = source.indexOf('await addStacksToWorkGraph(');
    expect(source.indexOf('await planRecreateTargets({')).toBeGreaterThan(-1);
    expect(source.indexOf('await planRecreateTargets({')).toBeLessThan(graph);
    // A declined recreate must not reach the graph.
    const declined = source.indexOf('if (recreateTargets === undefined) {');
    expect(declined).toBeGreaterThan(-1);
    expect(source.slice(declined, graph)).toMatch(/\{\}, \{ deployFailed: false \}\);\s*\}\s*return;/);
    expect(graph).toBeGreaterThan(-1);
    for (const call of [
      'checkPinCcApiOptions(options, targetStacks, logger);',
      'checkReplaceResourceOptions(options, targetStacks);',
      'checkRecreateTargetOptions(options, targetStacks, (stack) => requestedStacks.has(stack));',
    ]) {
      const check = source.indexOf(call);
      expect(check, call).toBeGreaterThan(-1);
      expect(check, call).toBeLessThan(graph);
    }
    const requested = source.indexOf('const requestedStacks = new Set(targetStacks);');
    expect(requested).toBeGreaterThan(-1);
    expect(requested).toBeLessThan(source.indexOf('targetStacks.splice('));
  });
});

describe('the recreate check of a run', () => {
  it('names the unknown ids only, the stacks of the run and their nested stacks', () => {
    const run = () =>
      runChecks({ recreateViaCcApi: ['Api', 'Typo'] }, [
        stack('Producer', ['Api']),
        stack('Consumer', [], ['Child']),
      ]);
    expect(run).toThrow(/named 1 logical id\(s\) not present in the synth template:\n {2}- Typo\n/);
    expect(run).toThrow(/nested stack\(s\) \(Child\)/);
    expect(run).toThrow(/Stacks in this run: Producer, Consumer/);
  });

  it('refuses one id asked to go both ways, whichever stack declares it', () => {
    expect(() =>
      runChecks({ recreateViaCcApi: ['Api'], recreateViaSdkProvider: ['Api'] }, [
        stack('Producer', []),
        stack('Consumer', ['Api']),
      ])
    ).toThrow(/Conflicting recreate direction/);
  });

  // Which stacks declare the id x which of those the user named.
  it.each([
    { declares: ['Web'], requested: ['Web'], refused: false },
    { declares: ['Api'], requested: ['Web'], refused: false },
    { declares: ['Api', 'Web'], requested: ['Web'], refused: true },
    { declares: ['Api', 'Web'], requested: ['Api', 'Web'], refused: false },
    { declares: ['Base', 'Api'], requested: ['Web'], refused: true },
    { declares: ['Base', 'Api', 'Web'], requested: ['Api', 'Web'], refused: true },
  ])('declared by $declares, named $requested: refused $refused', (row) => {
    const stacks = ['Base', 'Api', 'Web'].map((name) =>
      stack(name, row.declares.includes(name) ? ['Handler'] : ['Other'])
    );
    for (const key of ['recreateViaCcApi', 'recreateViaSdkProvider'] as const) {
      const run = () =>
        checkRecreateTargetOptions(options({ [key]: ['Handler'] }), stacks, (s) =>
          row.requested.includes(s.stackName)
        );
      if (row.refused) expect(run).toThrow(/Handler: declared by .*\(added as a dependency\)/);
      else expect(run).not.toThrow();
    }
  });

  it('does not take an inherited member for a declared resource', () => {
    expect(() => runChecks({ recreateViaCcApi: ['toString'] }, [stack('S', ['Api'])])).toThrow(
      /toString/
    );
    expect(
      recreateTargetsForStack({ recreateViaCcApi: ['toString'] }, stack('S', ['Api']).template)
    ).toEqual({ viaCcApi: [], viaSdkProvider: [] });
  });
});

describe('the recreate targets of one stack', () => {
  const flags = { recreateViaCcApi: ['A', 'B'], recreateViaSdkProvider: ['C'] };

  it('are the ids its own template declares, per direction', () => {
    expect(recreateTargetsForStack(flags, stack('S1', ['A']).template)).toEqual({
      viaCcApi: ['A'],
      viaSdkProvider: [],
    });
    expect(recreateTargetsForStack(flags, stack('S2', ['B', 'C']).template)).toEqual({
      viaCcApi: ['B'],
      viaSdkProvider: ['C'],
    });
  });

  it('never validate as unknown', () => {
    const { template } = stack('S2', ['B', 'C']);
    const own = recreateTargetsForStack(flags, template);
    const verdict = validateRecreateTargets({
      template,
      state: { version: 1, stackName: 'S2', resources: {}, outputs: {}, lastModified: 0 },
      recreateViaCcApi: own.viaCcApi,
      recreateViaSdkProvider: own.viaSdkProvider,
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(verdict.unknownLogicalIds).toEqual([]);
    expect(verdict.missingFromState).toEqual(['B', 'C']);
  });
});

describe('InRunConsumers.runsAfter', () => {
  const deps: Record<string, string[]> = { Producer: [], Mid: ['Producer'], Leaf: ['Mid'], Free: [] };
  const inRun = inRunConsumersOf(Object.keys(deps), {
    keyOf: (s) => s,
    dependenciesOf: (s) => deps[s]!,
    importsOf: () => ({ names: new Set<string>(), unresolved: false }),
  })('Producer');

  it('holds for a direct and a transitive dependent only', () => {
    expect(['Producer', 'Mid', 'Leaf', 'Free', 'Elsewhere'].filter((s) => inRun.runsAfter(s))).toEqual(
      ['Mid', 'Leaf']
    );
  });

  it('leaves only the consumers the run does not deploy after the producer', () => {
    const consumer = (consumerStack: string, consumerRegion = 'us-east-1') => ({
      consumerStack,
      consumerRegion,
      exportName: 'E',
      intrinsic: 'ImportValue' as const,
    });
    const keyed = inRunConsumersOf(Object.keys(deps), {
      keyOf: (s) => inRunStackKey(s, 'us-east-1'),
      dependenciesOf: (s) => deps[s]!,
      importsOf: () => undefined,
    })('Producer');
    const left = consumersLeftBehind(
      [
        consumer('Mid'),
        consumer('Leaf'),
        consumer('Leaf~Child'),
        consumer('Free'),
        consumer('Elsewhere'),
        consumer('Mid', 'eu-west-1'),
        consumer('Producer~Child'),
      ],
      'Producer',
      keyed
    );
    expect(left.map((c) => `${c.consumerStack}@${c.consumerRegion}`)).toEqual([
      'Leaf~Child@us-east-1',
      'Free@us-east-1',
      'Elsewhere@us-east-1',
      'Mid@eu-west-1',
      'Producer~Child@us-east-1',
    ]);
  });
});
