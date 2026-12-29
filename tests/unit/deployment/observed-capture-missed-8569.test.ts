/**
 * go-to-k/cdkd#8569: a read right after cdkd's own write that finds the
 * resource missing, or throws, used to leave the record with no baseline and
 * no trace, and `cdkd drift` then reported a template-only comparison as a
 * clean, fully checked resource. The drain now marks such a record
 * (`observedCaptureMissed`), and drift reports it as not compared.
 *
 * The class is provider-agnostic, so the input space is the read's OUTCOME
 * x whether the read follows cdkd's own write x the record's earlier marker,
 * walked whole; and every capture call site in `src/` is fenced to say which
 * kind of read it takes.
 *
 * Property twins of `CdkdCaptureBaseline.tla:96` (NoSilentClean: the drain's
 * marker x drift's report) and `CdkdCaptureBaseline.tla:98`
 * (StaleHeadBaselined: `s3-bucket-provider-readcurrentstate.test.ts`'s GET
 * confirm cases).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import {
  outcomeExitSignal,
  type DriftOutcome,
} from '../../../src/cli/commands/drift/outcome.js';
import { notComparedReason } from '../../../src/cli/commands/drift/read-failure.js';
import {
  ANY_OF_IT_COMPARED,
  UNCOMPARED_REASONS,
} from '../../../src/cli/commands/drift/uncompared-reasons.js';
import {
  captureMissedOf,
  stampObservedCaptureMissed,
} from '../../../src/deployment/observed-capture-missed.js';
import { recordAfterRollbackUpdate } from '../../../src/deployment/rollback-executor/replay-retry.js';
import { RESOURCE_NOT_FOUND, type ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import {
  recordOwnWriteRemoval,
  takeOwnWriteRemovals,
} from '../../../src/provisioning/own-write-removals.js';
import { recordTagWrite, takeTagWrite } from '../../../src/provisioning/tags-own-write-baseline.js';
import {
  recordLifecycleWrite,
  takeLifecycleWrite,
} from '../../../src/provisioning/providers/s3-bucket/lifecycle-baseline.js';

guardReadRetryDelays.sleep = async () => {};

const TYPE = 'AWS::S3::Bucket';

type ReadOutcome = 'notFound' | 'throws' | 'unsupported' | 'baseline';
const READ_OUTCOMES: readonly ReadOutcome[] = ['notFound', 'throws', 'unsupported', 'baseline'];

function providerAnswering(outcome: ReadOutcome): ResourceProvider {
  return {
    readCurrentState: async () => {
      switch (outcome) {
        case 'notFound':
          return RESOURCE_NOT_FOUND;
        case 'throws':
          throw Object.assign(new Error('Service Unavailable'), { name: 'ServiceUnavailable' });
        case 'unsupported':
          return undefined;
        case 'baseline':
          return { BucketName: 'b' };
      }
    },
  } as unknown as ResourceProvider;
}

function captureWith(provider: ResourceProvider, warn: (msg: string) => void): ObservedCapture {
  return new ObservedCapture({
    logger: { debug: () => {}, warn },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
}

describe('the drain marks a record whose own-write read missed (generated over the class)', () => {
  const cases = READ_OUTCOMES.flatMap((outcome) =>
    [true, false].flatMap((afterOwnWrite) =>
      [true, false].map((priorMarker) => ({ outcome, afterOwnWrite, priorMarker }))
    )
  );
  it.each(cases)('%o', async ({ outcome, afterOwnWrite, priorMarker }) => {
    const warn = vi.fn();
    const provider = providerAnswering(outcome);
    const capture = captureWith(provider, warn);
    const record: ResourceState = {
      physicalId: 'b',
      resourceType: TYPE,
      properties: {},
      ...(priorMarker && { observedCaptureMissed: true as const }),
    };
    const resources = { Bucket: record };
    capture.kickOffObservedCapture(provider, 'Bucket', 'b', TYPE, {}, { afterOwnWrite });
    await capture.drainObservedCaptures(resources, {});

    const missed = outcome === 'notFound' || outcome === 'throws';
    const expectedMarker =
      outcome === 'baseline' ? false : afterOwnWrite ? missed : priorMarker;
    expect(record.observedCaptureMissed === true).toBe(expectedMarker);
    expect(record.observedProperties !== undefined).toBe(outcome === 'baseline');
    // The marker is what drift reads; it agrees with the record.
    expect(captureMissedOf(record)).toBe(expectedMarker);
    // A miss right after the write is said at warn, once, naming the resource.
    const warned = afterOwnWrite && missed;
    expect(warn).toHaveBeenCalledTimes(warned ? 1 : 0);
    if (warned) expect(warn.mock.calls[0]![0]).toContain('Bucket (AWS::S3::Bucket)');
  });

  it('a later capture of the same id supersedes an earlier missed one', async () => {
    const capture = captureWith(providerAnswering('notFound'), vi.fn());
    const record: ResourceState = { physicalId: 'b', resourceType: TYPE, properties: {} };
    capture.kickOffObservedCapture(providerAnswering('notFound'), 'Bucket', 'b', TYPE, {}, {
      afterOwnWrite: true,
    });
    capture.kickOffObservedCapture(providerAnswering('baseline'), 'Bucket', 'b', TYPE, {}, {
      afterOwnWrite: true,
    });
    await capture.drainObservedCaptures({ Bucket: record }, {});
    expect(record.observedCaptureMissed).toBeUndefined();
    expect(record.observedProperties).toMatchObject({ BucketName: 'b' });
  });
});

describe('a throttled read of the baseline', () => {
  const throttle = (): Error =>
    Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
  const capture = async (
    read: (context: { unreadKeys: Set<string> }) => Promise<Record<string, unknown>>
  ): Promise<ResourceState> => {
    const provider = {
      readCurrentState: (_id: string, _l: string, _t: string, _p: unknown, context: never) =>
        read(context),
    } as unknown as ResourceProvider;
    const record: ResourceState = { physicalId: 'b', resourceType: TYPE, properties: {} };
    const engine = captureWith(provider, vi.fn());
    engine.kickOffObservedCapture(provider, 'Bucket', 'b', TYPE, {}, { afterOwnWrite: true });
    await engine.drainObservedCaptures({ Bucket: record }, {});
    return record;
  };

  it('is retried, and what the throttled attempt could not read is forgotten', async () => {
    let calls = 0;
    const record = await capture(async (context) => {
      if (++calls === 1) {
        context.unreadKeys.add('BucketName');
        throw throttle();
      }
      return { BucketName: 'b' };
    });
    expect(calls).toBe(2);
    expect(record.observedProperties).toEqual({ BucketName: 'b' });
    expect(record.unreadKeysAtCapture).toBeUndefined();
    expect(record.observedCaptureMissed).toBeUndefined();
  });

  it('ignores a read the throttled attempt left running', async () => {
    let calls = 0;
    let first: Set<string> | undefined;
    const record = await capture(async (context) => {
      if (++calls === 1) {
        first = context.unreadKeys;
        throw throttle();
      }
      first!.add('BucketName');
      return { BucketName: 'b' };
    });
    expect(record.unreadKeysAtCapture).toBeUndefined();
  });

  it('leaves the marker once the retries are used up', async () => {
    let calls = 0;
    const record = await capture(async () => {
      calls++;
      throw throttle();
    });
    expect(calls).toBe(5);
    expect(record.observedCaptureMissed).toBe(true);
  });

  it('sees the write notes of its own write again, and leaves those of a later one', async () => {
    recordOwnWriteRemoval(TYPE, 'b', 'Roles', 'own');
    recordTagWrite(TYPE, 'b', [['k', 'own']], []);
    const s3Client = {};
    recordLifecycleWrite({ s3Client }, 'b', 'put');
    const seen: unknown[] = [];
    await capture(async () => {
      const removed = takeOwnWriteRemovals(TYPE, 'b');
      const tags = takeTagWrite(TYPE, 'b');
      const lifecycle = takeLifecycleWrite(s3Client, 'b');
      seen.push([[...(removed?.get('Roles') ?? [])], tags?.set.get('k'), lifecycle]);
      if (seen.length === 1) {
        recordOwnWriteRemoval(TYPE, 'b', 'Roles', 'later');
        recordTagWrite(TYPE, 'b', [['k', 'later']], []);
        recordLifecycleWrite({ s3Client }, 'b', 'delete');
        throw throttle();
      }
      return { BucketName: 'b' };
    });
    expect(seen).toEqual([
      [['own'], 'own', 'put'],
      [['own'], 'own', 'put'],
    ]);
    expect([...(takeOwnWriteRemovals(TYPE, 'b')?.get('Roles') ?? [])]).toEqual(['later']);
    expect(takeTagWrite(TYPE, 'b')?.set.get('k')).toBe('later');
    expect(takeLifecycleWrite(s3Client, 'b')).toBe('delete');
  });
});

describe('a later capture of the same id that is not an own write', () => {
  // The kickoff forgets the earlier own-write read, and the drain also keys
  // on the very task it queued: either alone keeps the stale miss out.
  it('leaves no marker from an earlier missed own-write read', async () => {
    const capture = captureWith(providerAnswering('notFound'), vi.fn());
    const record: ResourceState = { physicalId: 'b', resourceType: TYPE, properties: {} };
    capture.kickOffObservedCapture(providerAnswering('notFound'), 'Bucket', 'b', TYPE, {}, {
      afterOwnWrite: true,
    });
    capture.kickOffObservedCapture(providerAnswering('unsupported'), 'Bucket', 'b', TYPE, {}, {});
    expect(capture.ownWriteReads.has('Bucket')).toBe(false);
    await capture.drainObservedCaptures({ Bucket: record }, {});
    expect(record.observedCaptureMissed).toBeUndefined();
  });
});

describe('stampObservedCaptureMissed', () => {
  it('never marks a record that holds a baseline', () => {
    const record: ResourceState = {
      physicalId: 'b',
      resourceType: TYPE,
      properties: {},
      observedProperties: { BucketName: 'b' },
    };
    stampObservedCaptureMissed(record, true);
    expect(record.observedCaptureMissed).toBeUndefined();
  });
});

describe('every site that drops a baseline drops the marker with it', () => {
  // A baseline installed after the miss (refresh-observed, --accept, import)
  // moots the marker; a site that later drops that baseline must not revive
  // it for a read that never happened.
  const srcRoot = join(__dirname, '../../../src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
    });
  const sites = files(srcRoot).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const rel = file.slice(srcRoot.length + 1);
    const out: Array<{ site: string; drops: boolean }> = [];
    for (const m of text.matchAll(/observedProperties:\s*_\w+,/g)) {
      const end = text.indexOf('} =', m.index);
      out.push({
        site: `${rel}@${m.index}`,
        drops: /observedCaptureMissed:\s*_\w+/.test(text.slice(m.index, end)),
      });
    }
    for (const m of text.matchAll(/delete (\w+)\.observedProperties;/g)) {
      const next = text.slice(m.index, m.index + 400);
      out.push({
        site: `${rel}@${m.index}`,
        // Or sets it for the read it just made.
        drops: [`delete ${m[1]}.observedCaptureMissed`, `${m[1]}.observedCaptureMissed = true`].some(
          (text) => next.includes(text)
        ),
      });
    }
    return out;
  });

  it('finds the sites (floor)', () => {
    // Three rollback destructures and the two import refusals.
    expect(sites.length).toBeGreaterThanOrEqual(5);
  });
  it('each one drops observedCaptureMissed', () => {
    expect(sites.filter((s) => !s.drops).map((s) => s.site)).toEqual([]);
  });
});

describe('every deploy-time capture call site says which kind of read it takes', () => {
  const srcRoot = join(__dirname, '../../../src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
    });
  /** Each `kickOffObservedCapture(` call's argument text, by file. */
  const calls = files(srcRoot).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const out: Array<{ file: string; args: string }> = [];
    for (let at = text.indexOf('kickOffObservedCapture('); at !== -1; ) {
      let depth = 0;
      let end = at + 'kickOffObservedCapture'.length;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      const before = text.slice(Math.max(0, at - 30), at);
      // Skip the method's own declaration (no receiver before it).
      if (/\.\s*$/.test(before)) {
        out.push({ file: file.slice(srcRoot.length + 1), args: text.slice(at, end) });
      }
      at = text.indexOf('kickOffObservedCapture(', end);
    }
    return out;
  });

  it('finds the call sites (floor)', () => {
    // create, in-place update, replacement, and the deploy-start auto-refresh.
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });

  it('every call outside the auto-refresh is a read right after cdkd own write', () => {
    const own = calls.filter((c) => !c.file.endsWith('deploy-engine/observed-capture.ts'));
    expect(own.length).toBeGreaterThanOrEqual(3);
    for (const call of own) expect(call.args, call.file).toMatch(/afterOwnWrite:\s*true/);
    const refresh = calls.filter((c) => c.file.endsWith('deploy-engine/observed-capture.ts'));
    for (const call of refresh) expect(call.args).not.toMatch(/afterOwnWrite:\s*true/);
  });
});

describe('the rollback replay marks a re-created record whose read missed', () => {
  const refresh = (record: ResourceState, outcome: ReadOutcome, recreated: boolean) =>
    withRefreshedObservedBaseline(record, {
      provider: providerAnswering(outcome),
      routedTo: 'sdk',
      op: { logicalId: 'Bucket', resourceType: TYPE },
      desiredProps: record.properties,
      restored: record,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {} },
      inScope: <T>(fn: () => T) => fn(),
      capture: undefined,
      publicTokens: new Set(),
      ...(recreated && { recreated }),
    } as never);

  it.each(READ_OUTCOMES)('re-created, read %s', async (outcome) => {
    const record: ResourceState = { physicalId: 'b', resourceType: TYPE, properties: {} };
    const out = await refresh(record, outcome, true);
    expect(out.observedCaptureMissed === true).toBe(
      outcome === 'notFound' || outcome === 'throws'
    );
    expect(record.observedCaptureMissed).toBeUndefined(); // never mutates its input
  });

  it('a re-created record that still holds a baseline takes no marker', async () => {
    const record: ResourceState = {
      physicalId: 'b',
      resourceType: TYPE,
      properties: {},
      observedProperties: { BucketName: 'b' },
    };
    const out = await refresh(record, 'notFound', true);
    expect(out.observedCaptureMissed).toBeUndefined();
    expect(out.observedProperties).toMatchObject({ BucketName: 'b' });
  });

  const replaced = (extra: Partial<ResourceState> = {}): ResourceState =>
    recordAfterRollbackUpdate(
      {
        physicalId: 'b',
        resourceType: TYPE,
        properties: {},
        observedProperties: { BucketName: 'b' },
        ...extra,
      },
      { physicalId: 'b', wasReplaced: true }
    );

  it.each(['notFound', 'throws'] as const)(
    'a revert answered with a replacement, read %s: marked',
    async (outcome) => {
      const out = await refresh(replaced(), outcome, false);
      expect(out.observedProperties).toBeUndefined();
      expect(out.observedCaptureMissed).toBe(true);
    }
  );

  it('a replacement that drops a later-installed baseline drops a stale marker with it', async () => {
    // Marked once, then given a baseline (refresh-observed); the revert's
    // replacement drops that baseline and takes no read here.
    const record = replaced({ observedCaptureMissed: true });
    const out = await withRefreshedObservedBaseline(record, {
      provider: {} as ResourceProvider,
      routedTo: 'sdk',
      op: { logicalId: 'Bucket', resourceType: TYPE },
      desiredProps: record.properties,
      restored: record,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {} },
      inScope: <T>(fn: () => T) => fn(),
      capture: undefined,
      publicTokens: new Set(),
    } as never);
    expect(out.observedProperties).toBeUndefined();
    expect(out.observedCaptureMissed).toBeUndefined();
  });

  it('a restored record keeps its earlier baseline and takes no marker', async () => {
    const record: ResourceState = {
      physicalId: 'b',
      resourceType: TYPE,
      properties: {},
      observedProperties: { BucketName: 'b' },
    };
    const out = await refresh(record, 'notFound', false);
    expect(out.observedCaptureMissed).toBeUndefined();
    expect(out.observedProperties).toMatchObject({ BucketName: 'b' });
  });
});

describe('cdkd drift reports a marked record as not compared', () => {
  const compare = async (
    resource: Partial<ResourceState>,
    aws: Record<string, unknown>
  ): Promise<DriftOutcome> => {
    const outcomes: DriftOutcome[] = [];
    await compareDriftReadback({
      region: 'us-east-1',
      resolvePrincipalUniqueId: () => Promise.resolve(undefined),
      outcomes,
      logger: { debug: () => {}, warn: () => {}, info: () => {} } as never,
      secretResolvers: {} as never,
      producerRegions: { regions: [], complete: true },
      stackSecretNames: new Map(),
      resource: { resourceType: TYPE, physicalId: 'b', properties: {}, ...resource } as never,
      logicalId: 'Bucket',
      provider: providerAnswering('baseline'),
      secrets: new Map(),
      printing: new Map(),
      aws,
    });
    expect(outcomes).toHaveLength(1);
    return outcomes[0]!;
  };

  it('marker and no baseline: notCompared (captureMissed), exit 2', async () => {
    const outcome = await compare({ observedCaptureMissed: true }, { BucketName: 'b' });
    expect(outcome).toMatchObject({ kind: 'notCompared', notComparedCause: 'captureMissed' });
    expect(outcomeExitSignal(outcome)).toBe('incomplete');
  });

  it('marker but a baseline installed since: compared as usual (clean)', async () => {
    const outcome = await compare(
      { observedCaptureMissed: true, observedProperties: { BucketName: 'b' } },
      { BucketName: 'b' }
    );
    expect(outcome.kind).toBe('clean');
  });

  it('no marker and no baseline (every record written before this fix): clean, as before', async () => {
    const outcome = await compare({}, { BucketName: 'b' });
    expect(outcome.kind).toBe('clean');
    expect(outcomeExitSignal(outcome)).toBe('none');
  });

  it('a template key that drifted is still reported as drift', async () => {
    const outcome = await compare(
      { observedCaptureMissed: true, properties: { BucketName: 'b' } },
      { BucketName: 'other' }
    );
    expect(outcome.kind).toBe('drifted');
  });

  it('outranks an exit-0 cause (a NoEcho parameter position)', async () => {
    const noEcho = { properties: { BucketName: '***' }, noEchoLeaves: [['BucketName']] };
    // Control: without the marker the position is the exit-0 noEchoParameter.
    const control = await compare(noEcho, { BucketName: 'live-secret-value' });
    expect(control).toMatchObject({ kind: 'notCompared', notComparedCause: 'noEchoParameter' });
    expect(outcomeExitSignal(control)).toBe('none');
    const outcome = await compare(
      { ...noEcho, observedCaptureMissed: true },
      { BucketName: 'live-secret-value' }
    );
    expect(outcome).toMatchObject({ kind: 'notCompared', notComparedCause: 'captureMissed' });
    expect(outcomeExitSignal(outcome)).toBe('incomplete');
  });

  it('names the partial comparison and the remedy', () => {
    expect(ANY_OF_IT_COMPARED.captureMissed).toBe(true);
    expect(UNCOMPARED_REASONS.captureMissed.kind).toBe('unknown');
    expect(notComparedReason('captureMissed')).toContain('cdkd state refresh-observed');
  });
});
