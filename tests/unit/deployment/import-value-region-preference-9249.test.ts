import { describe, expect, it, vi } from 'vite-plus/test';

/**
 * #9249: CloudFormation scopes an export to its region, so `Fn::ImportValue` binds the consumer
 * region's producer whatever its stack name, and whichever producer the one exports index kept.
 * Generated over (in-region producer) x (other-region producer) x (index miss / in-region hit /
 * other-region hit), through each route that resolves an export name: the deploy resolver and
 * `cdkd local --from-state`.
 */

const mocks = vi.hoisted(() => ({
  listStacksMock: vi.fn(),
  getStateMock: vi.fn(),
  lookupMock: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    verifyBucketExists: vi.fn(async () => undefined),
    listStacks: mocks.listStacksMock,
    getState: mocks.getStateMock,
  })),
}));

vi.mock('../../../src/state/export-index-store.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ExportIndexStore: vi.fn(() => ({ lookup: mocks.lookupMock })),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  AwsClients: vi.fn(() => ({ s3: {}, destroy: vi.fn() })),
}));

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-function-resolver.js';
import { buildCrossStackResolver } from '../../../src/cli/commands/local-state-loader.js';
import type { ExportIndexStore } from '../../../src/state/export-index-store.js';
import { lookupExportForRegion } from '../../../src/state/export-index-region.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const HOME = 'us-east-1';
const AWAY = 'eu-west-1';
const EXPORT = 'VpcId';
const CONSUMER = 'Consumer';

type InRegion = 'none' | 'Net' | 'UsNet' | typeof CONSUMER;
type Away = 'none' | 'Net';
type Entry = 'miss' | 'home' | 'away';

interface Case {
  inRegion: InRegion;
  away: Away;
  entry: Entry;
}

const cases: Case[] = [];
for (const inRegion of ['none', 'Net', 'UsNet', CONSUMER] as InRegion[]) {
  for (const away of ['none', 'Net'] as Away[]) {
    for (const entry of ['miss', 'home', 'away'] as Entry[]) {
      if (entry === 'home' && inRegion === 'none') continue;
      if (entry === 'away' && away === 'none') continue;
      cases.push({ inRegion, away, entry });
    }
  }
}

function records(c: Case): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (c.inRegion !== 'none') out.set(`${c.inRegion}@${HOME}`, { [EXPORT]: 'home-vpc' });
  if (c.away !== 'none') out.set(`${c.away}@${AWAY}`, { [EXPORT]: 'away-vpc' });
  out.set(`Unrelated@${HOME}`, { Other: 'x' });
  return out;
}

function indexEntry(c: Case): { value: string; producerStack: string; producerRegion: string } | undefined {
  if (c.entry === 'home') return { value: 'home-vpc', producerStack: c.inRegion, producerRegion: HOME };
  if (c.entry === 'away') return { value: 'away-vpc', producerStack: c.away, producerRegion: AWAY };
  return undefined;
}

function prime(c: Case): void {
  const recs = records(c);
  mocks.listStacksMock.mockImplementation(async () =>
    [...recs.keys()].map((key) => {
      const [stackName, region] = key.split('@');
      return { stackName, region };
    })
  );
  mocks.getStateMock.mockImplementation(async (stackName: string, region: string) => {
    const outputs = recs.get(`${stackName}@${region}`);
    if (!outputs) return null;
    return {
      state: {
        version: 13,
        stackName,
        region,
        resources: {},
        outputs,
        exportNames: Object.keys(outputs),
        lastModified: 1,
      },
      etag: 'e',
    };
  });
  mocks.lookupMock.mockImplementation(async () => indexEntry(c));
}

const label = (c: Case): string => `in-region=${c.inRegion} away=${c.away} index=${c.entry}`;

describe('Fn::ImportValue binds the consumer region producer of any stack name (#9249)', () => {
  it('covers the class: an other-region index hit beside a differently named home producer', () => {
    expect(cases.filter((c) => c.entry === 'away' && c.inRegion === 'UsNet').length).toBeGreaterThan(0);
    expect(cases.length).toBe(18);
  });

  describe('deploy resolver', () => {
    const expected = (c: Case): string | undefined =>
      c.inRegion === 'Net' || c.inRegion === 'UsNet'
        ? 'home-vpc'
        : c.away !== 'none'
          ? 'away-vpc'
          : undefined;

    for (const c of cases.filter((one) => expected(one) !== undefined)) {
      it(label(c), async () => {
        prime(c);
        const resolver = new IntrinsicFunctionResolver(HOME, { cfnFallback: false });
        const context: ResolverContext = {
          template: { Resources: {} },
          resources: {},
          stackName: CONSUMER,
          stateBackend: { listStacks: mocks.listStacksMock, getState: mocks.getStateMock } as unknown as S3StateBackend,
          exportIndex: {
            lookup: mocks.lookupMock,
            loadCount: 1,
            patchEntry: vi.fn(async () => true),
          } as unknown as ExportIndexStore,
          recordedImports: [],
        };
        const value = await resolver.resolve({ 'Fn::ImportValue': EXPORT }, context);
        expect(value).toBe(expected(c));
        const region = value === 'home-vpc' ? HOME : AWAY;
        expect(context.recordedImports?.map((e) => e.sourceRegion)).toEqual([region]);
      });
    }
  });

  describe('cdkd local --from-state', () => {
    // No consumer stack to skip here, and the index-miss scan reads this region only.
    const expected = (c: Case): string | undefined =>
      c.inRegion !== 'none' ? 'home-vpc' : c.entry === 'away' ? 'away-vpc' : undefined;

    for (const c of cases) {
      it(label(c), async () => {
        prime(c);
        const built = await buildCrossStackResolver(HOME, { statePrefix: 'cdkd' });
        if (!built) throw new Error('expected resolver build to succeed');
        try {
          expect(await built.resolver.resolveImport(EXPORT)).toBe(expected(c));
        } finally {
          built.dispose();
        }
      });
    }
  });

  describe('around the generated space', () => {
    const stateOf = (stackName: string, region: string, outputs: Record<string, unknown>, declared = true) => ({
      state: {
        version: 13,
        stackName,
        region,
        resources: {},
        outputs,
        ...(declared && { exportNames: Object.keys(outputs) }),
        lastModified: 1,
      },
      etag: 'e',
    });
    const awayEntry = { value: 'away-vpc', producerStack: 'Net', producerRegion: AWAY };

    function resolverContext(
      records: Map<string, ReturnType<typeof stateOf> | Error>,
      entry: typeof awayEntry | null = awayEntry
    ) {
      const listStacks = vi.fn(async () =>
        [...records.keys()].map((key) => {
          const [stackName, region] = key.split('@');
          return { stackName, region: region === '' ? undefined : region };
        })
      );
      const getState = vi.fn(async (stackName: string, region: string) => {
        const got = records.get(`${stackName}@${region}`) ?? records.get(`${stackName}@`);
        if (got instanceof Error) throw got;
        return got ?? null;
      });
      const context: ResolverContext = {
        template: { Resources: {} },
        resources: {},
        stackName: CONSUMER,
        stateBackend: { listStacks, getState } as unknown as S3StateBackend,
        exportIndex: {
          lookup: vi.fn(async () => entry ?? undefined),
          loadCount: 1,
          patchEntry: vi.fn(async () => true),
        } as unknown as ExportIndexStore,
        recordedImports: [],
      };
      return { context, listStacks, getState };
    }

    it("a CloudFormation export of this region outranks another region's cdkd export, on an index hit and on the scan", async () => {
      for (const indexed of [true, false]) {
        const records = new Map([[`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })]]);
        const { context } = resolverContext(records, indexed ? awayEntry : null);
        const resolver = new IntrinsicFunctionResolver(HOME);
        const cfn = vi
          .spyOn(resolver.cfnFallbackCache, 'lookupCfnExport')
          .mockResolvedValue({ value: 'cfn-vpc' });
        expect(await resolver.resolve({ 'Fn::ImportValue': EXPORT }, context)).toBe('cfn-vpc');
        expect(cfn).toHaveBeenCalledTimes(1);
      }
    });

    it('a same-region index hit asks CloudFormation nothing', async () => {
      const homeEntry = { value: 'home-vpc', producerStack: 'UsNet', producerRegion: HOME };
      const { context, listStacks } = resolverContext(new Map(), homeEntry);
      const resolver = new IntrinsicFunctionResolver(HOME);
      const cfn = vi.spyOn(resolver.cfnFallbackCache, 'lookupCfnExport');
      expect(await resolver.resolve({ 'Fn::ImportValue': EXPORT }, context)).toBe('home-vpc');
      expect(cfn).not.toHaveBeenCalled();
      expect(listStacks).not.toHaveBeenCalled();
    });

    it("a record of this region that cannot be read refuses the other region's entry", async () => {
      const records = new Map<string, ReturnType<typeof stateOf> | Error>([
        [`UsNet@${HOME}`, new Error('SlowDown')],
        [`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })],
      ]);
      const { context } = resolverContext(records);
      const resolver = new IntrinsicFunctionResolver(HOME, { cfnFallback: false });
      await expect(resolver.resolve({ 'Fn::ImportValue': EXPORT }, context)).rejects.toThrow(/could not be read/);
      expect(context.recordedImports).toEqual([]);
    });

    it('the region check reads a region-less legacy record as this region', async () => {
      const records = new Map([
        ['Legacy@', stateOf('Legacy', HOME, { [EXPORT]: 'legacy-vpc' })],
        [`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })],
      ]);
      const { context } = resolverContext(records);
      const entry = await lookupExportForRegion(context.exportIndex!, context.stateBackend!, EXPORT, HOME);
      expect(entry).toMatchObject({ value: 'legacy-vpc', producerStack: 'Legacy', producerRegion: HOME });
    });

    it('a declared export outranks a plain output of a record from before exportNames', async () => {
      const records = new Map([
        [`Old@${HOME}`, stateOf('Old', HOME, { [EXPORT]: 'plain-output' }, false)],
        [`UsNet@${HOME}`, stateOf('UsNet', HOME, { [EXPORT]: 'home-vpc' })],
        [`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })],
      ]);
      const { context } = resolverContext(records);
      const entry = await lookupExportForRegion(context.exportIndex!, context.stateBackend!, EXPORT, HOME);
      expect(entry).toMatchObject({ value: 'home-vpc', producerStack: 'UsNet' });
    });

    it('an incomplete region check answers nothing, sending the caller to its scan', async () => {
      for (const failure of ['listing', 'read'] as const) {
        const records = new Map<string, ReturnType<typeof stateOf> | Error>([
          [`UsNet@${HOME}`, new Error('SlowDown')],
          [`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })],
        ]);
        const { context, listStacks } = resolverContext(records);
        if (failure === 'listing') listStacks.mockRejectedValueOnce(new Error('SlowDown'));
        const failures: unknown[] = [];
        const entry = await lookupExportForRegion(context.exportIndex!, context.stateBackend!, EXPORT, HOME, {
          onReadFailure: (error) => failures.push(error),
        });
        expect(entry).toBeUndefined();
        expect(failures).toHaveLength(1);
      }
    });

    it("a failed CloudFormation listing warns once per resolver, naming the other region's producer, and is asked again", async () => {
      const records = new Map([[`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })]]);
      const { context } = resolverContext(records);
      const resolver = new IntrinsicFunctionResolver(HOME);
      const warn = vi.spyOn(resolver.logger, 'warn');
      const cfn = vi
        .spyOn(resolver.cfnFallbackCache, 'lookupCfnExport')
        .mockImplementation(async (_name, _context, onFailure) => {
          onFailure?.(new Error('AccessDenied'));
          return undefined;
        });
      for (let i = 0; i < 2; i++) {
        expect(await resolver.resolve({ 'Fn::ImportValue': EXPORT }, context)).toBe('away-vpc');
      }
      expect(cfn).toHaveBeenCalledTimes(2);
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('could not list the CloudFormation exports'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`cannot outrank Net (${AWAY})`);
    });

    it('a failed CloudFormation listing beside an unread record of this region still refuses', async () => {
      const records = new Map<string, ReturnType<typeof stateOf> | Error>([
        [`UsNet@${HOME}`, new Error('SlowDown')],
        [`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })],
      ]);
      const { context } = resolverContext(records);
      const resolver = new IntrinsicFunctionResolver(HOME);
      const warn = vi.spyOn(resolver.logger, 'warn');
      vi.spyOn(resolver.cfnFallbackCache, 'lookupCfnExport').mockImplementation(
        async (_name, _context, onFailure) => {
          onFailure?.(new Error('AccessDenied'));
          return undefined;
        }
      );
      await expect(resolver.resolve({ 'Fn::ImportValue': EXPORT }, context)).rejects.toThrow(/could not be read/);
      expect(warn.mock.calls.map((c) => String(c[0])).some((l) => /\bbinds\b/.test(l))).toBe(false);
      expect(context.recordedImports).toEqual([]);
    });

    it("this region's CloudFormation export answers even while one of its records cannot be read", async () => {
      const records = new Map<string, ReturnType<typeof stateOf> | Error>([
        [`UsNet@${HOME}`, new Error('SlowDown')],
        [`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })],
      ]);
      const { context } = resolverContext(records);
      const resolver = new IntrinsicFunctionResolver(HOME);
      vi.spyOn(resolver.cfnFallbackCache, 'lookupCfnExport').mockResolvedValue({ value: 'cfn-vpc' });
      expect(await resolver.resolve({ 'Fn::ImportValue': EXPORT }, context)).toBe('cfn-vpc');
    });

    it('the index-miss scan prefers a declared export over a pre-exportNames plain output, but never crosses regions for it', async () => {
      const cases: [string, Map<string, ReturnType<typeof stateOf>>, string][] = [
        [
          'declared home over plain home',
          new Map([
            [`Old@${HOME}`, stateOf('Old', HOME, { [EXPORT]: 'plain-output' }, false)],
            [`UsNet@${HOME}`, stateOf('UsNet', HOME, { [EXPORT]: 'home-vpc' })],
          ]),
          'home-vpc',
        ],
        [
          'plain home over declared away',
          new Map([
            [`Old@${HOME}`, stateOf('Old', HOME, { [EXPORT]: 'plain-output' }, false)],
            [`Net@${AWAY}`, stateOf('Net', AWAY, { [EXPORT]: 'away-vpc' })],
          ]),
          'plain-output',
        ],
      ];
      for (const [label, records, want] of cases) {
        const { context, getState } = resolverContext(records, null);
        const resolver = new IntrinsicFunctionResolver(HOME, { cfnFallback: false });
        expect(await resolver.resolve({ 'Fn::ImportValue': EXPORT }, context), label).toBe(want);
        // The scan stops at the region boundary once this region has a match.
        expect(getState.mock.calls.every(([, region]) => region === HOME), label).toBe(true);
      }
    });
  });

  it('cdkd local --from-state prefers a declared export over a pre-exportNames plain output', async () => {
    const outputs = { [EXPORT]: 'plain-output' };
    mocks.listStacksMock.mockImplementation(async () => [
      { stackName: 'Old', region: HOME },
      { stackName: 'UsNet', region: HOME },
    ]);
    mocks.getStateMock.mockImplementation(async (stackName: string, region: string) => ({
      state:
        stackName === 'Old'
          ? { version: 8, stackName, region, resources: {}, outputs, lastModified: 1 }
          : { version: 13, stackName, region, resources: {}, outputs: { [EXPORT]: 'home-vpc' }, exportNames: [EXPORT], lastModified: 1 },
      etag: 'e',
    }));
    mocks.lookupMock.mockImplementation(async () => undefined);
    const built = await buildCrossStackResolver(HOME, { statePrefix: 'cdkd' });
    if (!built) throw new Error('expected resolver build to succeed');
    try {
      expect(await built.resolver.resolveImport(EXPORT)).toBe('home-vpc');
    } finally {
      built.dispose();
    }
  });
});
