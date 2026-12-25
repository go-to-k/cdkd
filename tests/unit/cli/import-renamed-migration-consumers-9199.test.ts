/**
 * go-to-k/cdkd#9199: `cdkd import <name> --migrate-from-cloudformation <cfn-name>` under another
 * name leaves each consumer's read recorded under the CloudFormation name, so the destroy scan
 * (which matches by producer name) does not refuse a destroy of the new record. The import warns,
 * naming each consumer. Generated over entry kind x recorded source name x region spelling, and
 * checked against the scan the warning stands in for: an entry the warning names is one the
 * scan matches for the CloudFormation-named record, and misses for the new one.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const { warnConsumersOfRenamedMigration, namesMigratedCfnStack } = await import(
  '../../../src/cli/commands/import/renamed-migration-consumers.js'
);
const { scanActiveConsumers } = await import('../../../src/state/active-import-consumers.js');

const CFN = 'OldProd';
const NEW = 'NewProd';
const REGION = 'us-east-1';

const SOURCES: Record<string, { name: string; matches: boolean }> = {
  cfnStack: { name: CFN, matches: true },
  cfnChild: { name: `${CFN}~Inner`, matches: true },
  cfnGrandchild: { name: `${CFN}~Inner~Deeper`, matches: true },
  cfnNamePrefix: { name: `${CFN}Other`, matches: false },
  cfnNameHyphen: { name: `${CFN}-Inner`, matches: false },
  newName: { name: NEW, matches: false },
  unrelated: { name: 'Elsewhere', matches: false },
};
const REGIONS: Record<string, { region: string; matches: boolean }> = {
  same: { region: REGION, matches: true },
  upperCase: { region: 'US-EAST-1', matches: true },
  other: { region: 'eu-west-1', matches: false },
};
const KINDS = ['imports', 'outputReads'] as const;

function consumer(kind: (typeof KINDS)[number], sourceStack: string, sourceRegion: string): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'Cons',
    region: REGION,
    resources: {
      P: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: {}, dependencies: [] },
    },
    outputs: {},
    lastModified: 0,
    ...(kind === 'imports'
      ? { imports: [{ sourceStack, sourceRegion, exportName: 'X' }] }
      : { outputReads: [{ sourceStack, sourceRegion, outputName: 'X' }] }),
  };
}

function backend(records: Record<string, StackState | Error>, list?: () => Promise<never>) {
  const listStacks = vi.fn(
    list ??
      (async () => Object.keys(records).map((stackName) => ({ stackName, region: REGION })))
  );
  const getState = vi.fn(async (stackName: string) => {
    const record = records[stackName];
    if (record instanceof Error) throw record;
    return record === undefined ? null : { state: record, etag: '"e"' };
  });
  return { listStacks, getState } as never as {
    listStacks: typeof listStacks;
    getState: typeof getState;
  };
}

async function warningsFor(
  records: Record<string, StackState | Error>,
  stackName = NEW,
  list?: () => Promise<never>
): Promise<{ warnings: string[]; listed: number }> {
  const warn = vi.fn();
  const stateBackend = backend(records, list);
  await warnConsumersOfRenamedMigration({
    stateBackend: stateBackend as never,
    cfnStackName: CFN,
    stackName,
    region: REGION,
    baseRegion: REGION,
    logger: { warn },
  });
  return {
    warnings: warn.mock.calls.map((c) => String(c[0])),
    listed: stateBackend.listStacks.mock.calls.length,
  };
}

describe('warnConsumersOfRenamedMigration (#9199)', () => {
  const cases = KINDS.flatMap((kind) =>
    Object.entries(SOURCES).flatMap(([sourceName, source]) =>
      Object.entries(REGIONS).map(([regionName, region]) => ({
        label: `${kind} / ${sourceName} / ${regionName}`,
        kind,
        source: source.name,
        region: region.region,
        warns: source.matches && region.matches,
      }))
    )
  );

  it('covers both verdicts', () => {
    expect(cases.filter((c) => c.warns).length).toBeGreaterThanOrEqual(10);
    expect(cases.filter((c) => !c.warns).length).toBeGreaterThanOrEqual(20);
  });

  it.each(cases)('$label', async ({ kind, source, region, warns }) => {
    const { warnings } = await warningsFor({ Cons: consumer(kind, source, region) });
    expect(namesMigratedCfnStack(source, region, CFN, REGION)).toBe(warns);
    if (warns && kind === 'imports') {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`import its exports under the CloudFormation stack name ${CFN}`);
      expect(warnings[0]).toContain('  - Cons: cdkd deploy Cons');
      expect(warnings[0]).toContain('cdkd destroy NewProd');
    } else if (warns) {
      // An output read never makes a destroy refuse: the warning claims no refusal for it.
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`read the outputs of CloudFormation stack ${CFN}`);
      expect(warnings[0]).toContain('  - Cons: cdkd deploy Cons');
      expect(warnings[0]).not.toContain('cdkd destroy');
    } else {
      expect(warnings).toEqual([]);
    }
  });

  it.each(Object.entries(SOURCES).filter(([, s]) => s.name === CFN || s.name.startsWith(`${CFN}~`)))(
    'the destroy scan matches a %s import for the CloudFormation name and misses it for the new one',
    async (_name, { name }) => {
      const stateBackend = backend({ Cons: consumer('imports', name, REGION) });
      const ctx = { stateBackend: stateBackend as never, baseRegion: REGION };
      const onUnreadable = vi.fn();
      expect(await scanActiveConsumers(name, REGION, ctx, onUnreadable)).toHaveLength(1);
      const renamed = name === CFN ? NEW : name.replace(CFN, NEW);
      expect(await scanActiveConsumers(renamed, REGION, ctx, onUnreadable)).toEqual([]);
      expect(onUnreadable).not.toHaveBeenCalled();
    }
  );

  it('reads nothing when the migration keeps the CloudFormation name', async () => {
    const { warnings, listed } = await warningsFor(
      { Cons: consumer('imports', CFN, REGION) },
      CFN
    );
    expect(warnings).toEqual([]);
    expect(listed).toBe(0);
  });

  it('names every consumer once, sorted, by the top-level stack the user deploys', async () => {
    const { warnings } = await warningsFor({
      Zed: { ...consumer('imports', CFN, REGION), stackName: 'Zed' },
      Alpha: {
        ...consumer('imports', `${CFN}~Inner`, REGION),
        outputReads: [{ sourceStack: CFN, sourceRegion: REGION, outputName: 'Y' }],
        stackName: 'Alpha',
      },
      'Zed~Nested': { ...consumer('imports', CFN, REGION), stackName: 'Zed~Nested' },
      'Reader~Nested': { ...consumer('outputReads', CFN, REGION), stackName: 'Reader~Nested' },
      Clean: { ...consumer('imports', 'Elsewhere', REGION), stackName: 'Clean' },
    });
    expect(warnings).toHaveLength(2);
    const lines = (w: string) => w.split('\n').filter((l) => l.startsWith('  - '));
    expect(lines(warnings[0]!)).toEqual(['  - Alpha: cdkd deploy Alpha', '  - Zed: cdkd deploy Zed']);
    expect(lines(warnings[1]!)).toEqual(['  - Reader: cdkd deploy Reader']);
  });

  it('reads a record listed without a region in the base region, and names another region', async () => {
    const getState = vi.fn(async (stackName: string, region: string) => ({
      state: { ...consumer('imports', CFN, REGION), stackName, region },
      etag: '"e"',
    }));
    const warn = vi.fn();
    await warnConsumersOfRenamedMigration({
      stateBackend: {
        listStacks: async () => [{ stackName: 'Legacy' }, { stackName: 'Far', region: 'eu-west-1' }],
        getState,
      } as never,
      cfnStackName: CFN,
      stackName: NEW,
      region: REGION,
      baseRegion: 'ap-northeast-1',
      logger: { warn },
    });
    expect(getState).toHaveBeenCalledWith('Legacy', 'ap-northeast-1', { readOnly: true });
    expect(getState).toHaveBeenCalledWith('Far', 'eu-west-1', { readOnly: true });
    const lines = String(warn.mock.calls[0]?.[0]).split('\n').filter((l) => l.startsWith('  - '));
    expect(lines).toEqual([
      '  - Far (eu-west-1): cdkd deploy Far',
      '  - Legacy (ap-northeast-1): cdkd deploy Legacy',
    ]);
  });

  it('warns about a record it could not read, and still names the readable consumers', async () => {
    const { warnings } = await warningsFor({
      Cons: consumer('imports', CFN, REGION),
      Broken: new Error('AccessDenied'),
    });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('  - Cons: cdkd deploy Cons');
    expect(warnings[1]).toContain('Could not read the state of Broken (us-east-1)');
  });

  it('warns, never throws, when the stacks cannot be listed', async () => {
    const failure = new Error('secret-bearing message');
    failure.name = 'AccessDenied';
    const { warnings } = await warningsFor({}, NEW, async () => {
      throw failure;
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Could not list the cdkd stacks');
    expect(warnings[0]).toContain('(AccessDenied)');
    expect(warnings[0]).not.toContain('secret-bearing message');
  });

  it('ignores malformed entries', async () => {
    const record = {
      ...consumer('imports', CFN, REGION),
      imports: [null, { sourceStack: 5, sourceRegion: REGION }, { sourceStack: CFN }],
    } as unknown as StackState;
    const { warnings } = await warningsFor({ Cons: record });
    expect(warnings).toEqual([]);
  });
});
