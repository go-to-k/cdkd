/**
 * go-to-k/cdkd#6088: a producer deploy that changes or removes an export a
 * consumer outside the run still imports is refused before any resource
 * change, as CloudFormation refuses it.
 *
 * Two halves: `findAffectedExports` (no I/O) decides which exports the plan
 * touches, and `refuseUnsafePlan` scans consumers only when it found one, so
 * the everyday deploy never lists the state bucket.
 */

import { NO_HELD_NOECHO } from '../../../src/deployment/held-noecho-references.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import { exportNamesChanged, findAffectedExports, inRunStackKey, outputsDependOnPendingChanges } from '../../../src/deployment/export-change-guard.js';
import {
  deferralIsReversible,
  refuseDeferredExportChanges,
  refuseInUseExports,
  refuseUnsafePlan,
} from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import { ExportInUseError } from '../../../src/utils/error-handler.js';
import { inRunConsumersOf } from '../../../src/deployment/in-run-consumers.js';
import { NO_NUMBER_SPELLINGS } from '../../../src/deployment/number-spelling-refusal.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-resolver/context.js';

const EXPORT = 'Producer:ExportsOutputFnGetAttQArn';
const OLD_ARN = 'arn:aws:sqs:us-east-1:111122223333:q1';

function template(outputs: CloudFormationTemplate['Outputs']): CloudFormationTemplate {
  return {
    Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q2' } } },
    Outputs: outputs,
  };
}

const exportingQueueArn = template({
  ExportsOutputFnGetAttQArn: {
    Value: { 'Fn::GetAtt': ['Q', 'Arn'] },
    Export: { Name: EXPORT },
  },
});

function state(extra: Partial<StackState> = {}): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'Producer',
    region: 'us-east-1',
    resources: {
      Q: {
        physicalId: 'https://sqs.us-east-1.amazonaws.com/111122223333/q1',
        resourceType: 'AWS::SQS::Queue',
        properties: { QueueName: 'q1' },
        attributes: { Arn: OLD_ARN },
        dependencies: [],
      },
    },
    outputs: { ExportsOutputFnGetAttQArn: OLD_ARN, [EXPORT]: OLD_ARN },
    exportNames: [EXPORT],
    lastModified: 0,
    ...extra,
  } as StackState;
}

function change(over: Partial<ResourceChange> & Pick<ResourceChange, 'changeType'>): ResourceChange {
  return { logicalId: 'Q', resourceType: 'AWS::SQS::Queue', ...over };
}

const replacingChange = change({
  changeType: 'UPDATE',
  propertyChanges: [{ path: 'QueueName', oldValue: 'q1', newValue: 'q2', requiresReplacement: true }],
});

const noReplace = (): boolean => false;

describe('findAffectedExports', () => {
  it('returns nothing, resolving nothing, for a stack that publishes no export', async () => {
    const resolve = vi.fn();
    const affected = await findAffectedExports({
      template: exportingQueueArn,
      conditions: {},
      changes: new Map([['Q', replacingChange]]),
      currentState: state({ outputs: {}, exportNames: [] }),
      resolve,
      replaces: () => true,
    });
    expect(affected).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('counts an export whose output reads a replaced resource as changed', async () => {
    const affected = await findAffectedExports({
      template: exportingQueueArn,
      conditions: {},
      changes: new Map([['Q', replacingChange]]),
      currentState: state(),
      // The diff context still answers with the OLD attribute.
      resolve: () => Promise.resolve(OLD_ARN),
      replaces: (id) => id === 'Q',
    });
    expect(affected).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
  });

  it('counts an export no template output declares any more, or only under a false condition, as removed', async () => {
    const variants: Array<CloudFormationTemplate['Outputs']> = [
      {},
      {
        ExportsOutputFnGetAttQArn: {
          Value: { 'Fn::GetAtt': ['Q', 'Arn'] },
          Export: { Name: EXPORT },
          Condition: 'Off',
        },
      },
    ];
    for (const outputs of variants) {
      const affected = await findAffectedExports({
        template: template(outputs),
        conditions: { Off: false },
        changes: new Map(),
        currentState: state(),
        resolve: () => Promise.resolve(OLD_ARN),
        replaces: noReplace,
      });
      expect(affected).toEqual([{ exportName: EXPORT, reason: 'removed' }]);
    }
  });

  it('compares a resolvable value with the published one', async () => {
    const run = (resolved: unknown) =>
      findAffectedExports({
        template: exportingQueueArn,
        conditions: {},
        changes: new Map([['Q', change({ changeType: 'UPDATE' })]]),
        currentState: state(),
        resolve: () => Promise.resolve(resolved),
        replaces: noReplace,
      });
    expect(await run(OLD_ARN)).toEqual([]);
    expect(await run('arn:aws:sqs:us-east-1:111122223333:other')).toEqual([
      { exportName: EXPORT, reason: 'changed' },
    ]);
  });

  it('counts a value that cannot be resolved as changed only when it reads a resource the plan touches', async () => {
    const run = (changes: Map<string, ResourceChange>) =>
      findAffectedExports({
        template: exportingQueueArn,
        conditions: {},
        changes,
        currentState: state(),
        resolve: () => Promise.reject(new Error('unresolvable')),
        replaces: noReplace,
      });
    expect(await run(new Map([['Q', change({ changeType: 'NO_CHANGE' })]]))).toEqual([]);
    expect(await run(new Map([['Q', change({ changeType: 'UPDATE' })]]))).toEqual([
      { exportName: EXPORT, reason: 'changed' },
    ]);
  });

  it('keeps a pre-v9 record\'s plain output key published while the template still declares that output', async () => {
    const legacy = state({ exportNames: undefined, outputs: { Plain: 'v', Gone: 'w' } });
    const affected = await findAffectedExports({
      template: template({ Plain: { Value: 'v' } }),
      conditions: {},
      changes: new Map(),
      currentState: legacy,
      resolve: (value) => Promise.resolve(value),
      replaces: noReplace,
    });
    expect(affected).toEqual([{ exportName: 'Gone', reason: 'removed' }]);
  });

  it('resolves nothing that holds a dynamic reference', async () => {
    const resolve = vi.fn().mockResolvedValue('anything');
    const affected = await findAffectedExports({
      template: template({
        ByName: {
          Value: 'public',
          Export: { Name: { 'Fn::Sub': 'x-{{resolve:secretsmanager:s}}' } as never },
        },
        ExportsOutputFnGetAttQArn: {
          Value: { 'Fn::Sub': '${Q.Arn}-{{resolve:ssm:p}}' },
          Export: { Name: EXPORT },
        },
      }),
      conditions: {},
      changes: new Map([['Q', change({ changeType: 'NO_CHANGE' })]]),
      currentState: state(),
      resolve,
      replaces: noReplace,
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(affected).toEqual([]);
  });

  it('leaves a published NoEcho mask uncompared', async () => {
    const affected = await findAffectedExports({
      template: exportingQueueArn,
      conditions: {},
      changes: new Map(),
      currentState: state({ outputs: { ExportsOutputFnGetAttQArn: '***', [EXPORT]: '***' } }),
      resolve: () => Promise.resolve('plaintext'),
      replaces: noReplace,
    });
    expect(affected).toEqual([]);
  });
});

describe('refuseUnsafePlan refuses an in-use export change (go-to-k/cdkd#6088)', () => {
  function engineDouble(opts: {
    consumers: Array<{
      name: string;
      imports: string[];
      unreadable?: boolean;
      templateImports?: string[];
      computedImport?: boolean;
    }>;
    inRun?: string[];
    unordered?: string[];
    inRunRegion?: string;
    options?: Record<string, unknown>;
  }) {
    const listStacks = vi.fn().mockResolvedValue(
      [{ stackName: 'Producer', region: 'us-east-1' }].concat(
        opts.consumers.map((c) => ({ stackName: c.name, region: 'us-east-1' }))
      )
    );
    const getState = vi.fn().mockImplementation((name: string) => {
      const consumer = opts.consumers.find((c) => c.name === name);
      if (!consumer) return Promise.resolve(null);
      if (consumer.unreadable) return Promise.reject(new Error('AccessDenied'));
      return Promise.resolve({
        state: {
          imports: consumer.imports.map((exportName) => ({
            sourceStack: 'Producer',
            sourceRegion: 'us-east-1',
            exportName,
          })),
        },
      });
    });
    const engine = {
      options: {
        ...opts.options,
        ...(opts.inRun && {
          inRunConsumers: inRunConsumersOf(opts.inRun, {
            keyOf: (n) => inRunStackKey(n, opts.inRunRegion ?? 'us-east-1'),
            dependenciesOf: (n) => (n === 'Producer' || opts.unordered?.includes(n) ? [] : ['Producer']),
            importsOf: (n) => {
              const c = opts.consumers.find((consumer) => consumer.name === n);
              return { names: new Set(c?.templateImports ?? c?.imports ?? []), unresolved: c?.computedImport === true };
            },
          })('Producer'),
        }),
      },
      resolver: { resolve: vi.fn().mockResolvedValue(OLD_ARN) },
      stateBackend: { listStacks, getState },
      lockManager: { listRetiringExports: vi.fn(async () => undefined) },
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), warn: vi.fn() },
      noEchoRun: { heldReferences: NO_HELD_NOECHO },
      replacementRun: { numberSpellings: NO_NUMBER_SPELLINGS },
    } as unknown as DeployEngine;
    return { engine, listStacks };
  }

  const plan = (
    changes: Map<string, ResourceChange>,
    effectiveTemplate: CloudFormationTemplate = exportingQueueArn
  ) => ({
    stackName: 'Producer',
    currentState: state(),
    effectiveTemplate,
    parameterValues: {},
    conditions: {},
    changes,
    diffResolverContext: {} as ResolverContext,
  });

  it('refuses, exit 1, naming the consumer outside the run', async () => {
    const { engine } = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    const error = await refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]]))).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ExportInUseError);
    // Exit 1 like every refused deploy: deploy's exit 2 means "deployed, and a
    // re-run usually clears it", which never holds here.
    expect((error as { exitCode?: number }).exitCode).toBeUndefined();
    expect((error as ExportInUseError).changes).toEqual([
      { consumerStack: 'Consumer', consumerRegion: 'us-east-1', exportName: EXPORT, reason: 'changed' },
    ]);
    expect((error as Error).message).toContain('which this deploy would change');
  });

  it('lets a consumer deployed in the same run, after the producer, through', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT] }],
      inRun: ['Producer', 'Consumer'],
    });
    await expect(
      refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]])))
    ).resolves.toMatchObject({ deferredExports: [] });
  });

  it('refuses a consumer in the run that nothing orders after the producer, naming why (#9250)', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT] }],
      inRun: ['Producer', 'Consumer'],
      unordered: ['Consumer'],
    });
    const error = await refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]]))).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ExportInUseError);
    expect((error as ExportInUseError).changes).toEqual([
      {
        consumerStack: 'Consumer',
        consumerRegion: 'us-east-1',
        exportName: EXPORT,
        reason: 'changed',
        unordered: true,
      },
    ]);
    expect((error as Error).message).toContain(
      'which this deploy would change (it deploys in this run, but nothing orders it after this stack)'
    );
    expect((error as Error).message).toContain(
      '(addDependency) unless this stack already depends on it'
    );
  });

  it('refuses an unordered consumer in the run whose import name is computed (#9250)', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT], templateImports: [], computedImport: true }],
      inRun: ['Producer', 'Consumer'],
      unordered: ['Consumer'],
    });
    await expect(
      refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]])))
    ).rejects.toBeInstanceOf(ExportInUseError);
  });

  it('lets an unordered consumer in the run through when its template no longer imports the export', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT], templateImports: ['Other:Export'] }],
      inRun: ['Producer', 'Consumer'],
      unordered: ['Consumer'],
    });
    await expect(
      refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]])))
    ).resolves.toMatchObject({ deferredExports: [] });
  });

  it('refuses over an unreadable record of an unordered stack in the run, and not an ordered one', async () => {
    const unordered = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT], unreadable: true }],
      inRun: ['Producer', 'Consumer'],
      unordered: ['Consumer'],
    });
    await expect(
      refuseUnsafePlan(unordered.engine, plan(new Map([['Q', replacingChange]])))
    ).rejects.toBeInstanceOf(ExportInUseError);
    const ordered = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT], unreadable: true }],
      inRun: ['Producer', 'Consumer'],
    });
    await expect(
      refuseUnsafePlan(ordered.engine, plan(new Map([['Q', replacingChange]])))
    ).resolves.toMatchObject({ deferredExports: [] });
  });

  it('refuses an unordered consumer whose template imports one of two changed exports', async () => {
    const both = [
      { exportName: EXPORT, reason: 'changed' as const },
      { exportName: 'Other:Export', reason: 'changed' as const },
    ];
    for (const unreadable of [false, true]) {
      const { engine } = engineDouble({
        consumers: [{ name: 'Consumer', imports: [EXPORT], templateImports: ['Other:Export'], unreadable }],
        inRun: ['Producer', 'Consumer'],
        unordered: ['Consumer'],
      });
      const error = await refuseInUseExports(engine, 'Producer', both, {}).catch((e: unknown) => e);
      expect(error, `unreadable: ${unreadable}`).toBeInstanceOf(ExportInUseError);
    }
  });

  it('lets a nested stack of a consumer the run deploys after the producer through (#9496)', async () => {
    for (const unreadable of [false, true]) {
      const { engine } = engineDouble({
        consumers: [{ name: 'Consumer~Kid~Deep', imports: [EXPORT], unreadable }],
        inRun: ['Producer', 'Consumer'],
      });
      await expect(
        refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]])))
      ).resolves.toMatchObject({ deferredExports: [] });
    }
  });

  it.each([
    ['nothing orders after the producer', ['Producer', 'Consumer'], ['Consumer'], 'Consumer~Kid', true],
    ['is outside the run', ['Producer'], [], 'Consumer~Kid', undefined],
    ['is the producer itself', ['Producer', 'Consumer'], [], 'Producer~Kid', undefined],
  ])('refuses a nested stack whose root %s (#9496)', async (_l, inRun, unordered, name, flagged) => {
    const { engine } = engineDouble({
      // The run cannot read a nested template's import names.
      consumers: [
        { name, imports: [EXPORT] },
        { name: 'Consumer', imports: [], computedImport: true },
      ],
      inRun,
      unordered,
    });
    const error = await refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]]))).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ExportInUseError);
    expect((error as ExportInUseError).changes).toMatchObject([{ consumerStack: name }]);
    expect((error as ExportInUseError).changes[0]!.unordered).toBe(flagged);
  });

  it('ignores a consumer importing an export the plan leaves alone', async () => {
    const { engine } = engineDouble({ consumers: [{ name: 'Consumer', imports: ['Other:Export'] }] });
    await expect(
      refuseUnsafePlan(engine, plan(new Map([['Q', replacingChange]])))
    ).resolves.toMatchObject({ deferredExports: [] });
  });

  it('never lists the state bucket when no export is touched', async () => {
    const { engine, listStacks } = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    await refuseUnsafePlan(engine, plan(new Map([['Q', change({ changeType: 'NO_CHANGE' })]])));
    expect(listStacks).not.toHaveBeenCalled();
  });

  const refusal = async (
    engine: DeployEngine,
    changes: Map<string, ResourceChange>,
    template?: CloudFormationTemplate
  ): Promise<ExportInUseError | undefined> => {
    try {
      await refuseUnsafePlan(engine, plan(changes, template));
      return undefined;
    } catch (e) {
      expect(e).toBeInstanceOf(ExportInUseError);
      return e as ExportInUseError;
    }
  };

  it('counts a Type change of the referenced resource as a replacement', async () => {
    const { engine } = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    const typeChange = change({ changeType: 'UPDATE', resourceType: 'AWS::SNS::Topic' });
    expect(await refusal(engine, new Map([['Q', typeChange]]))).toBeDefined();
  });

  it.each([
    ['will', true],
    ['may', false],
  ] as const)('refuses up front an update AWS cannot make, when it %s replace: %s', async (updateUnsupported, refused) => {
    const { engine } = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    const unsupported = change({
      changeType: 'UPDATE',
      propertyChanges: [{ path: 'DelaySeconds', oldValue: 1, newValue: 2, requiresReplacement: false }],
      providerReplacement: 'AWS cannot update this resource type in place',
      updateUnsupported,
    });
    expect((await refusal(engine, new Map([['Q', unsupported]]))) !== undefined).toBe(refused);
  });

  it('counts a --recreate-via-* target as a replacement, even with no template change', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT] }],
      options: {
        recreateTargets: { stackName: 'Producer', viaCcApi: ['Q'], viaSdkProvider: [] },
      },
    });
    expect(await refusal(engine, new Map([['Q', change({ changeType: 'NO_CHANGE' })]]))).toBeDefined();
  });

  it('does not count an in-place propagation\'s replacement ceiling', async () => {
    const { engine } = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    const ceiling = change({
      changeType: 'UPDATE',
      propertyChanges: [
        {
          path: 'QueueName',
          oldValue: 'q1',
          newValue: 'q1',
          requiresReplacement: true,
          inPlacePropagated: true,
        },
      ],
    });
    expect(await refusal(engine, new Map([['Q', ceiling]]))).toBeUndefined();
  });

  it('refuses a removed export, worded as a removal', async () => {
    const { engine } = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    const error = await refusal(engine, new Map(), template({}));
    expect(error?.changes).toEqual([
      { consumerStack: 'Consumer', consumerRegion: 'us-east-1', exportName: EXPORT, reason: 'removed' },
    ]);
    expect(error?.message).toContain('which this deploy would remove');
  });

  it('refuses when a record that may hold an importer cannot be read', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Unreadable', imports: [], unreadable: true }],
    });
    const error = await refusal(engine, new Map([['Q', replacingChange]]));
    expect(error?.changes).toEqual([]);
    expect(error?.unreadable).toEqual([{ stackName: 'Unreadable', region: 'us-east-1' }]);
    expect(error?.message).toContain('could not be read');
  });

  it('does not refuse over an unreadable record of a stack in the same run', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Unreadable', imports: [], unreadable: true }],
      inRun: ['Producer', 'Unreadable'],
    });
    expect(await refusal(engine, new Map([['Q', replacingChange]]))).toBeUndefined();
  });

  it('says nothing was changed only outside a nested child', async () => {
    const top = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    expect((await refusal(top.engine, new Map([['Q', replacingChange]])))?.message).toContain(
      'Nothing was changed.'
    );
    const nested = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT] }],
      options: { parentStackInfo: { stackName: 'Parent', logicalId: 'Child' } },
    });
    expect(
      (await refusal(nested.engine, new Map([['Q', replacingChange]])))?.message
    ).not.toContain('Nothing was changed.');
  });

  it('names an SSM parameter the deploy re-spells as the cause (go-to-k/cdkd#6274)', async () => {
    const { engine } = engineDouble({ consumers: [{ name: 'Consumer', imports: [EXPORT] }] });
    // The export reads `Q`'s Ref, the record this deploy re-spelled.
    const exportingRef = template({
      ExportsOutputRefQ: { Value: { Ref: 'Q' }, Export: { Name: EXPORT } },
    });
    const healOf = (logicalId: string) => [{ logicalId, from: `/S-${logicalId}`, to: `S-${logicalId}` }];
    const healed = await refuseUnsafePlan(engine, {
      ...plan(new Map([['Q', replacingChange]]), exportingRef),
      ssmNameHeals: healOf('Q'),
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(healed?.message).toContain('re-spells the recorded name of SSM parameter Q');
    expect(healed?.message).toContain('deploy them\ntogether with this stack');
    const plain = await refusal(engine, new Map([['Q', replacingChange]]));
    expect(plain?.message).not.toContain('re-spells');
    // A re-spelling no export reads is not the cause.
    const unrelated = await refuseUnsafePlan(engine, {
      ...plan(new Map([['Q', replacingChange]]), exportingRef),
      ssmNameHeals: healOf('Other'),
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(unrelated?.message).not.toContain('re-spells');
    // Nor beside an unreadable record alone, where no consumer was refused.
    const unreadableOnly = engineDouble({
      consumers: [{ name: 'Unreadable', imports: [], unreadable: true }],
    });
    const unread = await refuseUnsafePlan(unreadableOnly.engine, {
      ...plan(new Map([['Q', replacingChange]]), exportingRef),
      ssmNameHeals: healOf('Q'),
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(unread?.message).toContain('could not be read');
    expect(unread?.message).not.toContain('re-spells');
    // Nor when the export reads only the Arn, which the re-spelling keeps.
    const arnOnly = await refuseUnsafePlan(engine, {
      ...plan(new Map([['Q', replacingChange]])),
      ssmNameHeals: healOf('Q'),
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(arnOnly).toBeInstanceOf(ExportInUseError);
    expect(arnOnly?.message).not.toContain('re-spells');
  });

  it('matches an in-run consumer whatever the case of its region', async () => {
    const { engine } = engineDouble({
      consumers: [{ name: 'Consumer', imports: [EXPORT] }],
      inRun: ['Producer', 'Consumer'],
      inRunRegion: 'US-EAST-1',
    });
    expect(await refusal(engine, new Map([['Q', replacingChange]]))).toBeUndefined();
  });
});

describe('findAffectedExports: what moves an exported value', () => {
  const run = (
    outputs: CloudFormationTemplate['Outputs'],
    changes: Map<string, ResourceChange>,
    resolve: (value: unknown) => Promise<unknown> = () => Promise.resolve(OLD_ARN)
  ) =>
    findAffectedExports({
      template: template(outputs),
      conditions: {},
      changes,
      currentState: state(),
      resolve,
      replaces: noReplace,
    });
  const exported = (value: unknown) => ({
    ExportsOutputFnGetAttQArn: { Value: value, Export: { Name: EXPORT } },
  });

  it('proves an intrinsic Export.Name by resolving it', async () => {
    const outputs = {
      ExportsOutputFnGetAttQArn: {
        Value: { 'Fn::GetAtt': ['Q', 'Arn'] },
        Export: { Name: { 'Fn::Sub': '${AWS::StackName}:QArn' } as never },
      },
    };
    const resolveName = (value: unknown) =>
      Promise.resolve(typeof value === 'object' && value !== null && 'Fn::Sub' in value ? EXPORT : OLD_ARN);
    expect(await run(outputs, new Map(), resolveName)).toEqual([]);
    expect(
      await run(outputs, new Map(), (value) =>
        typeof value === 'object' && value !== null && 'Fn::Sub' in value
          ? Promise.reject(new Error('unresolvable'))
          : Promise.resolve(OLD_ARN)
      )
    ).toEqual([{ exportName: EXPORT, reason: 'removed' }]);
  });

  it('counts a value now reading a resource this plan creates or deletes, though the diff context still resolves the old value', async () => {
    for (const changeType of ['CREATE', 'DELETE'] as const) {
      const changes = new Map([['Q', change({ changeType })]]);
      expect(await run(exportingQueueArn.Outputs, changes)).toEqual([
        { exportName: EXPORT, reason: 'changed' },
      ]);
    }
  });

  it('counts an in-place update that may move the read attribute, though the old value still resolves', async () => {
    const cases: Array<[unknown, ResourceChange]> = [
      // Arm 1: the attribute names a changed property.
      [
        { 'Fn::GetAtt': ['Q', 'Value'] },
        change({
          changeType: 'UPDATE',
          resourceType: 'AWS::SSM::Parameter',
          propertyChanges: [{ path: 'Value', oldValue: 'a', newValue: 'b', requiresReplacement: false }],
        }),
      ],
      // Arm 2: a derived attribute of the type.
      [
        { 'Fn::GetAtt': ['Q', 'LatestVersionNumber'] },
        change({ changeType: 'UPDATE', resourceType: 'AWS::EC2::LaunchTemplate' }),
      ],
      // Arm 3: a derived attribute family (a nested stack's outputs).
      [
        { 'Fn::GetAtt': ['Q', 'Outputs.Url'] },
        change({ changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack' }),
      ],
    ];
    for (const [value, upstream] of cases) {
      expect(await run(exported(value), new Map([['Q', upstream]]))).toEqual([
        { exportName: EXPORT, reason: 'changed' },
      ]);
    }
  });

  it('leaves an in-place update that cannot move the read attribute (a Lambda Arn on a code edit)', async () => {
    const lambdaEdit = change({
      changeType: 'UPDATE',
      resourceType: 'AWS::Lambda::Function',
      propertyChanges: [{ path: 'Code', oldValue: 'a', newValue: 'b', requiresReplacement: false }],
    });
    expect(await run(exported({ 'Fn::GetAtt': ['Q', 'Arn'] }), new Map([['Q', lambdaEdit]]))).toEqual([]);
  });

  // go-to-k/cdkd#6913: a CDK cross-stack `db.secret` export reads the master
  // secret's ARN, which moves only with ManageMasterUserPassword.
  it.each(['AWS::RDS::DBCluster', 'AWS::RDS::DBInstance'])(
    'counts a %s master secret ARN as changed only when ManageMasterUserPassword changes',
    async (resourceType) => {
      const value = exported({ 'Fn::GetAtt': ['Q', 'MasterUserSecret.SecretArn'] });
      const edit = (path: string) =>
        new Map([
          [
            'Q',
            change({
              changeType: 'UPDATE',
              resourceType,
              propertyChanges: [{ path, oldValue: 1, newValue: 7, requiresReplacement: false }],
            }),
          ],
        ]);
      expect(await run(value, edit('BackupRetentionPeriod'))).toEqual([]);
      expect(await run(value, edit('ManageMasterUserPassword'))).toEqual([
        { exportName: EXPORT, reason: 'changed' },
      ]);
    }
  );

  it('keeps malformed export lists in the approval check and tolerates pre-v9 state', () => {
    const names = new Set(['a', 'b']);
    for (const exportNames of [null, 'ab', ['a', 'a'], ['a', null]]) {
      expect(exportNamesChanged(state({ exportNames: exportNames as never }), names)).toBe(true);
    }
    expect(exportNamesChanged(state({ exportNames: undefined }), names)).toBe(false);
    expect(exportNamesChanged(state({ exportNames: ['b', 'a'] }), names)).toBe(false);
  });

  it('keeps a Ref to a forced recreation in the approval check even with no template change', () => {
    const stack = template(exported({ Ref: 'Q' }));
    const plan = new Map([['Q', change({ logicalId: 'Q', changeType: 'NO_CHANGE' })]]);
    expect(outputsDependOnPendingChanges(stack, plan, state(), {})).toBe(false);
    expect(outputsDependOnPendingChanges(stack, plan, state(), {}, new Set(['Q']))).toBe(true);
  });

  it('checks exported ONTAP intercluster addresses on HA expansion, not maintenance edits', async () => {
    const output = exported({
      'Fn::Join': [',', { 'Fn::GetAtt': ['Q', 'OntapInterclusterIpAddresses'] }],
    });
    const edit = (oldValue: unknown, newValue: unknown) =>
      new Map([
        [
          'Q',
          change({
            changeType: 'UPDATE',
            resourceType: 'AWS::FSx::FileSystem',
            propertyChanges: [
              { path: 'OntapConfiguration', oldValue, newValue, requiresReplacement: false },
            ],
          }),
        ],
      ]);
    const changed = [{ exportName: EXPORT, reason: 'changed' }];
    expect(await run(output, edit({ HAPairs: 1 }, { HAPairs: 2 }))).toEqual(changed);
    expect(await run(output, edit({}, { HAPairs: { Ref: 'Count' } }))).toEqual(changed);
    expect(await run(output, edit({}, { 'Fn::If': ['Scale', {}, {}] }))).toEqual(changed);
    expect(await run(output, edit({}, { HAPairs: 1 }))).toEqual([]);
    expect(await run(output, edit({ HAPairs: 2 }, {}))).toEqual([]);
    const plan = edit({ HAPairs: 1 }, { HAPairs: 1, WeeklyMaintenanceStartTime: '1:01:00' });
    plan.get('Q')!.desiredProperties = {
      OntapConfiguration: { HAPairs: { 'Fn::GetAtt': ['Count', 'Pairs'] } },
    };
    plan.set('Count', change({ logicalId: 'Count', resourceType: 'Custom::Counter', changeType: 'NO_CHANGE' }));
    expect(await run(output, plan)).toEqual([]);
    const prior = state();
    prior.resources.Q!.resourceType = 'AWS::FSx::FileSystem';
    const preview = (scale: boolean, targets?: Set<string>) =>
      outputsDependOnPendingChanges(template(output), plan, prior, { Scale: scale }, targets);
    expect(preview(true)).toBe(false);
    expect(preview(true, new Set(['Count']))).toBe(true);
    plan.get('Q')!.desiredProperties = {
      OntapConfiguration: { HAPairs: { 'Fn::If': ['Scale', { 'Fn::GetAtt': ['Count', 'Pairs'] }, 1] } },
    };
    expect(preview(false, new Set(['Count']))).toBe(false);
    plan.set('Count', change({ logicalId: 'Count', resourceType: 'Custom::Counter', changeType: 'UPDATE' }));
    expect(preview(true)).toBe(true);
    plan.get('Q')!.desiredProperties = {
      OntapConfiguration: { HAPairs: { 'Fn::GetAtt': ['Count', { Ref: 'Attr' }] } },
    };
    expect(preview(true)).toBe(true);
    plan.get('Q')!.desiredProperties = {
      OntapConfiguration: { HAPairs: { 'Fn::GetAtt': ['Count', 'Pairs'] } },
    };
    expect(await run(output, plan)).toEqual(changed);
    plan.get('Q')!.desiredProperties = {
      OntapConfiguration: {
        HAPairs: { 'Fn::GetAtt': ['StableCount', 'Pairs'] },
        WeeklyMaintenanceStartTime: { 'Fn::GetAtt': ['Count', 'Maintenance'] },
      },
    };
    plan.set('StableCount', change({ logicalId: 'StableCount', resourceType: 'Custom::Counter', changeType: 'NO_CHANGE' }));
    expect(await run(output, plan)).toEqual([]);
    plan.get('Q')!.desiredProperties = {
      OntapConfiguration: { HAPairs: { 'Fn::GetAtt': ['Count', 'Value'] } },
    };
    for (const path of ['Description', 'Value']) {
      plan.set('Count', change({
        logicalId: 'Count',
        resourceType: 'AWS::SSM::Parameter',
        changeType: 'UPDATE',
        propertyChanges: [{ path, oldValue: '1', newValue: '2', requiresReplacement: false }],
      }));
      expect(await run(output, plan), path).toEqual(path === 'Value' ? changed : []);
    }
    expect(
      await run(output, edit({ HAPairs: 2 }, { HAPairs: '2', WeeklyMaintenanceStartTime: '1:01:00' }))
    ).toEqual([]);
  });

  // go-to-k/cdkd#6999: a cross-stack `DynamoEventSource` imports the table's
  // stream ARN, which moves only when the stream is turned on or off or its
  // view type changes, not on a ResourcePolicy / Tags edit of the stream.
  it.each(['AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable'])(
    'counts a %s StreamArn as changed only when the stream view type moves',
    async (resourceType) => {
      const value = exported({ 'Fn::GetAtt': ['Q', 'StreamArn'] });
      const edit = (oldValue: unknown, newValue: unknown) =>
        new Map([
          [
            'Q',
            change({
              changeType: 'UPDATE',
              resourceType,
              propertyChanges: [
                { path: 'StreamSpecification', oldValue, newValue, requiresReplacement: false },
              ],
            }),
          ],
        ]);
      const tags = [{ Key: 'k', Value: 'v' }];
      expect(
        await run(
          value,
          edit({ StreamViewType: 'NEW_IMAGE' }, { StreamViewType: 'NEW_IMAGE', Tags: tags })
        )
      ).toEqual([]);
      expect(
        await run(
          value,
          edit({ StreamViewType: 'NEW_IMAGE' }, { StreamViewType: 'NEW_AND_OLD_IMAGES' })
        )
      ).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
      expect(await run(value, edit(undefined, { StreamViewType: 'NEW_IMAGE' }))).toEqual([
        { exportName: EXPORT, reason: 'changed' },
      ]);
    }
  );
});

/**
 * go-to-k/cdkd#6865: an export reading a custom resource the plan updates in
 * place is not refused up front. CloudFormation updates the custom resource and
 * refuses only when the export's value then differs (measured), so the deploy
 * re-checks it after the create / update phase.
 */
describe('findAffectedExports: a custom resource updated in place is deferred (#6865)', () => {
  const crUpdate = (resourceType = 'Custom::Thing') =>
    change({ changeType: 'UPDATE', resourceType });
  const exported = (value: unknown) => ({
    ExportsOutputFnGetAttQArn: { Value: value, Export: { Name: EXPORT } },
  });
  const run = (
    outputs: CloudFormationTemplate['Outputs'],
    changes: Map<string, ResourceChange>,
    resolve: (value: unknown) => Promise<unknown> = () => Promise.resolve(OLD_ARN),
    published: unknown = OLD_ARN
  ) =>
    findAffectedExports({
      template: template(outputs),
      conditions: {},
      changes,
      currentState: state({ outputs: { ExportsOutputFnGetAttQArn: published, [EXPORT]: published } }),
      resolve,
      replaces: noReplace,
    });

  it.each(['Custom::Thing', 'AWS::CloudFormation::CustomResource'])(
    'defers a read of an in-place updated %s, carrying the output value',
    async (type) => {
      for (const value of [{ 'Fn::GetAtt': ['Q', 'Value'] }, { Ref: 'Q' }]) {
        expect(await run(exported(value), new Map([['Q', crUpdate(type)]]))).toEqual([
          { exportName: EXPORT, reason: 'deferred', value },
        ]);
      }
    }
  );

  it('stays changed up front when the value cannot be compared later, or already differs', async () => {
    const value = { 'Fn::GetAtt': ['Q', 'Value'] };
    const changes = new Map([['Q', crUpdate()]]);
    // A published NoEcho mask.
    expect(await run(exported(value), changes, undefined, '***')).toEqual([
      { exportName: EXPORT, reason: 'changed' },
    ]);
    // A published value holding a mask (a nested child's inherited secret).
    expect(
      await run(exported(value), changes, () => Promise.resolve('pre-***-post'), 'pre-***-post')
    ).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
    // A dynamic reference in the value.
    expect(
      await run(exported({ 'Fn::Join': ['', [value, '{{resolve:ssm:/p}}']] }), changes)
    ).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
    // A value that does not resolve.
    expect(await run(exported(value), changes, () => Promise.reject(new Error('x')))).toEqual([
      { exportName: EXPORT, reason: 'changed' },
    ]);
    // A template change of the value itself.
    expect(await run(exported(value), changes, () => Promise.resolve('other'))).toEqual([
      { exportName: EXPORT, reason: 'changed' },
    ]);
  });

  it('stays changed when the custom resource is replaced, created or deleted', async () => {
    const value = { 'Fn::GetAtt': ['Q', 'Value'] };
    for (const changeType of ['CREATE', 'DELETE'] as const) {
      expect(
        await run(exported(value), new Map([['Q', change({ changeType, resourceType: 'Custom::Thing' })]]))
      ).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
    }
    expect(
      await findAffectedExports({
        template: template(exported(value)),
        conditions: {},
        changes: new Map([['Q', crUpdate()]]),
        currentState: state(),
        resolve: () => Promise.resolve(OLD_ARN),
        replaces: () => true,
      })
    ).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
  });

  it.each([
    ['the Ref the export now reads', 'arn:aws:appsync:us-east-1:123456789012:apis/abc', 'changed'],
    ['the id it published', 'abc', undefined],
  ])('beside a planned nested output, takes %s for %s', async (_, api, reason) => {
    const nested = change({
      logicalId: 'Kid',
      changeType: 'UPDATE',
      resourceType: 'AWS::CloudFormation::Stack',
      propertyChanges: [
        { path: 'TemplateURL', oldValue: 'a', newValue: 'b', requiresReplacement: false },
      ],
    });
    const affected = await findAffectedExports({
      template: template(
        exported({ 'Fn::Join': ['/', [{ Ref: 'Api' }, { 'Fn::GetAtt': ['Kid', 'Outputs.Out'] }]] })
      ),
      conditions: {},
      changes: new Map([['Kid', nested]]),
      currentState: {
        outputs: { [EXPORT]: 'abc/out' },
        resources: {
          Api: {
            physicalId: 'abc',
            resourceType: 'AWS::AppSync::GraphQLApi',
            properties: {},
            attributes: { Arn: 'arn:aws:appsync:us-east-1:123456789012:apis/abc', ApiId: 'abc' },
          },
        },
      },
      resolve: () => Promise.resolve(`${api}/out`),
      replaces: () => false,
      nestedOutputsStay: () => Promise.resolve(true),
    });
    expect(affected.find((a) => a.unmeasured !== true)?.reason).toBe(reason);
  });

  it.each([
    [false, []],
    [true, ['changed']],
  ])('judges an output that turns from an id into the Ref ARN, exact: %s', async (exact, reasons) => {
    const arn = 'arn:aws:appsync:us-east-1:123456789012:apis/abc';
    const affected = await findAffectedExports({
      template: template(exported({ Ref: 'Api' })),
      conditions: {},
      changes: new Map(),
      currentState: {
        outputs: { [EXPORT]: 'abc' },
        resources: {
          Api: {
            physicalId: 'abc',
            resourceType: 'AWS::AppSync::GraphQLApi',
            properties: {},
            attributes: { Arn: arn, ApiId: 'abc' },
          },
        },
      },
      resolve: () => Promise.resolve(arn),
      replaces: () => false,
      exact,
    });
    expect(affected.map((a) => a.reason)).toEqual(reasons);
  });

  it('keeps the plan-time check for any other type beside the custom resource', async () => {
    const outputs = {
      ExportsOutputFnGetAttQArn: {
        Value: { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Q', 'Value'] }, { 'Fn::GetAtt': ['P', 'Value'] }]] },
        Export: { Name: EXPORT },
      },
    };
    const ssm = change({
      logicalId: 'P',
      changeType: 'UPDATE',
      resourceType: 'AWS::SSM::Parameter',
      propertyChanges: [{ path: 'Value', oldValue: 'a', newValue: 'b', requiresReplacement: false }],
    });
    expect(await run(outputs, new Map([['Q', crUpdate()], ['P', ssm]]))).toEqual([
      { exportName: EXPORT, reason: 'changed' },
    ]);
  });
});

describe('refuseDeferredExportChanges (#6865)', () => {
  const VALUE = { 'Fn::GetAtt': ['Q', 'Value'] };
  const deferred = [{ exportName: EXPORT, reason: 'deferred' as const, value: VALUE }];
  function engineWith(consumers: string[], inRun: string[] = []) {
    const listStacks = vi.fn().mockResolvedValue(
      [{ stackName: 'Producer', region: 'us-east-1' }].concat(
        consumers.map((name) => ({ stackName: name, region: 'us-east-1' }))
      )
    );
    const getState = vi.fn().mockImplementation((name: string) =>
      Promise.resolve(
        consumers.includes(name)
          ? {
              state: {
                imports: [{ sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: EXPORT }],
              },
            }
          : null
      )
    );
    const engine = {
      options: {
        inRunConsumers: inRunConsumersOf(['Producer', ...inRun], {
          keyOf: (n) => inRunStackKey(n, 'us-east-1'),
          dependenciesOf: (n) => (n === 'Producer' ? [] : ['Producer']),
          importsOf: () => ({ names: new Set([EXPORT]), unresolved: false }),
        })('Producer'),
      },
      stateBackend: { listStacks, getState },
      lockManager: { listRetiringExports: vi.fn(async () => undefined) },
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), warn: vi.fn() },
    } as unknown as DeployEngine;
    return { engine, listStacks };
  }
  const check = (engine: DeployEngine, resolved: unknown, list = deferred) =>
    refuseDeferredExportChanges(engine, {
      stackName: 'Producer',
      deferred: list,
      currentState: state(),
      resources: {},
      resolve: () =>
        resolved instanceof Error ? Promise.reject(resolved) : Promise.resolve(resolved),
    });

  it('resolves and scans nothing when no export was deferred', async () => {
    const { engine, listStacks } = engineWith(['Consumer']);
    const resolve = vi.fn();
    await refuseDeferredExportChanges(engine, {
      stackName: 'Producer',
      deferred: [],
      currentState: state(),
      resources: {},
      resolve,
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('passes, without scanning consumers, when the handler returned the published value', async () => {
    const { engine, listStacks } = engineWith(['Consumer']);
    await expect(check(engine, OLD_ARN)).resolves.toBeUndefined();
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('refuses a moved value a consumer outside the run imports, worded as after provisioning', async () => {
    const { engine } = engineWith(['Consumer']);
    const error = await check(engine, 'arn:new').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExportInUseError);
    const message = (error as Error).message;
    expect(message).toContain('imports ');
    expect(message).toContain('which this deploy would change');
    expect(message).toContain('so this deploy fails and is rolled back (with --no-rollback, run cdkd rollback Producer)');
    expect(message).not.toContain('Nothing was changed');
  });

  it('treats a value that no longer resolves as moved', async () => {
    const { engine } = engineWith(['Consumer']);
    await expect(check(engine, new Error('unresolvable'))).rejects.toBeInstanceOf(ExportInUseError);
    await expect(check(engine, undefined)).rejects.toBeInstanceOf(ExportInUseError);
  });

  it('lets a moved value through when its only consumer deploys in the same run, or none imports it', async () => {
    await expect(check(engineWith(['Consumer'], ['Producer', 'Consumer']).engine, 'arn:new')).resolves.toBeUndefined();
    await expect(check(engineWith([]).engine, 'arn:new')).resolves.toBeUndefined();
  });
});

describe('ExportInUseError after provisioning names a runnable rollback (#6865)', () => {
  const change = [
    { consumerStack: 'Consumer', consumerRegion: 'us-east-1', exportName: EXPORT, reason: 'changed' as const },
  ];
  it('names the stack itself at the top level', () => {
    const message = new ExportInUseError('Producer', 'us-east-1', change, { afterProvisioning: true })
      .message;
    expect(message).toContain('run cdkd rollback Producer)');
    expect(message).not.toContain('Nothing was changed');
  });
  it('names the top-level stack for a nested child, which cdkd rollback refuses directly', () => {
    const message = new ExportInUseError('Root~Child', 'us-east-1', change, {
      afterProvisioning: true,
      nested: true,
    }).message;
    expect(message).toContain('run cdkd rollback Root)');
    expect(message).not.toContain('cdkd rollback Root~Child');
  });
});

describe('deferralIsReversible (#6865)', () => {
  const plan = (...rows: Array<[string, Partial<ResourceChange> & Pick<ResourceChange, 'changeType'>]>) =>
    new Map(rows.map(([id, c]) => [id, { logicalId: id, resourceType: 'Custom::Thing', ...c }]));
  const none = (): boolean => false;
  it('allows a plan of in-place updates, creates and unchanged rows', () => {
    expect(
      deferralIsReversible(
        plan(['Cr', { changeType: 'UPDATE' }], ['New', { changeType: 'CREATE' }], ['Same', { changeType: 'NO_CHANGE' }]),
        none
      )
    ).toBe(true);
  });
  it.each([
    ['a DELETE', plan(['Cr', { changeType: 'UPDATE' }], ['Gone', { changeType: 'DELETE' }]), none],
    ['a replacement', plan(['Cr', { changeType: 'UPDATE' }], ['Q', { changeType: 'UPDATE' }]), (id: string) => id === 'Q'],
    ['a --recreate-via-* target left NO_CHANGE', plan(['Cr', { changeType: 'UPDATE' }], ['Q', { changeType: 'NO_CHANGE' }]), (id: string) => id === 'Q'],
    [
      'an updated nested stack',
      plan(['Cr', { changeType: 'UPDATE' }], ['Child', { changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack' }]),
      none,
    ],
    [
      'a created nested stack',
      plan(['Cr', { changeType: 'UPDATE' }], ['Child', { changeType: 'CREATE', resourceType: 'AWS::CloudFormation::Stack' }]),
      none,
    ],
  ])('refuses deferral for a plan with %s', (_label, changes, replaces) => {
    expect(deferralIsReversible(changes, replaces)).toBe(false);
  });
  it('refuses deferral under --replace, and for an in-place propagation\'s replacement ceiling', () => {
    expect(deferralIsReversible(plan(['Cr', { changeType: 'UPDATE' }]), none, { replaceFlag: true })).toBe(false);
    expect(
      deferralIsReversible(
        plan(
          ['Cr', { changeType: 'UPDATE' }],
          [
            'Reader',
            {
              changeType: 'UPDATE',
              resourceType: 'AWS::SQS::Queue',
              propertyChanges: [
                { path: 'QueueName', oldValue: 'a', newValue: 'b', requiresReplacement: true, inPlacePropagated: true },
              ],
            },
          ]
        ),
        none
      )
    ).toBe(false);
  });
  it('ignores an unchanged nested stack', () => {
    expect(
      deferralIsReversible(
        plan(['Cr', { changeType: 'UPDATE' }], ['Child', { changeType: 'NO_CHANGE', resourceType: 'AWS::CloudFormation::Stack' }]),
        none
      )
    ).toBe(true);
  });
});
