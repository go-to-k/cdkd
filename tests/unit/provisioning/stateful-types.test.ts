import { describe, it, expect } from 'vite-plus/test';
import {
  STATEFUL_TYPES,
  isStatefulRecreateTargetSync,
  isStatefulRecreateTargetForReplace,
  renderStatefulReason,
} from '../../../src/provisioning/stateful-types.js';
import * as finalSnapshot from '../../../src/provisioning/final-snapshot.js';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { companionFiles } from '../../../scripts/provider-companion-files.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const doc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'cli-deploy-safety.md'),
  'utf8'
);

/** Table rows only, since prose also names types. No assertions here: this runs at collection time. */
function tableRowsBetween(
  startHeading: string,
  endHeading: string
): { start: number; end: number; rows: string[] } {
  const start = doc.indexOf(startHeading);
  const end = doc.indexOf(endHeading);
  const rows =
    start >= 0 && end > start
      ? doc
          .slice(start, end)
          .split('\n')
          .filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))
      : [];
  return { start, end, rows };
}

function typesIn(rows: string[]): string[] {
  return [
    ...new Set(
      [...rows.join('\n').matchAll(/`(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)`/g)].map((m) => m[1])
    ),
  ].sort();
}

const alwaysTable = tableRowsBetween(
  '### Always-stateful types',
  '### Conditionally stateful types'
);
const conditionalTable = tableRowsBetween(
  '### Conditionally stateful types',
  '### How the conditional types are judged'
);

describe('STATEFUL_TYPES (#615)', () => {
  it('includes the data-bearing primary types from the design doc', () => {
    expect(STATEFUL_TYPES.has('AWS::RDS::DBInstance')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::DynamoDB::Table')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::EFS::FileSystem')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::S3::Bucket')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::ECR::Repository')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::Kinesis::Stream')).toBe(true);
    // CloudFormation spells it `Elasticsearch` (lowercase s); a camel-cased entry would silently
    // bypass the guard.
    expect(STATEFUL_TYPES.has('AWS::Elasticsearch::Domain')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::ElasticSearch::Domain')).toBe(false);
    expect(STATEFUL_TYPES.has('AWS::OpenSearchService::Domain')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::Cognito::UserPool')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::SecretsManager::Secret')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::SSM::Parameter')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::Glue::Database')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::Logs::LogGroup')).toBe(true);
    expect(STATEFUL_TYPES.has('AWS::CloudFront::Distribution')).toBe(true);
  });

  it('guards a Connect instance and a claimed Connect phone number (#6917)', () => {
    for (const resourceType of ['AWS::Connect::Instance', 'AWS::Connect::PhoneNumber']) {
      expect(isStatefulRecreateTargetSync(resourceType, {}, undefined)).toBe('always');
      expect(isStatefulRecreateTargetForReplace(resourceType, {}, undefined)).toBe('always');
    }
  });

  it('excludes ephemeral types where destroy+recreate loses no user data', () => {
    expect(STATEFUL_TYPES.has('AWS::Lambda::Function')).toBe(false);
    expect(STATEFUL_TYPES.has('AWS::IAM::Role')).toBe(false);
    expect(STATEFUL_TYPES.has('AWS::IAM::Policy')).toBe(false);
    // SQS queues are unguarded by decision: a backlog is transient.
    expect(STATEFUL_TYPES.has('AWS::SQS::Queue')).toBe(false);
    expect(STATEFUL_TYPES.has('AWS::SNS::Topic')).toBe(false);
    // EC2 instances are unguarded by decision: the root volume is ephemeral; persistent data
    // belongs on a guarded EC2::Volume.
    expect(STATEFUL_TYPES.has('AWS::EC2::Instance')).toBe(false);
  });

  describe('every final-snapshot-capable type is on the guard list (issue #2514 review)', () => {
    const mechanismSetNames = Object.keys(finalSnapshot)
      .filter((name) => name.endsWith('_SNAPSHOT_TYPES'))
      .sort();
    // Not filtered by `instanceof Set`: a list redeclared as an array or Map must fail below, not
    // silently vanish.
    const nonSetMechanisms = mechanismSetNames.filter(
      (name) => !((finalSnapshot as Record<string, unknown>)[name] instanceof Set)
    );
    const snapshotCapable = [
      ...new Set(
        mechanismSetNames
          .filter((name) => (finalSnapshot as Record<string, unknown>)[name] instanceof Set)
          .flatMap((name) => [
            ...(finalSnapshot as unknown as Record<string, ReadonlySet<string>>)[name]!,
          ])
      ),
    ].sort();

    it('has a non-empty set to check (floor — an emptied snapshot list must not pass vacuously)', () => {
      expect(snapshotCapable.length).toBeGreaterThanOrEqual(8);
      expect(mechanismSetNames).toContain('ATOMIC_FINAL_SNAPSHOT_TYPES');
      expect(mechanismSetNames).toContain('PRE_DELETE_SNAPSHOT_TYPES');
      expect(nonSetMechanisms).toEqual([]);
    });

    for (const resourceType of snapshotCapable) {
      it(`${resourceType} is in STATEFUL_TYPES`, () => {
        expect(STATEFUL_TYPES.has(resourceType)).toBe(true);
      });
    }

    it('the types this fence added are `always`, not conditional', () => {
      for (const resourceType of [
        'AWS::Redshift::Cluster',
        'AWS::ElastiCache::CacheCluster',
        'AWS::ElastiCache::ReplicationGroup',
      ]) {
        expect(isStatefulRecreateTargetSync(resourceType, {}, undefined)).toBe('always');
        expect(isStatefulRecreateTargetSync(resourceType, undefined, undefined)).toBe('always');
        expect(isStatefulRecreateTargetForReplace(resourceType, {}, undefined)).toBe('always');
      }
    });

    it('does NOT hold in reverse — the guard list is a strict superset', () => {
      const snapshotSet = new Set(snapshotCapable);
      const guardOnly = [...STATEFUL_TYPES].filter((t) => !snapshotSet.has(t));
      expect(guardOnly).toContain('AWS::S3::Bucket');
      expect(guardOnly).toContain('AWS::DynamoDB::Table');
    });
  });

  describe('the published type tables in docs/cli-deploy-safety.md', () => {
    const codeAlways = [...STATEFUL_TYPES]
      .filter((t) => isStatefulRecreateTargetSync(t, {}, undefined) === 'always')
      .sort();
    const codeConditional = [...STATEFUL_TYPES]
      .filter((t) => isStatefulRecreateTargetSync(t, {}, undefined) !== 'always')
      .sort();
    const alwaysRows = alwaysTable.rows;
    const conditionalRows = conditionalTable.rows;

    it('both tables were actually parsed (floors — a heading rename must not pass vacuously)', () => {
      for (const { start, end } of [alwaysTable, conditionalTable]) {
        expect(start).toBeGreaterThan(0);
        expect(end).toBeGreaterThan(start);
      }
      expect(alwaysRows.length).toBeGreaterThanOrEqual(10);
      expect(conditionalRows.length).toBeGreaterThanOrEqual(2);
      expect(typesIn(alwaysRows).length).toBeGreaterThanOrEqual(20);
      expect(typesIn(conditionalRows).length).toBeGreaterThanOrEqual(2);
      expect(codeAlways.length).toBeGreaterThanOrEqual(20);
      expect(codeConditional.length).toBeGreaterThanOrEqual(2);
    });

    it('the always-stateful table lists exactly the unconditional types', () => {
      expect(typesIn(alwaysRows)).toEqual(codeAlways);
    });

    it('the conditionally stateful table lists exactly the conditional types', () => {
      expect(typesIn(conditionalRows)).toEqual(codeConditional);
    });

    it('the two tables partition the guard list — no type in both, none missing', () => {
      expect([...typesIn(alwaysRows), ...typesIn(conditionalRows)].sort()).toEqual(
        [...STATEFUL_TYPES].sort()
      );
      const both = typesIn(alwaysRows).filter((t) => typesIn(conditionalRows).includes(t));
      expect(both).toEqual([]);
    });
  });

  describe('every forceDataDelete-consuming provider type is on the guard list', () => {
    const providersDir = join(repoRoot, 'src', 'provisioning', 'providers');
    const registerSource = readFileSync(
      join(repoRoot, 'src', 'provisioning', 'register-providers.ts'),
      'utf8'
    );

    function tsFilesUnder(dir: string, prefix = ''): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) return tsFilesUnder(join(dir, entry.name), rel);
        return entry.name.endsWith('.ts') ? [rel] : [];
      });
    }
    const owningFile = (f: string): string => {
      const owner = `${f.split('/')[0]}-provider.ts`;
      return f.includes('/') && companionFiles(join(providersDir, owner)).includes(join(providersDir, f))
        ? owner
        : f;
    };
    const consumingFiles = [
      ...new Set(
        tsFilesUnder(providersDir)
          .filter((f) => readFileSync(join(providersDir, f), 'utf8').includes('forceDataDelete'))
          .map(owningFile)
      ),
    ];

    function classesIn(file: string): string[] {
      return [
        ...readFileSync(join(providersDir, file), 'utf8').matchAll(
          /^export\s+(?:default\s+|abstract\s+|declare\s+)*class\s+(\w+)/gm
        ),
      ].map((m) => m[1]);
    }

    const consumingClasses = consumingFiles.flatMap(classesIn);

    function typesRegisteredTo(className: string): string[] {
      const direct = [
        ...registerSource.matchAll(
          new RegExp(`registry\\.register\\(\\s*'(AWS::[^']+)',\\s*new ${className}\\(`, 'g')
        ),
      ].map((m) => m[1]);
      // Must accept const or let, a type annotation and every binding, or a type silently drops
      // out of this fence.
      const locals = [
        ...registerSource.matchAll(
          new RegExp(`(?:const|let)\\s+(\\w+)(?:\\s*:[^=]+)?\\s*= new ${className}\\(`, 'g')
        ),
      ].map((m) => m[1]);
      const viaLocal = locals.flatMap((local) =>
        [
          ...registerSource.matchAll(
            new RegExp(`registry\\.register\\(\\s*'(AWS::[^']+)',\\s*${local}\\s*\\)`, 'g')
          ),
        ].map((m) => m[1])
      );
      return [...new Set([...direct, ...viaLocal])];
    }

    const guardedTypes = consumingClasses.flatMap(typesRegisteredTo).sort();

    it('found the providers and their registrations (floor — a broken grep must not pass vacuously)', () => {
      expect(consumingFiles.length).toBeGreaterThanOrEqual(3);
      expect(consumingClasses.length).toBeGreaterThanOrEqual(3);
      expect(guardedTypes.length).toBeGreaterThanOrEqual(3);
      expect(consumingFiles.filter((f) => classesIn(f).length === 0)).toEqual([]);
      const unresolved = consumingClasses.filter((c) => typesRegisteredTo(c).length === 0);
      expect(unresolved).toEqual([]);
      expect(guardedTypes).toContain('AWS::ECR::Repository');
      expect(guardedTypes).toContain('AWS::S3::Bucket');
      expect(typesRegisteredTo('S3TablesProvider')).toContain('AWS::S3Tables::Table');
    });

    const NOT_CONSUMING_SIBLINGS: Readonly<
      Record<string, { className: string; deleteModule: string }>
    > = {
      // Shares S3TablesProvider; its delete is a bare DeleteNamespace, which AWS refuses while the
      // namespace holds a table.
      'AWS::S3Tables::Namespace': {
        className: 'S3TablesProvider',
        deleteModule: 's3-tables/namespace.ts',
      },
    };

    it('every one of them is in STATEFUL_TYPES', () => {
      const missing = guardedTypes.filter(
        (t) => !STATEFUL_TYPES.has(t) && NOT_CONSUMING_SIBLINGS[t] === undefined
      );
      expect(missing).toEqual([]);
    });

    it('every exempt sibling is still registered to a consuming class, still off the list, and its own delete still reads no consent', () => {
      for (const [type, { className, deleteModule }] of Object.entries(NOT_CONSUMING_SIBLINGS)) {
        expect(consumingClasses).toContain(className);
        expect(typesRegisteredTo(className)).toContain(type);
        expect(STATEFUL_TYPES.has(type)).toBe(false);
        expect(readFileSync(join(providersDir, deleteModule), 'utf8')).not.toContain(
          'forceDataDelete'
        );
      }
    });
  });

  describe('every published always-stateful type is `always` for every bag', () => {
    // Anchored on the doc table: deriving the expected set from the predicate under test would be
    // vacuous.
    for (const resourceType of typesIn(alwaysTable.rows)) {
      it(`${resourceType} answers 'always' whatever the recorded bag says`, () => {
        expect(STATEFUL_TYPES.has(resourceType)).toBe(true);
        expect(isStatefulRecreateTargetSync(resourceType, {}, undefined)).toBe('always');
        expect(isStatefulRecreateTargetSync(resourceType, undefined, undefined)).toBe('always');
        expect(isStatefulRecreateTargetSync(resourceType, { RetentionInDays: 0 }, undefined)).toBe('always');
        expect(isStatefulRecreateTargetForReplace(resourceType, {}, undefined)).toBe('always');
        expect(isStatefulRecreateTargetForReplace(resourceType, undefined, undefined)).toBe('always');
      });
    }

    it('the anchor is non-empty (floor — an unparsed doc table must not pass vacuously)', () => {
      expect(typesIn(alwaysTable.rows).length).toBeGreaterThanOrEqual(20);
    });

    it('every guard type answers a KNOWN reason kind, so a new kind cannot land unpinned', () => {
      // Several bag shapes are needed, or the retention kind never appears.
      const bags = [{}, { RetentionInDays: 30 }, undefined];
      const kinds = new Set(
        [...STATEFUL_TYPES].flatMap((t) =>
          bags.flatMap((bag) => [
            isStatefulRecreateTargetSync(t, bag, undefined),
            isStatefulRecreateTargetForReplace(t, bag, undefined),
          ])
        )
      );
      expect([...kinds].map(String).sort()).toEqual([
        'always',
        'has-log-events',
        'has-objects',
        'has-retention',
        'null',
      ]);
    });

    it('AWS::KMS::Alias is deliberately NOT guarded — deleting it drops a pointer, not key material', () => {
      expect(STATEFUL_TYPES.has('AWS::KMS::Alias')).toBe(false);
      expect(isStatefulRecreateTargetForReplace('AWS::KMS::Alias', {}, undefined)).toBe(null);
    });

    it('AWS::S3Tables::Namespace is deliberately NOT guarded — AWS refuses to delete a non-empty namespace (#2539)', () => {
      expect(STATEFUL_TYPES.has('AWS::S3Tables::Namespace')).toBe(false);
      expect(isStatefulRecreateTargetSync('AWS::S3Tables::Namespace', {}, undefined)).toBe(null);
      expect(isStatefulRecreateTargetForReplace('AWS::S3Tables::Namespace', {}, undefined)).toBe(null);
      expect(isStatefulRecreateTargetForReplace('AWS::S3Tables::TableBucket', {}, undefined)).toBe('always');
      expect(isStatefulRecreateTargetForReplace('AWS::S3Tables::Table', {}, undefined)).toBe('always');
    });
  });
});

describe('isStatefulRecreateTargetSync (#615)', () => {
  it('returns "always" for unconditional stateful types regardless of properties', () => {
    expect(isStatefulRecreateTargetSync('AWS::DynamoDB::Table', {}, undefined)).toBe('always');
    expect(isStatefulRecreateTargetSync('AWS::RDS::DBInstance', undefined, undefined)).toBe('always');
    expect(isStatefulRecreateTargetSync('AWS::Cognito::UserPool', { UserPoolName: 'x' }, undefined)).toBe(
      'always'
    );
  });

  it('returns null for ephemeral types', () => {
    expect(isStatefulRecreateTargetSync('AWS::Lambda::Function', {}, undefined)).toBe(null);
    expect(isStatefulRecreateTargetSync('AWS::IAM::Role', { RoleName: 'foo' }, undefined)).toBe(null);
    expect(isStatefulRecreateTargetSync('AWS::Unknown::Thing', {}, undefined)).toBe(null);
  });

  describe('AWS::Logs::LogGroup conditional', () => {
    it('returns "has-retention" when RetentionInDays > 0', () => {
      expect(
        isStatefulRecreateTargetSync('AWS::Logs::LogGroup', { RetentionInDays: 7 }, undefined)
      ).toBe('has-retention');
      expect(
        isStatefulRecreateTargetSync('AWS::Logs::LogGroup', { RetentionInDays: 365 }, undefined)
      ).toBe('has-retention');
    });

    it('DEFERS (null) when RetentionInDays is 0 or absent — issue #2558', () => {
      expect(isStatefulRecreateTargetSync('AWS::Logs::LogGroup', {}, undefined)).toBe(null);
      expect(
        isStatefulRecreateTargetSync('AWS::Logs::LogGroup', { LogGroupName: 'x' }, undefined)
      ).toBe(null);
      expect(
        isStatefulRecreateTargetSync('AWS::Logs::LogGroup', { RetentionInDays: 0 }, undefined)
      ).toBe(null);
    });

    it('defers when properties is undefined', () => {
      expect(isStatefulRecreateTargetSync('AWS::Logs::LogGroup', undefined, undefined)).toBe(null);
    });

    describe('which bag, and which value, the has-retention positive reads (#2521)', () => {
      it('coerces a CloudFormation-legal STRING retention', () => {
        expect(
          isStatefulRecreateTargetSync('AWS::Logs::LogGroup', { RetentionInDays: '30' }, undefined)
        ).toBe('has-retention');
        expect(
          isStatefulRecreateTargetSync('AWS::Logs::LogGroup', undefined, { RetentionInDays: '30' })
        ).toBe('has-retention');
      });

      it('reads a retention that lives ONLY in observedProperties', () => {
        expect(
          isStatefulRecreateTargetSync(
            'AWS::Logs::LogGroup',
            { LogGroupName: 'x' },
            { LogGroupName: 'x', RetentionInDays: 90 }
          )
        ).toBe('has-retention');
      });

      it('reads a retention that lives ONLY in properties, even against a ZERO observed one', () => {
        expect(
          isStatefulRecreateTargetSync(
            'AWS::Logs::LogGroup',
            { RetentionInDays: 30 },
            { RetentionInDays: 0 }
          )
        ).toBe('has-retention');
        expect(
          isStatefulRecreateTargetForReplace(
            'AWS::Logs::LogGroup',
            { RetentionInDays: 30 },
            { RetentionInDays: 0 }
          )
        ).toBe('has-retention');
      });

      it('DEFERS when NEITHER bag proves a positive retention', () => {
        expect(
          isStatefulRecreateTargetSync(
            'AWS::Logs::LogGroup',
            { LogGroupName: 'x' },
            { LogGroupName: 'x', RetentionInDays: 0 }
          )
        ).toBe(null);
        expect(
          isStatefulRecreateTargetForReplace(
            'AWS::Logs::LogGroup',
            { LogGroupName: 'x' },
            { LogGroupName: 'x', RetentionInDays: 0 }
          )
        ).toBe('has-log-events');
      });

      it('does NOT read an unusable value as a retention', () => {
        // Keep `true` and `[30]`: only they discriminate against a bare Number(), which gives 1
        // and 30.
        for (const value of ['', '   ', 'abc', true, [], {}, null, [30]]) {
          expect(
            isStatefulRecreateTargetSync(
              'AWS::Logs::LogGroup',
              { RetentionInDays: value },
              { RetentionInDays: value }
            ),
            `RetentionInDays: ${JSON.stringify(value)} must not prove a retention`
          ).toBe(null);
        }
      });
    });
  });

  describe('AWS::S3::Bucket conditional', () => {
    it('returns null at sync time — the live ListObjectsV2 probe runs in the deploy engine', () => {
      expect(isStatefulRecreateTargetSync('AWS::S3::Bucket', { BucketName: 'foo' }, undefined)).toBe(null);
      expect(isStatefulRecreateTargetSync('AWS::S3::Bucket', undefined, undefined)).toBe(null);
    });
  });
});

describe('renderStatefulReason', () => {
  it('produces user-readable strings for each reason', () => {
    expect(renderStatefulReason('always')).toMatch(/destroy loses all data/);
    expect(renderStatefulReason('has-objects')).toMatch(/not provably empty/);
    expect(renderStatefulReason('has-retention')).toMatch(/retains data/);
    expect(renderStatefulReason('has-log-events')).toMatch(/not provably empty/);
    expect(renderStatefulReason(null)).toBe('(not stateful)');
    expect(renderStatefulReason('has-log-events')).not.toMatch(/is non-empty/);
    expect(renderStatefulReason('has-objects')).not.toMatch(/is non-empty/);
  });
});

describe('isStatefulRecreateTargetForReplace (--replace mid-deploy, no async probe)', () => {
  it('treats a deferred S3 bucket as stateful (cannot probe emptiness mid-deploy)', () => {
    expect(isStatefulRecreateTargetForReplace('AWS::S3::Bucket', { BucketName: 'foo' }, undefined)).toBe(
      'has-objects'
    );
    expect(isStatefulRecreateTargetForReplace('AWS::S3::Bucket', undefined, undefined)).toBe('has-objects');
  });

  it('matches the sync variant for always-stateful types', () => {
    expect(isStatefulRecreateTargetForReplace('AWS::DynamoDB::Table', {}, undefined)).toBe('always');
    expect(isStatefulRecreateTargetForReplace('AWS::RDS::DBInstance', {}, undefined)).toBe('always');
  });

  it('a type\'s STATEFULNESS never depends on the bags — the invariant recreate-confirm-prompt.ts rests on', () => {
    // Keep both LogGroup polarities and both S3 shapes: only those types compute their reason from
    // the bag.
    const bags: ReadonlyArray<Record<string, unknown> | undefined> = [
      undefined,
      {},
      { RetentionInDays: 30 },
      { RetentionInDays: 0 },
      { RetentionInDays: '30' },
      { RetentionInDays: 'abc' },
      { BucketName: 'b' },
    ];
    const varying: string[] = [];
    let pairs = 0;
    for (const resourceType of [
      ...STATEFUL_TYPES,
      'AWS::Lambda::Function',
      'AWS::IAM::Role',
      'AWS::Glue::SecurityConfiguration',
    ]) {
      const nullness = new Set<boolean>();
      for (const recorded of bags) {
        for (const observed of bags) {
          pairs++;
          nullness.add(isStatefulRecreateTargetForReplace(resourceType, recorded, observed) === null);
        }
      }
      if (nullness.size > 1) varying.push(resourceType);
    }
    expect(bags).toHaveLength(7);
    expect(pairs).toBeGreaterThanOrEqual(7 * 7 * 100);
    expect(
      varying,
      'these types answer null for some bags and non-null for others, so ' +
        "recreate-confirm-prompt.ts's bag-free call can no longer be trusted to " +
        'produce the same **DATA LOSS** verdict the guard would'
    ).toEqual([]);
  });

  it('keeps the sync verdict for a LogGroup the recorded retention already settles', () => {
    expect(
      isStatefulRecreateTargetForReplace('AWS::Logs::LogGroup', { RetentionInDays: 30 }, undefined)
    ).toBe('has-retention');
  });

  it('treats a deferred LogGroup as stateful (cannot probe log streams mid-deploy) — issue #2558', () => {
    for (const bag of [
      {},
      { LogGroupName: 'x' },
      { RetentionInDays: 0 },
      { LogGroupName: 'x', RetentionInDays: 0 },
      undefined,
    ]) {
      expect(isStatefulRecreateTargetForReplace('AWS::Logs::LogGroup', bag, undefined)).toBe(
        'has-log-events'
      );
    }
  });

  it('returns null for non-stateful types (replace freely)', () => {
    expect(isStatefulRecreateTargetForReplace('AWS::Glue::SecurityConfiguration', {}, undefined)).toBe(null);
    expect(isStatefulRecreateTargetForReplace('AWS::ECS::TaskDefinition', {}, undefined)).toBe(null);
  });
});
