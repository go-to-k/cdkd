/**
 * go-to-k/cdkd#8869, class test: no Cloud Control type falls back to the flat
 * 15-minute poll cap. Walks every registry type and every operation, against
 * the committed capture (`tests/fixtures/cfn-registry-handler-timeouts.json`),
 * never against the table under test.
 */
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { renderHandlerTimeouts } from '../../../scripts/gen-handler-timeouts.js';
import { extractHandlerTimeouts } from '../../../scripts/refresh-registry-create-only-paths.js';
import {
  type ResourceOperation,
  SLOW_CC_OPERATION_TYPES,
  ccOperationBudget,
  ccPollCapMs,
  LONGEST_DEFAULT_DEADLINE_MS,
  defaultOrBareDeadlineMs,
  enterCcOperation,
  slowCcOperationTimeoutMs,
} from '../../../src/provisioning/slow-cc-operation-timeouts.js';
import { withOptionalResourceDeadline } from '../../../src/deployment/optional-resource-deadline.js';
import { enclosingDeadlineRemainingMs } from '../../../src/deployment/resource-deadline.js';
import { resourceDeadlineBudget } from '../../../src/deployment/deploy-engine/resource-budget.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const MIN = 60_000;
const OWN_CAP = 15 * MIN;
const OPS: ResourceOperation[] = ['CREATE', 'UPDATE', 'DELETE'];
const TYPES = (
  JSON.parse(
    readFileSync(join(ROOT, 'tests/fixtures/cfn-registry-handler-timeouts.json'), 'utf8')
  ) as { types: Record<string, Partial<Record<'create' | 'update' | 'delete', number>>> }
).types;
const stated = (type: string, op: ResourceOperation): number | undefined =>
  TYPES[type]?.[op.toLowerCase() as 'create' | 'update' | 'delete'];

afterEach(() => clearResolvedResourceTimeouts());

describe('the default Cloud Control budget over every registry type (#8869)', () => {
  it('covers the whole registry, and an operation gets 15 minutes only when its schema says so', () => {
    expect(Object.keys(TYPES).length).toBeGreaterThan(1900);
    const flat: string[] = [];
    let atDefault = 0;
    for (const type of [...Object.keys(TYPES), 'AWS::Brand::NewType']) {
      for (const op of OPS) {
        const cap = ccPollCapMs(type, op, OWN_CAP);
        const minutes = stated(type, op);
        const expected = Math.max(
          Math.max(15, Math.min(minutes ?? 120, 120)) * MIN,
          slowCcOperationTimeoutMs(type, op)
        );
        expect(cap, `${type} ${op}`).toBe(expected);
        if (minutes === undefined) atDefault++;
        if (cap <= OWN_CAP && !(minutes !== undefined && minutes <= 15)) flat.push(`${type} ${op}`);
        expect(LONGEST_DEFAULT_DEADLINE_MS).toBeGreaterThanOrEqual(
          ccOperationBudget(type, op).deadlineMs
        );
      }
    }
    expect(flat).toEqual([]);
    expect(atDefault).toBeGreaterThan(4000);
  });

  it('the poll always ends before the deadline, a replacement inside an UPDATE included', () => {
    for (const type of [...Object.keys(TYPES), ...SLOW_CC_OPERATION_TYPES]) {
      const update = ccOperationBudget(type, 'UPDATE').deadlineMs;
      for (const op of OPS) {
        const { pollMs, deadlineMs } = ccOperationBudget(type, op);
        expect(pollMs, `${type} ${op}`).toBe(ccPollCapMs(type, op, OWN_CAP));
        expect(deadlineMs - pollMs, `${type} ${op}`).toBeGreaterThanOrEqual(15 * MIN);
        expect(update, `${type} ${op} inside a replacement`).toBeGreaterThanOrEqual(deadlineMs);
      }
    }
  });

  // First IN_PROGRESS to COMPLETE stack event in CloudFormation, us-east-1 (#8869).
  it.each([
    ['AWS::MSK::Cluster', 'CREATE', 47.5],
    ['AWS::MSK::Cluster', 'UPDATE', 22.2],
    ['AWS::MWAA::Environment', 'CREATE', 38.2],
    ['AWS::MWAA::Environment', 'UPDATE', 20.1],
    ['AWS::Comprehend::Flywheel', 'CREATE', 34.9],
    ['AWS::DMS::ReplicationInstance', 'CREATE', 34.4],
    ['AWS::Comprehend::DocumentClassifierEndpoint', 'CREATE', 33.1],
    ['AWS::Comprehend::DocumentClassifier', 'CREATE', 26.3],
    ['AWS::Personalize::Recommender', 'CREATE', 24.4],
    ['AWS::Comprehend::EntityRecognizerEndpoint', 'CREATE', 20.4],
    ['AWS::APS::Scraper', 'CREATE', 18.5],
    ['AWS::DMS::ReplicationTask', 'CREATE', 18.4],
    ['AWS::FSx::DataRepositoryAssociation', 'CREATE', 17.5],
    ['AWS::DocDBElastic::Cluster', 'CREATE', 16.7],
    ['AWS::Timestream::InfluxDBInstance', 'CREATE', 16.1],
    ['AWS::PCS::Queue', 'CREATE', 15.2],
  ] as const)('covers the measured %s %s (%d min)', (type, op, minutes) => {
    expect(TYPES[type], `${type} is a registry type`).toBeDefined();
    expect(ccPollCapMs(type, op, OWN_CAP)).toBeGreaterThan(minutes * MIN);
  });

  it('keeps the committed snapshot in step with the capture', () => {
    expect(
      readFileSync(join(ROOT, 'src/provisioning/handler-timeouts.generated.ts'), 'utf8')
    ).toBe(
      renderHandlerTimeouts(
        TYPES as Record<string, Record<string, number>>,
        (
          JSON.parse(
            readFileSync(join(ROOT, 'tests/fixtures/cfn-registry-handlers.json'), 'utf8')
          ) as { types: Record<string, string[]> }
        ).types,
        (
          JSON.parse(
            readFileSync(
              join(ROOT, 'tests/fixtures/cfn-registry-replacement-strategies.json'),
              'utf8'
            )
          ) as { types: Record<string, string | null> }
        ).types
      )
    );
  });

  it('captures only a stated, usable value', () => {
    const schema = {
      handlers: {
        create: { timeoutInMinutes: 30 },
        update: { timeoutInMinutes: 'x' },
        delete: {},
        read: { timeoutInMinutes: 9 },
      },
    };
    expect(extractHandlerTimeouts(JSON.stringify(schema))).toEqual({ create: 30 });
    expect(extractHandlerTimeouts('{}')).toEqual({});
  });

  it('no Cloud Control wait reads the flat cap past ccPollCapMs, but for the direct EBS volume delete', () => {
    const dir = join(ROOT, 'src/provisioning/cloud-control');
    const flat = readdirSync(dir)
      .filter((f) => f.endsWith('.ts'))
      .flatMap((file) =>
        readFileSync(join(dir, file), 'utf8')
          .split('\n')
          .filter((l) => l.includes('MAX_WAIT_TIME_MS') && !l.includes('ccPollCapMs('))
          .map((l) => `${file}: ${l.trim()}`)
      );
    // EC2 `DeleteVolume`, which ends in seconds, not a Cloud Control operation.
    expect(flat).toEqual([
      "delete.ts: maxWaitMs: innerWaitCapMs(resourceType, 'DELETE', this.MAX_WAIT_TIME_MS),",
    ]);
  });
});

const registry = new ProviderRegistry();
registry.register('AWS::CloudFormation::Stack', {} as never);

/** Both limits an operation gets on a deploy under `flags`, in minutes. */
async function limits(
  type: string,
  flags: { bare?: number; perType?: number },
  viaCloudControl = true,
  op: ResourceOperation = 'CREATE'
): Promise<[poll: number, deadline: number | undefined]> {
  const perType = flags.perType === undefined ? undefined : { [type]: flags.perType * MIN };
  const globalMs = flags.bare === undefined ? undefined : flags.bare * MIN;
  setResolvedResourceTimeouts(
    perType === undefined && globalMs === undefined
      ? undefined
      : { ...(globalMs !== undefined && { globalMs }), ...(perType && { perTypeMs: perType }) }
  );
  const budget = resourceDeadlineBudget(
    {
      providerRegistry: registry,
      options: {
        // What the engine's constructor stores.
        resourceTimeoutMs: globalMs ?? 30 * MIN,
        ...(perType && { resourceTimeoutByType: perType }),
      },
    },
    type,
    op
  );
  const deadlineMs = await withOptionalResourceDeadline(
    async () => {
      if (viaCloudControl) enterCcOperation(type, op);
      return enclosingDeadlineRemainingMs();
    },
    { ...budget, warnAfterMs: 1, onTimeout: () => new Error('unused') }
  );
  return [
    ccPollCapMs(type, op, OWN_CAP) / MIN,
    Number.isFinite(deadlineMs) ? Math.round(deadlineMs / MIN) : undefined,
  ];
}


const TABLE_TYPE = 'AWS::OpenSearchService::Domain'; // 60 min table floor
const MSK = 'AWS::MSK::Cluster';
const ORDINARY = 'AWS::SQS::QueueInlinePolicy';

describe('--resource-timeout precedence (#8869)', () => {
  it.each([
    [TABLE_TYPE, {}, 120, 135],
    [TABLE_TYPE, { bare: 10 }, 60, 60],
    [TABLE_TYPE, { bare: 60 }, 60, 60],
    [TABLE_TYPE, { perType: 20 }, 60, 20],
    [TABLE_TYPE, { bare: 10, perType: 240 }, 240, 240],
    [MSK, {}, 120, 135],
    [MSK, { bare: 10 }, 15, 10],
    [MSK, { bare: 30 }, 30, 30],
    [MSK, { bare: 60 }, 60, 60],
    [MSK, { perType: 20 }, 20, 20],
    [MSK, { bare: 10, perType: 240 }, 240, 240],
    [ORDINARY, {}, 120, 135],
    [ORDINARY, { bare: 10 }, 15, 10],
    [ORDINARY, { bare: 30 }, 30, 30],
    [ORDINARY, { bare: 60 }, 60, 60],
    [ORDINARY, { perType: 20 }, 20, 20],
  ])('%s under %j: poll %d min, deadline %d min', async (type, flags, poll, deadline) => {
    expect(await limits(type, flags)).toEqual([poll, deadline]);
  });

  it('a value for another type leaves the default budget', () => {
    setResolvedResourceTimeouts({ perTypeMs: { 'AWS::S3::Bucket': 5 * MIN } });
    expect(ccPollCapMs(MSK, 'CREATE', OWN_CAP)).toBe(120 * MIN);
  });

  it('an SDK provider keeps the 30-minute default and the table floors', async () => {
    expect((await limits('AWS::S3::Bucket', {}, false))[1]).toBe(30);
    expect((await limits('AWS::RDS::DBCluster', {}, false, 'UPDATE'))[1]).toBe(90);
    expect((await limits('AWS::EFS::FileSystem', {}, false))[1]).toBe(45);
  });

  it('a nested stack row has no default deadline, and an explicit value gives it one', async () => {
    const row = 'AWS::CloudFormation::Stack';
    for (const op of OPS) {
      expect((await limits(row, {}, false, op))[1]).toBeUndefined();
      expect((await limits(row, { bare: 30 }, false, op))[1]).toBe(30);
      expect((await limits(row, { bare: 10 }, false, op))[1]).toBe(10);
      expect((await limits(row, { perType: 90 }, false, op))[1]).toBe(90);
    }
    expect(
      defaultOrBareDeadlineMs({
        resourceType: row,
        operation: 'DELETE',
        explicitMs: undefined,
        defaultMs: 30 * MIN,
        providerMinMs: 0,
      })
    ).toBeUndefined();
  });
});
