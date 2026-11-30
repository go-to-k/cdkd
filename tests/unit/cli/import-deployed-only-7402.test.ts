/**
 * go-to-k/cdkd#7402: a `--migrate-from-cloudformation` import adopts each
 * resource only the DEPLOYED template declares (the code removed it after the
 * last `cdk deploy`), with its deployed definition, so the next `cdkd deploy`
 * deletes it as the next `cdk deploy` would have; one it cannot adopt is named
 * in a warning. This file fences `deployed-only.ts` and the overlay's use of
 * the adopted set; `import.test.ts` fences the command wiring.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  planDeployedOnlyResources,
  removedFromCodeNote,
  settleDeployedOnly,
  unmanagedTemplateRows,
  withoutRowsHeldByTemplateRows,
  warnUnadoptedDeployedOnly,
  withDeployedOnlyResources,
  withSettledDependsOn,
  withRemovedFromCodeNote,
} from '../../../src/cli/commands/import/deployed-only.js';
import { overlayDeployedProperties } from '../../../src/cli/commands/import/deployed-properties.js';
import { readNestedDeployedTemplates } from '../../../src/cli/commands/import/nested.js';
import {
  dropRecordsHeldElsewhere,
  newMigrationRecordIndex,
  registerStackRecords,
} from '../../../src/cli/commands/import/deployed-only-cross-stack.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';
import type { ImportRow } from '../../../src/cli/commands/import/types.js';

const tpl = (
  resources: CloudFormationTemplate['Resources'],
  extra: Record<string, unknown> = {}
): CloudFormationTemplate => ({ Resources: resources, ...extra }) as CloudFormationTemplate;

const synth = tpl(
  { Bucket: { Type: 'AWS::S3::Bucket' } },
  { Parameters: { Stage: { Type: 'String', Default: 'dev' } } }
);

describe('planDeployedOnlyResources', () => {
  it('adopts a row only the deployed template declares, with its deployed definition', () => {
    const deployed = tpl({
      Bucket: { Type: 'AWS::S3::Bucket' },
      Topic: {
        Type: 'AWS::SNS::Topic',
        Properties: { TopicName: { 'Fn::Sub': '${Stage}-t' }, Tags: [{ Key: 'b', Value: { Ref: 'Bucket' } }] },
        DependsOn: ['Bucket', 'CDKMetadata', 'Gone'],
        DeletionPolicy: 'Delete',
        UpdateReplacePolicy: 'Delete',
        Metadata: { 'aws:cdk:path': 'S/Topic/Resource' },
        Condition: 'WasTrue',
      },
      CDKMetadata: { Type: 'AWS::CDK::Metadata' },
    });
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([
        ['Bucket', 'b-phys'],
        ['Topic', 'arn:aws:sns:us-east-1:111122223333:t'],
        ['CDKMetadata', 'meta'],
      ])
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.adoptable).toEqual([
      {
        logicalId: 'Topic',
        physicalId: 'arn:aws:sns:us-east-1:111122223333:t',
        shownPhysicalId: 'arn:aws:sns:us-east-1:111122223333:t',
        resource: {
          Type: 'AWS::SNS::Topic',
          Properties: {
            TopicName: { 'Fn::Sub': '${Stage}-t' },
            Tags: [{ Key: 'b', Value: { Ref: 'Bucket' } }],
          },
          // Only a row the record holds: the rest would name nothing in state.
          DependsOn: ['Bucket'],
          DeletionPolicy: 'Delete',
          UpdateReplacePolicy: 'Delete',
          Metadata: { 'aws:cdk:path': 'S/Topic/Resource' },
        },
      },
    ]);
  });

  it('skips CDKMetadata, a nested-stack row, and a row CloudFormation holds no id for (a false Condition)', () => {
    const deployed = tpl({
      CDKMetadata: { Type: 'AWS::CDK::Metadata' },
      Child: { Type: 'AWS::CloudFormation::Stack' },
      NeverCreated: { Type: 'AWS::SNS::Topic', Condition: 'IsProd' },
    });
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([
        ['CDKMetadata', 'meta'],
        ['Child', 'arn:aws:cloudformation:us-east-1:1:stack/C/u'],
      ])
    );
    expect(plan).toEqual({ adoptable: [], blocked: [] });
  });

  it('adopts two deployed-only rows that reference each other', () => {
    const deployed = tpl({
      Topic: { Type: 'AWS::SNS::Topic' },
      Sub: {
        Type: 'AWS::SNS::Subscription',
        Properties: { TopicArn: { Ref: 'Topic' }, Protocol: 'sqs', Endpoint: { 'Fn::GetAtt': ['Q', 'Arn'] } },
      },
      Q: { Type: 'AWS::SQS::Queue' },
    });
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([
        ['Topic', 't'],
        ['Sub', 's'],
        ['Q', 'q'],
      ])
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.adoptable.map((r) => r.logicalId).sort()).toEqual(['Q', 'Sub', 'Topic']);
  });

  it('blocks a row whose properties do not resolve, and a row referencing it, naming why', () => {
    const deployed = tpl(
      {
        Imports: {
          Type: 'AWS::SNS::Topic',
          Properties: { DisplayName: { 'Fn::ImportValue': 'OtherStack:Name' } },
        },
        UsesImports: {
          Type: 'AWS::SNS::Subscription',
          Properties: { TopicArn: { Ref: 'Imports' }, Protocol: 'email', Endpoint: 'a@example.com' },
        },
        OldParam: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'Removed' } } },
      },
      { Parameters: { Removed: { Type: 'String' } } }
    );
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([
        ['Imports', 'i'],
        ['UsesImports', 'u'],
        ['OldParam', 'o'],
      ])
    );
    expect(plan.adoptable).toEqual([]);
    const reasons = Object.fromEntries(plan.blocked.map((b) => [b.logicalId, b.reason]));
    expect(reasons).toEqual({
      Imports: 'they read a value from another stack that the synthesized properties no longer read',
      OldParam: 'they reference Removed, which the synthesized template does not declare',
      UsesImports: 'they reference Imports, which the synthesized template does not declare',
    });
    expect(plan.blocked.find((b) => b.logicalId === 'UsesImports')).toMatchObject({
      resourceType: 'AWS::SNS::Subscription',
      physicalId: 'u',
    });
  });

  it('blocks a row whose logical id the code now spells as a parameter', () => {
    const deployed = tpl({ Stage: { Type: 'AWS::SNS::Topic' } });
    const plan = planDeployedOnlyResources(synth, deployed, new Map([['Stage', 't']]));
    expect(plan.adoptable).toEqual([]);
    expect(plan.blocked).toEqual([
      {
        logicalId: 'Stage',
        resourceType: 'AWS::SNS::Topic',
        physicalId: 't',
        shownPhysicalId: 't',
        reason: 'the synthesized template now declares a parameter of that name',
      },
    ]);
  });
});

describe('planDeployedOnlyResources: DependsOn and malformed rows', () => {
  it('keeps a DependsOn between two removed rows, and drops a DependsOn left naming nothing', () => {
    const deployed = tpl({
      Policy: { Type: 'AWS::SQS::QueuePolicy', Properties: { Queues: ['q'] } },
      // CDK's SqsSubscription shape: the subscription waits for the queue policy.
      Sub: { Type: 'AWS::SNS::Subscription', DependsOn: ['Policy'] },
      Lone: { Type: 'AWS::SNS::Topic', DependsOn: 'CDKMetadata' },
    });
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([
        ['Policy', 'p'],
        ['Sub', 's'],
        ['Lone', 'l'],
      ])
    );
    const byId = Object.fromEntries(plan.adoptable.map((r) => [r.logicalId, r.resource]));
    expect(byId['Sub']!.DependsOn).toEqual(['Policy']);
    expect(byId['Lone']).not.toHaveProperty('DependsOn');
  });

  it('blocks a row with no Type, and skips one CloudFormation answers an empty id for', () => {
    const plan = planDeployedOnlyResources(
      synth,
      tpl({ NoType: {} as never, EmptyId: { Type: 'AWS::SNS::Topic' } }),
      new Map([
        ['NoType', 'x'],
        ['EmptyId', ''],
      ])
    );
    expect(plan.adoptable).toEqual([]);
    expect(plan.blocked).toEqual([
      {
        logicalId: 'NoType',
        resourceType: '(none)',
        physicalId: 'x',
        shownPhysicalId: 'x',
        reason: 'its deployed definition has no Type',
      },
    ]);
  });
});

describe('settleDeployedOnly', () => {
  const deployed = tpl({
    Topic: { Type: 'AWS::SNS::Topic' },
    Sub: { Type: 'AWS::SNS::Subscription', Properties: { TopicArn: { Ref: 'Topic' } } },
    Other: { Type: 'AWS::SQS::Queue' },
  });
  const plan = planDeployedOnlyResources(
    synth,
    deployed,
    new Map([
      ['Topic', 't'],
      ['Sub', 's'],
      ['Other', 'o'],
    ])
  );
  const row = (logicalId: string, outcome: ImportRow['outcome']): ImportRow => ({
    logicalId,
    resourceType: 'AWS::SNS::Topic',
    outcome,
    ...(outcome === 'imported' && { physicalId: logicalId }),
  });

  it('changes nothing when every adoptable row imported', () => {
    const rows = [row('Topic', 'imported'), row('Sub', 'imported'), row('Other', 'imported')];
    const settled = settleDeployedOnly(plan, rows, synth, deployed);
    expect(settled.plan).toEqual(plan);
    expect([...settled.adopted].sort()).toEqual(['Other', 'Sub', 'Topic']);
  });

  it('leaves a removed row referencing one that did not import, with a reason, and drops its row', () => {
    const rows = [row('Topic', 'failed'), row('Sub', 'imported'), row('Other', 'imported')];
    const settled = settleDeployedOnly(plan, rows, synth, deployed);
    expect([...settled.adopted].sort()).toEqual(['Other']);
    expect(settled.rows.map((r) => r.logicalId)).toEqual(['Topic', 'Other']);
    expect(settled.plan.blocked).toEqual([
      {
        logicalId: 'Sub',
        resourceType: 'AWS::SNS::Subscription',
        physicalId: 's',
        shownPhysicalId: 's',
        reason: 'they reference Topic, which the synthesized template does not declare',
      },
    ]);
    // The failed one is still warned through its row, the dropped one through `blocked`.
    const warn = vi.fn();
    expect(warnUnadoptedDeployedOnly({ warn } as unknown as ConsoleLogger, settled.plan, settled.rows, 'S')).toBe(2);
  });
});

describe('withoutRowsHeldByTemplateRows', () => {
  it('drops a removed row whose AWS resource a template row imported, naming both', () => {
    const info = vi.fn();
    const rows: ImportRow[] = [
      { logicalId: 'NewBucket', resourceType: 'AWS::S3::Bucket', outcome: 'imported', physicalId: 'data' },
      { logicalId: 'OldBucket', resourceType: 'AWS::S3::Bucket', outcome: 'imported', physicalId: 'data' },
      // Same id, other type: not the same resource.
      { logicalId: 'OldTopic', resourceType: 'AWS::SNS::Topic', outcome: 'imported', physicalId: 'data' },
    ];
    const kept = withoutRowsHeldByTemplateRows(
      { info } as unknown as ConsoleLogger,
      rows,
      new Set(['OldBucket', 'OldTopic']),
      'S'
    );
    expect(kept.map((r) => r.logicalId)).toEqual(['NewBucket', 'OldTopic']);
    expect(String(info.mock.calls[0]![0])).toContain(
      'OldBucket (AWS::S3::Bucket) in S, which the code removed, is the same AWS resource as NewBucket'
    );
  });
});

describe('withDeployedOnlyResources', () => {
  it('adds each adopted row, own-key, without touching the input', () => {
    const plan = planDeployedOnlyResources(
      synth,
      tpl({ ['__proto__']: { Type: 'AWS::SNS::Topic' } } as never),
      new Map([['__proto__', 't']])
    );
    const out = withDeployedOnlyResources(synth, plan.adoptable);
    expect(Object.prototype.hasOwnProperty.call(out.Resources, '__proto__')).toBe(true);
    expect(Object.keys(out.Resources).sort()).toEqual(['Bucket', '__proto__']);
    expect(Object.keys(synth.Resources)).toEqual(['Bucket']);
  });
});

describe('removedFromCodeNote', () => {
  it.each([
    [undefined, 'deletes it'],
    ['Delete', 'deletes it'],
    ['Snapshot', 'deletes it'],
    ['Retain', 'its DeletionPolicy keeps it in AWS'],
    ['RetainExceptOnCreate', 'its DeletionPolicy keeps it in AWS'],
  ])('DeletionPolicy %s: the next deploy %s', (policy, expected) => {
    const note = removedFromCodeNote({
      resource: { Type: 'AWS::SNS::Topic', ...(policy !== undefined && { DeletionPolicy: policy }) },
    } as never);
    expect(note).toContain("removed from the code after the last 'cdk deploy'");
    expect(note).toContain(expected);
  });

  it('notes an imported row, and gives any other cdkd\'s reason instead of a --resource remedy', () => {
    const resource = {
      logicalId: 'T',
      resource: { Type: 'AWS::SNS::Topic' },
      physicalId: 't',
      shownPhysicalId: 't',
    };
    const imported: ImportRow = { logicalId: 'T', resourceType: 'AWS::SNS::Topic', outcome: 'imported', physicalId: 't' };
    const notFound: ImportRow = {
      logicalId: 'T',
      resourceType: 'AWS::SNS::Topic',
      outcome: 'skipped-not-found',
      reason: 'no matching AWS resource — pass --resource T=<physicalId> to adopt it explicitly',
    };
    const noted = withRemovedFromCodeNote(imported, resource);
    expect(noted.note).toContain('deletes it');
    expect(noted.deployedOnly).toBe(true);
    const reasoned = withRemovedFromCodeNote(notFound, resource);
    expect(reasoned.reason).toBe('removed from the code; its provider did not find it in AWS');
    expect(reasoned.note).toBeUndefined();
  });
});

describe('warnUnadoptedDeployedOnly', () => {
  const plan = planDeployedOnlyResources(
    synth,
    tpl({
      Imports: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { 'Fn::ImportValue': 'x' } } },
      NotFound: { Type: 'AWS::SQS::Queue' },
      Unsupported: { Type: 'AWS::Some::Thing' },
      Failed: { Type: 'AWS::SNS::Topic' },
      Adopted: { Type: 'AWS::SNS::Topic' },
    }),
    new Map([
      ['Imports', 'arn:imports'],
      ['NotFound', 'https://sqs/q'],
      ['Unsupported', 'thing-1'],
      ['Failed', 'arn:failed'],
      ['Adopted', 'arn:adopted'],
    ])
  );
  const rows: ImportRow[] = [
    { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', outcome: 'failed', reason: 'x' },
    {
      logicalId: 'NotFound',
      resourceType: 'AWS::SQS::Queue',
      outcome: 'skipped-not-found',
      reason: 'no matching AWS resource — pass --resource NotFound=<physicalId> to adopt it explicitly',
    },
    { logicalId: 'Unsupported', resourceType: 'AWS::Some::Thing', outcome: 'skipped-no-impl', reason: 'no provider registered' },
    { logicalId: 'Failed', resourceType: 'AWS::SNS::Topic', outcome: 'failed', reason: 'AccessDenied' },
    { logicalId: 'Adopted', resourceType: 'AWS::SNS::Topic', outcome: 'imported', physicalId: 'arn:adopted' },
  ];

  it('names each deployed-only resource left with no record, with its type and physical id, and counts them', () => {
    const warn = vi.fn();
    const count = warnUnadoptedDeployedOnly({ warn } as unknown as ConsoleLogger, plan, rows, 'S');
    expect(count).toBe(4);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(4);
    const byId = (id: string): string => lines.find((l) => l.includes(`: ${id} (`))!;
    expect(byId('Imports')).toContain('Imports (AWS::SNS::Topic, arn:imports) in S was removed from the code');
    expect(byId('Imports')).toContain('because they read a value from another stack');
    expect(byId('NotFound')).toContain('because its provider did not find it in AWS');
    // The row's own remedy is not repeated: `--resource` refuses an id the
    // synthesized template does not declare.
    expect(byId('NotFound')).not.toContain('--resource');
    expect(byId('Unsupported')).toContain('because cdkd has no import for its type');
    expect(byId('Failed')).toContain('because its import failed');
    for (const line of lines) {
      expect(line).toContain('managed by neither CloudFormation nor cdkd');
    }
    expect(lines.join('\n')).not.toContain('Adopted');
    // A template row's failure is `warnMigrationOrphans`', not this warning's.
    expect(lines.join('\n')).not.toContain('Bucket');
  });

  it('counts, without repeating, what an earlier call already warned about (a re-dispatch)', () => {
    const warn = vi.fn();
    const warned = new Set<string>();
    warnUnadoptedDeployedOnly({ warn } as unknown as ConsoleLogger, plan, rows, 'S', warned);
    warn.mockClear();
    expect(warnUnadoptedDeployedOnly({ warn } as unknown as ConsoleLogger, plan, rows, 'S', warned)).toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns about nothing when every deployed-only resource was adopted', () => {
    const warn = vi.fn();
    const adoptedOnly = { adoptable: plan.adoptable.filter((r) => r.logicalId === 'Adopted'), blocked: [] };
    expect(warnUnadoptedDeployedOnly({ warn } as unknown as ConsoleLogger, adoptedOnly, rows, 'S')).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('overlayDeployedProperties with adopted deployed-only rows', () => {
  const log = (): { log: ConsoleLogger; warn: ReturnType<typeof vi.fn> } => {
    const warn = vi.fn();
    return { log: { warn, info: vi.fn(), debug: vi.fn() } as unknown as ConsoleLogger, warn };
  };
  const synthWithSub = tpl({
    Sub: { Type: 'AWS::SNS::Subscription', Properties: { TopicArn: 'arn:new', Protocol: 'sqs' } },
  });
  const deployed = tpl({
    Sub: { Type: 'AWS::SNS::Subscription', Properties: { TopicArn: { Ref: 'OldTopic' }, Protocol: 'sqs' } },
    OldTopic: { Type: 'AWS::SNS::Topic' },
  });

  it('records the deployed properties of a resource that references an adopted one', () => {
    const { log: logger, warn } = log();
    const overlay = overlayDeployedProperties(synthWithSub, deployed, logger, 'S', new Set(['OldTopic']));
    expect(overlay.overlaid.has('Sub')).toBe(true);
    expect(overlay.template.Resources['Sub']!.Properties).toEqual({
      TopicArn: { Ref: 'OldTopic' },
      Protocol: 'sqs',
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the synthesized properties, warned, when the referenced row is not adopted', () => {
    const { log: logger, warn } = log();
    const overlay = overlayDeployedProperties(synthWithSub, deployed, logger, 'S');
    expect(overlay.overlaid.has('Sub')).toBe(false);
    expect(String(warn.mock.calls[0]![0])).toContain(
      'OldTopic, which the synthesized template does not declare'
    );
  });
});

describe('dropRecordsHeldElsewhere (a resource moved between stacks)', () => {
  const index = (): ReturnType<typeof newMigrationRecordIndex> => {
    const idx = newMigrationRecordIndex();
    registerStackRecords(
      idx,
      'P~A',
      [
        { logicalId: 'Old', resourceType: 'AWS::S3::Bucket', outcome: 'imported', physicalId: 'data' },
        { logicalId: 'Keep', resourceType: 'AWS::S3::Bucket', outcome: 'imported', physicalId: 'other' },
      ],
      new Set(['Old'])
    );
    registerStackRecords(
      idx,
      'P~B',
      [{ logicalId: 'New', resourceType: 'AWS::S3::Bucket', outcome: 'imported', physicalId: 'data' }],
      new Set()
    );
    return idx;
  };
  const deps = (acquired: boolean) => {
    const saveState = vi.fn(async () => '"e2"');
    const lockManager = { acquireLock: vi.fn(async () => acquired), releaseLock: vi.fn(async () => undefined) };
    const stateBackend = {
      getState: vi.fn(async () => ({
        state: {
          resources: { Old: { physicalId: 'data' }, Keep: { physicalId: 'other', dependencies: ['Old', 'X'] } },
        },
        etag: '"e1"',
      })),
      saveState,
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    return { saveState, lockManager, stateBackend, logger };
  };

  it("rewrites an earlier stack's record under that stack's own lock", async () => {
    const d = deps(true);
    await dropRecordsHeldElsewhere({
      index: index(),
      rootStackName: 'P',
      region: 'us-east-1',
      stateBackend: d.stateBackend as never,
      lockManager: d.lockManager as never,
      owner: 'me',
      logger: d.logger as never,
    });
    expect(d.lockManager.acquireLock).toHaveBeenCalledWith('P~A', 'us-east-1', 'me', 'import');
    expect(d.saveState).toHaveBeenCalledWith(
      'P~A',
      'us-east-1',
      { resources: { Keep: { physicalId: 'other', dependencies: ['X'] } } },
      { expectedEtag: '"e1"' }
    );
    expect(d.lockManager.releaseLock).toHaveBeenCalledWith('P~A', 'us-east-1');
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it('warns with the remedy when the record cannot be rewritten', async () => {
    const d = deps(false);
    await dropRecordsHeldElsewhere({
      index: index(),
      rootStackName: 'P',
      region: 'us-east-1',
      stateBackend: d.stateBackend as never,
      lockManager: d.lockManager as never,
      owner: 'me',
      logger: d.logger as never,
    });
    expect(d.saveState).not.toHaveBeenCalled();
    expect(String(d.logger.warn.mock.calls[0]![0])).toContain(
      "the record of Old in P~A could not be dropped"
    );
    expect(String(d.logger.warn.mock.calls[0]![0])).toContain('cdkd state orphan');
  });
});

describe('dropRecordsHeldElsewhere: which records it touches', () => {
  const run = async (idx: ReturnType<typeof newMigrationRecordIndex>, state: unknown = { resources: { Old: {} } }) => {
    const saveState = vi.fn(async () => '"e2"');
    const lockManager = { acquireLock: vi.fn(async () => true), releaseLock: vi.fn(async () => undefined) };
    const stateBackend = { getState: vi.fn(async () => state), saveState };
    const logger = { info: vi.fn(), warn: vi.fn() };
    await dropRecordsHeldElsewhere({
      index: idx,
      rootStackName: 'P',
      region: 'r',
      stateBackend: stateBackend as never,
      lockManager: lockManager as never,
      owner: 'me',
      logger: logger as never,
    });
    return { saveState, lockManager, logger };
  };
  const bucket = (logicalId: string): ImportRow => ({
    logicalId,
    resourceType: 'AWS::S3::Bucket',
    outcome: 'imported',
    physicalId: 'data',
  });

  it('leaves a record the same stack holds alone (the in-stack dedupe owns that)', async () => {
    const idx = newMigrationRecordIndex();
    registerStackRecords(idx, 'P~A', [bucket('New'), bucket('Old')], new Set(['Old']));
    const { saveState, logger } = await run(idx, { state: { resources: { Old: {}, New: {} } }, etag: '"e1"' });
    expect(saveState).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('keeps the FIRST stack that recorded a resource as its holder', async () => {
    const idx = newMigrationRecordIndex();
    registerStackRecords(idx, 'P~A', [bucket('New')], new Set());
    // A later stack recording the same resource twice must not become the holder.
    registerStackRecords(idx, 'P~B', [bucket('Also'), bucket('Old')], new Set(['Old']));
    const { saveState } = await run(idx, { state: { resources: { Old: {}, Also: {} } }, etag: '"e1"' });
    expect(saveState).toHaveBeenCalledWith('P~B', 'r', { resources: { Also: {} } }, { expectedEtag: '"e1"' });
  });

  it("rewrites the ROOT's record under the caller's lock, taking none", async () => {
    const idx = newMigrationRecordIndex();
    registerStackRecords(idx, 'P', [bucket('Old')], new Set(['Old']));
    registerStackRecords(idx, 'P~Child', [bucket('New')], new Set());
    const { saveState, lockManager } = await run(idx, { state: { resources: { Old: {} } }, etag: '"e1"' });
    expect(lockManager.acquireLock).not.toHaveBeenCalled();
    expect(lockManager.releaseLock).not.toHaveBeenCalled();
    expect(saveState).toHaveBeenCalledWith('P', 'r', { resources: {} }, { expectedEtag: '"e1"' });
  });

  it('warns when the record to rewrite is gone', async () => {
    const idx = newMigrationRecordIndex();
    registerStackRecords(idx, 'P', [bucket('Old')], new Set(['Old']));
    registerStackRecords(idx, 'P~Child', [bucket('New')], new Set());
    const { saveState, logger } = await run(idx, null);
    expect(saveState).not.toHaveBeenCalled();
    expect(String(logger.warn.mock.calls[0]![0])).toContain('its state record is gone');
  });
});

describe('the printed physical id (round 4)', () => {
  it('masks an id whose deployed properties read a dynamic reference or a NoEcho parameter', () => {
    const deployed = tpl(
      {
        Dyn: { Type: 'AWS::SNS::Topic', Properties: { TopicName: '{{resolve:secretsmanager:s:SecretString:n}}' } },
        NoEcho: { Type: 'AWS::SNS::Topic', Properties: { TopicName: { 'Fn::Sub': '${Secret}-t' } } },
        Plain: { Type: 'AWS::SNS::Topic', Properties: { TopicName: 'plain' } },
      },
      { Parameters: { Secret: { Type: 'String', NoEcho: true } } }
    );
    const synthWithSecret = tpl(synth.Resources, {
      Parameters: { Secret: { Type: 'String', NoEcho: 'true' } },
    });
    const plan = planDeployedOnlyResources(
      synthWithSecret,
      deployed,
      new Map([
        ['Dyn', 'arn:aws:sns:us-east-1:1:topsecret'],
        ['NoEcho', 'arn:aws:sns:us-east-1:1:hunter2-t'],
        ['Plain', 'arn:aws:sns:us-east-1:1:plain'],
      ])
    );
    const shown = Object.fromEntries(plan.adoptable.map((r) => [r.logicalId, r.shownPhysicalId]));
    expect(shown).toEqual({ Dyn: '***', NoEcho: '***', Plain: 'arn:aws:sns:us-east-1:1:plain' });

    const warn = vi.fn();
    const rows: ImportRow[] = plan.adoptable.map((r) => ({
      logicalId: r.logicalId,
      resourceType: 'AWS::SNS::Topic',
      outcome: 'failed',
      reason: 'x',
    }));
    warnUnadoptedDeployedOnly({ warn } as unknown as ConsoleLogger, plan, rows, 'S');
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).not.toContain('topsecret');
    expect(text).not.toContain('hunter2');
    expect(text).toContain('Dyn (AWS::SNS::Topic, ***)');

    const imported = withRemovedFromCodeNote(
      { logicalId: 'NoEcho', resourceType: 'AWS::SNS::Topic', outcome: 'imported', physicalId: 'arn:aws:sns:us-east-1:1:hunter2-t' },
      plan.adoptable.find((r) => r.logicalId === 'NoEcho')!
    );
    expect(imported.physicalIdShown).toBe('***');
  });
});

describe('a re-run over a stack that already carries the injected Retain (round 4)', () => {
  it('records Retain, says so, and never reads it as a choice to delete', () => {
    const injected = tpl({
      Kept: { Type: 'AWS::SQS::Queue', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' },
      Gone: { Type: 'AWS::SNS::Topic', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' },
    });
    const plan = planDeployedOnlyResources(
      tpl({ Kept: { Type: 'AWS::SQS::Queue' } }),
      injected,
      new Map([
        ['Kept', 'q'],
        ['Gone', 't'],
      ])
    );
    expect(plan.adoptable[0]).toMatchObject({ logicalId: 'Gone', policyMayBeInjected: true });
    expect(plan.adoptable[0]!.resource.DeletionPolicy).toBe('Retain');
    expect(removedFromCodeNote(plan.adoptable[0]!)).toContain('cannot tell its own DeletionPolicy and records Retain');
    const warn = vi.fn();
    warnUnadoptedDeployedOnly(
      { warn } as unknown as ConsoleLogger,
      plan,
      [{ logicalId: 'Gone', resourceType: 'AWS::SNS::Topic', outcome: 'imported', physicalId: 't' }],
      'S'
    );
    expect(String(warn.mock.calls[0]![0])).toContain('S already carries the Retain policy an earlier migration run added');
  });

  it('does not flag a stack whose rows hold their own mixed policies', () => {
    const plan = planDeployedOnlyResources(
      tpl({ Kept: { Type: 'AWS::SQS::Queue' } }),
      tpl({
        Kept: { Type: 'AWS::SQS::Queue' },
        Gone: { Type: 'AWS::SNS::Topic', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' },
      }),
      new Map([['Gone', 't']])
    );
    expect(plan.adoptable[0]!.policyMayBeInjected).toBeUndefined();
    expect(removedFromCodeNote(plan.adoptable[0]!)).toContain('its DeletionPolicy keeps it in AWS');
  });
});

describe('settled DependsOn and the unmanaged count (round 4)', () => {
  it('drops a DependsOn on a removed row, or a template row, that did not import', () => {
    const twoBuckets = tpl({ Bucket: { Type: 'AWS::S3::Bucket' }, Other: { Type: 'AWS::S3::Bucket' } });
    const deployed = tpl({
      ...twoBuckets.Resources,
      Policy: { Type: 'AWS::SQS::QueuePolicy' },
      Sub: { Type: 'AWS::SNS::Subscription', DependsOn: ['Policy', 'Bucket', 'Other'] },
    });
    const plan = planDeployedOnlyResources(twoBuckets, deployed, new Map([['Policy', 'p'], ['Sub', 's']]));
    const rows: ImportRow[] = [
      { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', outcome: 'imported', physicalId: 'b' },
      { logicalId: 'Other', resourceType: 'AWS::S3::Bucket', outcome: 'failed', reason: 'x' },
      { logicalId: 'Policy', resourceType: 'AWS::SQS::QueuePolicy', outcome: 'failed', reason: 'x' },
      { logicalId: 'Sub', resourceType: 'AWS::SNS::Subscription', outcome: 'imported', physicalId: 's' },
    ];
    const settled = settleDeployedOnly(plan, rows, twoBuckets, deployed);
    expect(settled.plan.adoptable.find((r) => r.logicalId === 'Sub')!.resource.DependsOn).toEqual(['Bucket']);
    // Every adoptable row imported: a failed TEMPLATE row is still dropped.
    const allIn = settleDeployedOnly(
      plan,
      rows.map((r) => (r.logicalId === 'Policy' ? { ...r, outcome: 'imported' as const, physicalId: 'p' } : r)),
      twoBuckets,
      deployed
    );
    expect(allIn.plan.adoptable.find((r) => r.logicalId === 'Sub')!.resource.DependsOn).toEqual([
      'Policy',
      'Bucket',
    ]);
    // ...and the record template takes the settled DependsOn.
    const patched = withSettledDependsOn(
      withDeployedOnlyResources(twoBuckets, plan.adoptable),
      allIn.plan.adoptable
    );
    expect(patched.Resources['Sub']!.DependsOn).toEqual(['Policy', 'Bucket']);
  });

  it('counts only the template rows CloudFormation held', () => {
    expect(
      unmanagedTemplateRows(
        [{ logicalId: 'Held' }, { logicalId: 'AddedAfterDeploy' }, { logicalId: 'Imported' }],
        [
          { logicalId: 'Held', resourceType: 'T', outcome: 'failed', reason: 'x' },
          { logicalId: 'AddedAfterDeploy', resourceType: 'T', outcome: 'skipped-not-found' },
          { logicalId: 'Imported', resourceType: 'T', outcome: 'imported', physicalId: 'i' },
        ],
        new Map([
          ['Held', 'h'],
          ['Imported', 'i'],
        ])
      )
    ).toBe(1);
  });
});

describe('dropRecordsHeldElsewhere returns what it could not drop (round 4)', () => {
  it('returns each record left, after trying every stack', async () => {
    const idx = newMigrationRecordIndex();
    const bucket = (logicalId: string, physicalId: string): ImportRow => ({
      logicalId,
      resourceType: 'AWS::S3::Bucket',
      outcome: 'imported',
      physicalId,
    });
    registerStackRecords(idx, 'P~A', [bucket('OldA', 'a')], new Set(['OldA']));
    registerStackRecords(idx, 'P~B', [bucket('OldB', 'b')], new Set(['OldB']));
    registerStackRecords(idx, 'P~C', [bucket('NewA', 'a'), bucket('NewB', 'b')], new Set());
    const saveState = vi.fn(async (stack: string) => {
      if (stack === 'P~A') throw new Error('PreconditionFailed');
      return '"e2"';
    });
    const failed = await dropRecordsHeldElsewhere({
      index: idx,
      rootStackName: 'P',
      region: 'r',
      stateBackend: {
        getState: vi.fn(async () => ({ state: { resources: { OldA: {}, OldB: {} } }, etag: '"e1"' })),
        saveState,
      } as never,
      lockManager: { acquireLock: vi.fn(async () => true), releaseLock: vi.fn(async () => undefined) } as never,
      owner: 'me',
      logger: { info: vi.fn(), warn: vi.fn() } as never,
    });
    expect(failed).toEqual(['P~A OldA']);
    expect(saveState).toHaveBeenCalledTimes(2);
  });
});

describe('readNestedDeployedTemplates (round 5)', () => {
  it('reads every nested stack of the tree, grandchildren included, by its ARN', async () => {
    const node = (arn: string, nested: [string, unknown][] = []) => ({
      stackName: arn,
      physicalId: arn,
      resources: new Map(),
      nested: new Map(nested),
    });
    const tree = node('Root', [
      ['A', node('arn:A', [['G', node('arn:G')]])],
      ['B', node('arn:B')],
    ]);
    const send = vi.fn(async (command: { input: { StackName: string } }) => ({
      TemplateBody: JSON.stringify({ Resources: { R: { Type: command.input.StackName } } }),
    }));
    const read = await readNestedDeployedTemplates({ send } as never, tree as never, 'NOTHING WRITTEN.');
    expect([...read.keys()].sort()).toEqual(['arn:A', 'arn:B', 'arn:G']);
    expect(read.get('arn:G')!.Resources['R']!.Type).toBe('arn:G');
  });
});

describe('what reads as the injected Retain (round 5)', () => {
  const plan = (rows: CloudFormationTemplate['Resources']) =>
    planDeployedOnlyResources(tpl({}), tpl(rows), new Map([['Gone', 't']]));
  it('ignores a nested-stack row, which the injection skips', () => {
    expect(
      plan({
        Child: { Type: 'AWS::CloudFormation::Stack' },
        Gone: { Type: 'AWS::SNS::Topic', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' },
      }).adoptable[0]!.policyMayBeInjected
    ).toBe(true);
  });
  it('needs UpdateReplacePolicy Retain too', () => {
    expect(
      plan({ Gone: { Type: 'AWS::SNS::Topic', DeletionPolicy: 'Retain' } }).adoptable[0]!.policyMayBeInjected
    ).toBeUndefined();
  });
});
