import { describe, expect, it, vi } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { skippedOutputDigest } from '../../../src/analyzer/skipped-outputs.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { inRunStackKey } from '../../../src/deployment/export-change-guard.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const unchanged = 'No changes detected. Stack is up to date.';

type Previous = { outputs: Record<string, string>; exportNames?: string[]; skippedOutputs?: Record<string, string> };
type Options = ConstructorParameters<typeof DeployEngine>[5];

function setup(
  dryRun: boolean,
  previous: Previous,
  options: Options = {}
) {
  const stackName = 'OutputPreview';
  const region = 'us-east-1';
  const state = { version: 19, stackName, region, resources: {}, lastModified: 1, ...previous };
  const save = vi.fn(async (_name: string, _region: string, _state: StackState) => 'saved');
  const publish = vi.fn(async () => {});
  const patch = vi.fn(async () => {});
  const lookup = vi.fn(async () => null);
  const list = vi.fn(async () => [{ stackName: 'Producer', region }]);
  const producer = { ...state, stackName: 'Producer', outputs: { Data: 'from-producer' }, exportNames: ['Data'] };
  const read = vi.fn(async (key: string, _region: string, _opts?: unknown) => ({
    state: structuredClone(key === 'Producer' ? producer : state),
    etag: 'old',
  }));
  const engine = new DeployEngine(
    {
      getState: read,
      listStacks: list,
      saveState: save,
      loadRollbackJournal: async () => null,
      rollbackJournalReadAbsent: () => true,
      deleteRollbackJournal: async () => {},
    } as never,
    { acquireLockWithRetry: async () => true, releaseLock: async () => {}, listRetiringExports: async () => undefined, getLockInfo: async () => null } as never,
    new DagBuilder(),
    new DiffCalculator(),
    { getRegisteredTypes: () => [], validateResourceTypes: () => {}, validateResourceProperties: () => {} } as never,
    { dryRun, captureObservedState: false, ...options },
    region,
    { updateForStack: publish, lookup, loadCount: 1, patchEntry: patch } as never
  );
  const messages: string[] = [];
  const log = (text: string) => { messages.push(text); };
  Object.assign(engine.logger, { info: log, warn: log, debug: log, error: log });
  return { engine, stackName, producer, messages, lookup, patch, publish, save, read, list };
}

async function run(dryRun: boolean, previous: Previous, template: CloudFormationTemplate, options: Options = {}) {
  const { engine, stackName, messages, lookup, patch, publish, save, read, list } = setup(dryRun, previous, options);
  const result = await engine.deploy(stackName, structuredClone(template));
  if (messages.some((message) => message.includes('No resource changes.'))) {
    expect(messages.join('\n')).not.toContain('Stack is up to date.');
  }
  if (dryRun) {
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    if (!options.onOutputsPlanned) expect(lookup).not.toHaveBeenCalled();
    expect(result.outputs).toBeUndefined();
  }
  return { messages: messages.join('\n'), saved: save.mock.calls.at(-1)?.[2], result, read, list };
}

const variants = [
  { value: undefined, alias: undefined },
  ...['a', 'b'].flatMap((value) =>
    [undefined, 'Item', 'external'].map((alias) => ({ value, alias }))
  ),
];

function published({ value, alias }: typeof variants[number]) {
  const outputs: Record<string, string> = {};
  if (value !== undefined) {
    outputs.Item = value;
    if (alias !== undefined) outputs[alias] = value;
  }
  return { outputs, exportNames: alias === undefined ? [] : [alias] };
}

describe('dry-run export index', () => {
  const previous = { outputs: { Item: 'from-producer', shared: 'from-producer' }, exportNames: ['shared'] };
  const template = {
    Resources: {},
    Outputs: { Item: { Value: { 'Fn::ImportValue': 'Data' }, Export: { Name: 'shared' } } },
  };

  it('shares a read-only scan across the guard and the preview, refreshing it for each run', async () => {
    const { engine, stackName, messages, producer, lookup, patch, read, list } = setup(true, previous);
    const { stateBackend, exportIndexStore } = engine;
    for (const value of ['from-producer', 'updated']) {
      producer.outputs.Data = value;
      messages.length = 0;
      read.mockClear();
      list.mockClear();
      await engine.deploy(stackName, structuredClone(template));
      expect(lookup).not.toHaveBeenCalled();
      expect(patch).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledOnce();
      expect(read.mock.calls.filter(([key]) => key === 'Producer')).toHaveLength(1);
      expect(messages.join('\n')).toContain(value === 'updated' ? '0 added, 2 changed, 0 removed' : unchanged);
      expect(engine.stateBackend).toBe(stateBackend);
      expect(engine.exportIndexStore).toBe(exportIndexStore);
    }
    vi.spyOn(engine.lockManager, 'acquireLockWithRetry').mockRejectedValueOnce(new Error('busy'));
    await expect(engine.deploy(stackName, structuredClone(template))).rejects.toThrow('busy');
    expect(engine.stateBackend).toBe(stateBackend);
    expect(engine.exportIndexStore).toBe(exportIndexStore);
  });

  it.each(['apply', 'nested'])('retains the ordinary lookup for %s', async (mode) => {
    const nested = mode === 'nested';
    const { engine, stackName, lookup } = setup(nested, previous, nested ? { onOutputsPlanned: vi.fn() } : {});
    await engine.deploy(stackName, structuredClone(template));
    expect(lookup).toHaveBeenCalledWith('Data');
  });
});

type Bag = { outputs: Record<string, string>; names: string[] };

function delta(before: Bag, after: Bag): Set<string> {
  const rows = new Set<string>();
  for (const key of Object.keys(after.outputs)) {
    if (!(key in before.outputs)) rows.add(`added ${key}`);
    else if (before.outputs[key] !== after.outputs[key]) rows.add(`changed ${key}`);
  }
  for (const key of Object.keys(before.outputs)) if (!(key in after.outputs)) rows.add(`removed ${key}`);
  for (const name of after.names) if (!before.names.includes(name)) rows.add(`export+ ${name}`);
  for (const name of before.names) if (!after.names.includes(name)) rows.add(`export- ${name}`);
  return rows;
}

const tally = (rows: Iterable<string>) => {
  const kinds = [...rows].map((row) => row.split(' ')[0]);
  return ['added', 'changed', 'removed', 'export+', 'export-'].map((kind) => kinds.filter((k) => k === kind).length);
};

// Property twin of specs/tla/output-preview/CdkdOutputPreview.tla:
// NoFalseClean, NoSpeculation and KnownChanges.
describe('output preview properties', () => {
  const alias = 'OutputPreview-shared';
  const sources = ['known', 'import', 'stackOutput', 'skippedName', 'pendingName', 'pendingBoth'] as const;
  const siblings = ['same', 'added', 'changed', 'removed', 'exported', 'unexported', 'aliasChanged', 'exportedOwn', 'exportedStored', 'unexportedOwn'] as const;
  const scenarios = sources.flatMap((source) =>
    ['absent', 'same', 'renamed'].flatMap((prior) =>
      [alias, 'Fresh', 'New', 'none'].flatMap((wanted) =>
        [false, true].flatMap((different) =>
          siblings.map((sibling) => ({ source, prior, wanted, different, sibling }))
        )
      )
    )
  ).filter(({ source, wanted }) => wanted !== 'none' || !['skippedName', 'pendingName', 'pendingBoth'].includes(source));

  it.each(scenarios)('$source $prior → $wanted different=$different sibling=$sibling', async ({
    source, prior, wanted, different, sibling,
  }) => {
    const valueKnown = ['known', 'skippedName', 'pendingName'].includes(source);
    const nameKnown = ['known', 'import', 'stackOutput'].includes(source);
    const otherAlias = sibling === 'exportedOwn' || sibling === 'unexportedOwn' ? 'Other' : 'OtherAlias';
    const before: Bag = { outputs: {}, names: [] };
    if (prior !== 'absent') {
      before.outputs[prior === 'same' ? 'New' : 'Old'] = different ? 'old' : 'ready';
      before.outputs[alias] = different ? 'old' : 'ready';
      before.names.push(alias);
    }
    if (sibling !== 'added') before.outputs.Other = 'other';
    if (['unexported', 'aliasChanged', 'unexportedOwn'].includes(sibling)) {
      before.outputs[otherAlias] = 'other';
      before.names.push(otherAlias);
    }
    if (sibling === 'exportedStored') before.outputs[otherAlias] = 'other';
    const producerRead = { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Data' } };
    const value = source === 'import' ? { 'Fn::ImportValue': 'Data' } : valueKnown ? 'ready' : producerRead;
    const name = source === 'skippedName'
      ? { 'Fn::Sub': `{{resolve:secretsmanager:missing:SecretString:${wanted}}}` }
      : nameKnown
        ? { 'Fn::Sub': wanted === alias ? '${AWS::StackName}-shared' : wanted }
        : { 'Fn::Join': ['', [producerRead, wanted]] };
    const other = sibling === 'changed' || sibling === 'aliasChanged' ? 'edited' : 'other';
    const otherExported = ['exported', 'aliasChanged', 'exportedOwn', 'exportedStored'].includes(sibling);
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        New: {
          Value: value,
          ...(wanted !== 'none' && { Export: { Name: name as unknown as string } }),
        },
        ...(sibling !== 'removed' && {
          Other: { Value: other, ...(otherExported && { Export: { Name: otherAlias } }) },
        }),
      },
    };
    const { messages } = await run(true, {
      outputs: before.outputs,
      exportNames: before.names,
      ...(source === 'skippedName' && { skippedOutputs: { New: skippedOutputDigest(template, 'New') } }),
    }, template, { inRunStacks: new Set([inRunStackKey('Producer', 'us-east-1')]) });
    const counts = /Output keys .*?: (\d+) added, (\d+) changed, (\d+) removed\. Exports: (\d+) added, (\d+) removed/.exec(messages);
    const shown = counts ? counts.slice(1).map(Number) : [0, 0, 0, 0, 0];
    expect(Boolean(counts)).toBe(messages.includes('Output keys'));

    // Every bag the deploy can end with: an unknown name can be any name, and a secret that an
    // unresolved output reads can make the deploy refuse an alias.
    const values = valueKnown ? ['ready'] : ['ready', 'old', 'third'];
    const names = !nameKnown
      ? [alias, 'Fresh', 'New', 'Old', ...(sibling === 'removed' ? ['Other'] : []), ...(otherAlias === 'Other' ? [] : [otherAlias]), undefined]
      : wanted === 'none' ? [undefined] : source === 'known' ? [wanted] : [wanted, undefined];
    const refusals = otherExported && source !== 'known' ? [false, true] : [false];
    const ends = values.flatMap((itemValue) => names.flatMap((itemName) => refusals.flatMap((refused) =>
      [true, false].map((itemLast) => {
        const end: Bag = { outputs: { New: itemValue }, names: [] };
        const publish = (key: string, text: string) => { end.outputs[key] = text; end.names.push(key); };
        if (sibling !== 'removed') end.outputs.Other = other;
        if (itemName !== undefined && !itemLast) publish(itemName, itemValue);
        if (otherExported && !refused) publish(otherAlias, other);
        if (itemName !== undefined && itemLast) publish(itemName, itemValue);
        return delta(before, end);
      })
    )));
    // The unresolved output itself is never counted.
    const certain = [...ends[0]!].filter((row) =>
      ends.every((end) => end.has(row)) &&
      (source === 'known' || !/^(added|changed) New$/.test(row))
    );
    const expected = tally(certain);
    expect(shown).toEqual(expected);
    expect(Boolean(counts)).toBe(expected.some((count) => count !== 0));
    expect(messages.includes('could not be resolved')).toBe(source !== 'known');
    expect(messages.includes('Partial counts')).toBe(source !== 'known' && Boolean(counts));
    expect(messages.includes(unchanged)).toBe(source === 'known' && counts === null);
    expect(messages).not.toContain('edited');
  });
});

describe('a deploy with unchanged resources compares the outputs it would publish', () => {
  for (const before of variants) {
    for (const after of variants) {
      it(`${JSON.stringify(before)} → ${JSON.stringify(after)}`, async () => {
        const previous = published(before);
        const next = published(after);
        const template = {
          Resources: {},
          ...(after.value !== undefined && {
            Outputs: { Item: { Value: after.value, ...(after.alias && { Export: { Name: after.alias } }) } },
          }),
        };
        const keys = new Set([...Object.keys(previous.outputs), ...Object.keys(next.outputs)]);
        let added = 0;
        let removed = 0;
        let changed = 0;
        for (const key of keys) {
          if (!(key in previous.outputs)) added++;
          else if (!(key in next.outputs)) removed++;
          else if (previous.outputs[key] !== next.outputs[key]) changed++;
        }
        const exportsAdded = Number(after.alias !== undefined && before.alias !== after.alias);
        const exportsRemoved = Number(before.alias !== undefined && before.alias !== after.alias);
        const preview = await run(true, previous, template);
        const applied = await run(false, previous, template);
        for (const { messages } of [preview, applied]) {
          if (before === after) {
            expect(messages).toContain(unchanged);
          } else {
            expect(messages).not.toContain(unchanged);
            expect(messages).toContain(`${added} added, ${changed} changed, ${removed} removed`);
            expect(messages).toContain(`Exports: ${exportsAdded} added, ${exportsRemoved} removed`);
          }
        }
        if (before !== after) expect(applied.saved).toMatchObject(next);
        expect(applied.result.outputs).toEqual(after.value === undefined ? {} : { Item: after.value });
      });
    }
  }

  it('removes a conditionally hidden value and never prints the stored text', async () => {
    const { messages } = await run(true, { outputs: { Segment: '10.122.1.0/24' }, exportNames: [] }, {
      Resources: {},
      Conditions: { Show: { 'Fn::Equals': ['no', 'yes'] } },
      Outputs: { Segment: { Condition: 'Show', Value: '10.122.1.0/24' } },
    }, { strictGetAtt: true });
    expect(messages).toContain('0 added, 0 changed, 1 removed');
    expect(messages).not.toContain('10.122.1.0/24');
  });

  it('counts only the resolved output when another fails, even with strict GetAtt', async () => {
    const { messages } = await run(true, { outputs: { Old: 'carried' }, exportNames: [] }, {
      Resources: {},
      Outputs: { Old: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } }, New: { Value: 'fresh' } },
    }, { strictGetAtt: true });
    expect(messages).toContain('Partial counts, without the unresolved outputs. Output keys (including export aliases): 1 added, 0 changed, 0 removed.');
    expect(messages).toContain('could not be resolved');
    expect(messages).not.toContain('carried');
  });

  it('reports what a real partial deploy actually persisted', async () => {
    const { messages, saved } = await run(false, { outputs: { Old: 'carried' }, exportNames: [] }, {
      Resources: {},
      Outputs: { Old: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } }, New: { Value: 'fresh' } },
    });
    expect(saved?.outputs).toEqual({ Old: 'carried', New: 'fresh' });
    expect(messages).toContain('1 added, 0 changed, 0 removed');
    expect(messages).toContain('could not be resolved');
  });

  it('compares a NoEcho output as masked and keeps secret references as text', async () => {
    const token = '{{resolve:secretsmanager:preview}}';
    const { messages } = await run(true, { outputs: { Masked: '***', Secret: token }, exportNames: [] }, {
      Resources: {},
      Parameters: { Pin: { Type: 'String', NoEcho: true } },
      Outputs: { Masked: { Value: { Ref: 'Pin' } }, Secret: { Value: token } },
    }, { parameters: { Pin: 'hidden-value' } });
    expect(messages).toContain(unchanged);
    expect(messages).not.toContain('hidden-value');
  });

  it('treats backfilling an absent export set as an unchanged deploy', async () => {
    const { messages } = await run(true, { outputs: { Item: 'a' } }, {
      Resources: {},
      Outputs: { Item: { Value: 'a' } },
    });
    expect(messages).toContain(unchanged);
  });

  for (const hidden of [true, false]) {
    for (const recorded of [true, false]) {
      it(`reserves a failed output name unless suppressed (hidden=${hidden}, stored=${recorded})`, async () => {
        const template: CloudFormationTemplate = {
          Resources: {},
          Conditions: { Show: { 'Fn::Equals': [hidden ? 'no' : 'yes', 'yes'] } },
          Outputs: {
            Other: { Value: 'shared', Export: { Name: 'Key' } },
            Key: { Condition: 'Show', Value: '{{resolve:secretsmanager:preview}}' },
          },
        };
        const previous = {
          outputs: { Other: 'shared', ...(recorded && { Key: 'old' }) },
          exportNames: [],
          skippedOutputs: { Key: skippedOutputDigest(template, 'Key') },
        };
        const { messages } = await run(true, previous, template);
        if (!hidden) {
          expect(messages).toContain('could not be resolved');
          expect(messages).not.toContain('Output keys');
          expect(messages).not.toContain(unchanged);
        } else {
          expect(messages).toContain(recorded ? '0 added, 1 changed, 0 removed' : '1 added, 0 changed, 0 removed');
          expect(messages).toContain('Exports: 1 added');
        }
      });
    }
  }

  for (const dryRun of [true, false]) {
    it(`counts only a new alias when filling an absent export set (dryRun=${dryRun})`, async () => {
      const { messages, saved } = await run(dryRun, { outputs: { Item: 'same', Local: 'local' } }, {
        Resources: {},
        Outputs: { Item: { Value: 'same', Export: { Name: 'NewAlias' } }, Local: { Value: 'local' } },
      });
      expect(messages).toContain('1 added, 0 changed, 0 removed. Exports: 1 added, 0 removed');
      if (!dryRun) expect(saved?.exportNames).toEqual(['NewAlias']);
    });
  }

  for (const read of [
    { 'Fn::ImportValue': 'Data' },
    { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Data' } },
  ]) {
    for (const sameRun of [true, false]) {
      it(`checks the source region of ${JSON.stringify(read)} (sameRun=${sameRun})`, async () => {
        const inRunStacks = new Set([inRunStackKey('Producer', sameRun ? 'us-east-1' : 'us-west-2')]);
        const previous = { outputs: { Read: 'from-producer', Again: 'from-producer', Local: 'a' }, exportNames: [] };
        const outputs = { Read: { Value: read }, Again: { Value: read }, Local: { Value: 'a' } };
        const { messages } = await run(true, previous, { Resources: {}, Outputs: outputs }, { inRunStacks });
        if (sameRun) {
          expect(messages).toContain('could not be resolved');
          expect(messages).not.toContain('Output keys');
          const changed = await run(true, previous, {
            Resources: {}, Outputs: { ...outputs, Local: { Value: 'b' } },
          }, { inRunStacks });
          expect(changed.messages).toContain('0 added, 1 changed, 0 removed. Exports: 0 added, 0 removed');
          expect(changed.messages).toContain('could not be resolved');
        } else {
          expect(messages).toContain(unchanged);
        }
        expect(messages).not.toContain('from-producer');
      });
    }
  }

  for (const prior of [true, false]) {
    it(`re-evaluates a skipped Fn::If on a newly selected literal (prior=${prior})`, async () => {
      const template: CloudFormationTemplate = {
        Resources: {},
        Parameters: { Mode: { Type: 'String' } },
        Conditions: { Literal: { 'Fn::Equals': [{ Ref: 'Mode' }, 'literal'] } },
        Outputs: { Item: { Value: { 'Fn::If': ['Literal', 'now', '{{resolve:secretsmanager:missing}}'] } } },
      };
      const previous: Parameters<typeof run>[1] = {
        outputs: prior ? { Item: 'old' } : {}, exportNames: [],
        skippedOutputs: { Item: skippedOutputDigest(template, 'Item') },
      };
      const skipped = await run(true, previous, template, { parameters: { Mode: 'reference' } });
      expect(skipped.messages).toContain('could not be resolved');
      expect(skipped.messages).not.toContain('Output keys');
      const selected = await run(true, previous, template, { parameters: { Mode: 'literal' } });
      expect(selected.messages).toContain(prior ? '0 added, 1 changed, 0 removed' : '1 added, 0 changed, 0 removed');
      expect(selected.messages).not.toContain('could not be resolved');
    });
  }

  const token = '{{resolve:secretsmanager:db:SecretString:username}}';
  for (const name of ['admin-user', { 'Fn::Join': ['-', [token, 'user']] }]) {
    it(`does not invent an export when the name depends on a secret: ${JSON.stringify(name)}`, async () => {
      const { messages } = await run(true, { outputs: { Item: token }, exportNames: [] }, {
        Resources: {}, Outputs: { Item: { Value: token, Export: { Name: name as string } } },
      });
      expect(messages).toContain('could not be resolved');
      expect(messages).not.toContain('Output keys');
      expect(messages).not.toContain(token);
    });
  }

  it('checks literal aliases against the entire pass and preserves known ones', async () => {
    const previous = { outputs: { Source: token, Local: 'a', Known: 'a' }, exportNames: ['Known'] };
    const template = {
      Resources: {},
      Outputs: { Local: { Value: 'a', Export: { Name: 'Known' } }, Source: { Value: token } },
    };
    expect((await run(true, previous, template)).messages).toContain(unchanged);
    const { messages } = await run(true, previous, {
      Resources: {}, Outputs: { New: { Value: 'b', Export: { Name: 'Unknown' } }, ...template.Outputs },
    });
    expect(messages).toContain('1 added, 0 changed, 0 removed. Exports: 0 added, 0 removed');
    expect(messages).toContain('could not be resolved');
  });

  it('counts no export, of any spelling, that a sibling secret could refuse', async () => {
    const { messages } = await run(true, { outputs: { Source: token, Local: 'a' }, exportNames: [] }, {
      Resources: {},
      Outputs: {
        Source: { Value: token },
        Local: { Value: 'b', Export: { Name: 'Literal' } },
        Third: { Value: 'c', Export: { Name: { 'Fn::Sub': '${AWS::StackName}-shared' } as unknown as string } },
      },
    });
    expect(messages).toContain('1 added, 1 changed, 0 removed. Exports: 0 added, 0 removed');
    expect(messages).toContain('could not be resolved');
  });

  it('keeps full counts when the only new literal name is refused anyway', async () => {
    const { messages } = await run(true, {
      outputs: { Source: token, Local: 'a', Keep: 'a', Refused: 'r' }, exportNames: ['Keep'],
    }, {
      Resources: {},
      Parameters: { Pin: { Type: 'String', NoEcho: true } },
      Outputs: {
        Source: { Value: token },
        Local: { Value: 'b', Export: { Name: 'Keep' } },
        Refused: { Value: 'r', Export: { Name: 'x-hunter22' } },
      },
    }, { parameters: { Pin: 'hunter22' } });
    expect(messages).toContain('No resource changes. Output keys (including export aliases): 0 added, 2 changed, 0 removed');
    expect(messages).not.toContain('could not be resolved');
  });

  it('counts an ended self-export although an unresolved output asks for that name', async () => {
    const { messages } = await run(true, { outputs: { Local: 'a' }, exportNames: ['Local'] }, {
      Resources: {},
      Outputs: {
        Local: { Value: 'a' },
        Pending: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] }, Export: { Name: 'Local' } },
      },
    });
    expect(messages).toContain('0 added, 0 changed, 0 removed. Exports: 0 added, 1 removed');
  });

  it.each([token, '***'])('does not count a value leaving %s beside an unresolved output', async (stored) => {
    const { messages } = await run(true, { outputs: { Local: stored, Plain: 'a' }, exportNames: [] }, {
      Resources: {},
      Outputs: {
        Local: { Value: 'admin' },
        Plain: { Value: 'b' },
        Pending: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } },
      },
    });
    expect(messages).toContain('0 added, 1 changed, 0 removed');
  });

  it('withholds counts for an uncertain old alias even beside a removal', async () => {
    const { messages } = await run(true, {
      outputs: { Item: 'a', PriorAlias: 'a', Local: 'b' }, exportNames: ['PriorAlias'],
    }, {
      Resources: {},
      Outputs: { Item: { Value: 'a', Export: { Name: { 'Fn::Sub': token } as unknown as string } } },
    });
    expect(messages).not.toContain('Output keys');
    expect(messages).toContain('could not be resolved');
  });

  it('preserves a skipped output even when a transformation masks the reference', async () => {
    const template = { Resources: {}, Outputs: { Item: { Value: { 'Fn::Base64': token } } } };
    const { messages } = await run(true, {
      outputs: { Item: 'old' }, exportNames: [],
      skippedOutputs: { Item: skippedOutputDigest(template, 'Item') },
    }, template);
    expect(messages).toContain('could not be resolved');
    expect(messages).not.toContain('Output keys');
  });

  it('leaves the nested planner in charge of its own verdict', async () => {
    const onOutputsPlanned = vi.fn();
    const { messages } = await run(true, { outputs: { Prior: 'old' }, exportNames: [] }, {
      Resources: {},
      Outputs: { New: { Value: 'fresh' } },
    }, { onOutputsPlanned });
    expect(onOutputsPlanned).toHaveBeenCalledOnce();
    expect(messages).not.toContain('Output keys');
    expect(messages).not.toContain(unchanged);
  });

  it('reads the import producer without patching the index or exposing the value', async () => {
    const { messages, read, list } = await run(true, { outputs: { Item: 'before' }, exportNames: [] }, {
      Resources: {},
      Outputs: {
        Item: { Value: { 'Fn::ImportValue': 'Data' } },
        Other: { Value: { 'Fn::ImportValue': 'Data' } },
      },
    });
    expect(read).toHaveBeenCalledWith('Producer', 'us-east-1', { readOnly: true });
    expect(list).toHaveBeenCalledOnce();
    expect(read.mock.calls.filter(([key]) => key === 'Producer')).toHaveLength(1);
    expect(messages).toContain('1 added, 1 changed, 0 removed');
    expect(messages).not.toContain('from-producer');
  });

  it('keeps a stored output written with untrimmed parameters', async () => {
    const { messages } = await run(true, { outputs: { Item: ' original ' }, exportNames: [] }, {
      Resources: {},
      Parameters: { Input: { Type: 'String' } },
      Outputs: { Item: { Value: { Ref: 'Input' } } },
    }, { parameters: { Input: ' original ' } });
    expect(messages).toContain(unchanged);
  });
});
