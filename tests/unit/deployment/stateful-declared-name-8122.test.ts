/**
 * go-to-k/cdkd#8122: the stateful replacement refusal (`STATEFUL_REPLACE_BLOCKED`)
 * advised "Re-run with --force-stateful-recreation" for a resource whose
 * template declares its physical name. The flag confirms a CREATE-FIRST
 * replacement, which then asks AWS for the name the old resource still holds
 * and collides (`NAMED_REPLACEMENT_COLLISION`): two failed deploys to learn
 * what one message can say.
 *
 * Generated over every stateful type x {name declared and kept, name absent,
 * name changed}, so a type whose name property the hint table misses, or a
 * refusal arm that advises the bare flag beside a kept name, fails here.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import {
  declaredNamePropertyFor,
  keptDeclaredName,
  replaceFreesKeptName,
} from '../../../src/deployment/deploy-engine/update-replace/declared-name.js';
import { STATEFUL_TYPES } from '../../../src/provisioning/stateful-types.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import type {
  PropertyChange,
  ResourceChange,
  ResourceState,
  StackState,
} from '../../../src/types/state.js';
import { refuseStatefulReplaceResourceTargets } from '../../../src/deployment/replace-resource-targets.js';
import { findTopLevelRequiredViolation } from '../../../src/provisioning/top-level-required.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(repoRoot, 'tests', 'fixtures', name), 'utf8')) as Record<
    string,
    unknown
  >;
const PRIMARY = fixture('cfn-primary-identifiers.json').primaryIdentifiers as Record<
  string,
  string[]
>;
const CREATE_ONLY = fixture('cfn-registry-create-only-paths.json').types as Record<
  string,
  string[][]
>;
const READ_ONLY = fixture('cfn-registry-read-only-paths.json').types as Record<string, string[][]>;

const topLevel = (paths: string[][] | undefined): Set<string> =>
  new Set((paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!));

/**
 * The derived population: a stateful type whose primary identifier is ONE
 * create-only property the template sets (not read-only). A declared value
 * is then the physical id, so a replacement keeping it collides.
 */
function derivedNameProperty(resourceType: string): string | undefined {
  const primary = PRIMARY[resourceType];
  if (primary?.length !== 1) return undefined;
  const [property] = primary as [string];
  return topLevel(CREATE_ONLY[resourceType]).has(property) &&
    !topLevel(READ_ONLY[resourceType]).has(property)
    ? property
    : undefined;
}

describe('the hint table covers every stateful type the schema names', () => {
  const derived = [...STATEFUL_TYPES]
    .map((t) => [t, derivedNameProperty(t)] as const)
    .filter((row): row is readonly [string, string] => row[1] !== undefined);

  it('derives a real population (floor)', () => {
    // 2026-12-12: 40 of the stateful types.
    expect(derived.length).toBeGreaterThanOrEqual(35);
  });

  it.each(derived)('%s names %s', (resourceType, property) => {
    expect(declaredNamePropertyFor(resourceType)).toBe(property);
  });

  it('every name the table gives a stateful type is a create-only property', () => {
    // Unique names the type renames in place: a replacement for another
    // property's sake still asks for the name the old resource holds.
    const renamedInPlace = new Set(['AWS::CodeCommit::Repository']);
    for (const resourceType of STATEFUL_TYPES) {
      const property = declaredNamePropertyFor(resourceType);
      if (property === undefined || renamedInPlace.has(resourceType)) continue;
      expect(topLevel(CREATE_ONLY[resourceType]), resourceType).toContain(property);
    }
  });

  it('a Cognito user pool name is not unique, so it names no collision', () => {
    expect(declaredNamePropertyFor('AWS::Cognito::UserPool')).toBeUndefined();
  });
});

describe('the hint table never decides a refusal, proof or deletion', () => {
  it('is imported by the two refusals, the collision message and what --accept keeps alone', () => {
    const hintTable = join(
      repoRoot,
      'src/deployment/deploy-engine/update-replace/declared-name.js'
    );
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith('.ts')) {
          // Resolved, because another module may share the file name.
          const imports = readFileSync(path, 'utf8').matchAll(/from '([^']*declared-name\.js)'/g);
          if ([...imports].some(([, from]) => join(dir, from!) === hintTable)) {
            importers.push(relative(repoRoot, path));
          }
        }
      }
    };
    walk(join(repoRoot, 'src'));
    expect(importers.sort()).toEqual([
      // Only makes `drift --accept` keep a recorded attribute, with a warning.
      join('src', 'cli', 'commands', 'drift', 'accept-attributes.ts'),
      // Only words the collision error, after the holder proof has decided.
      join('src', 'deployment', 'deploy-engine', 'update-replace', 'create-first.ts'),
      join('src', 'deployment', 'deploy-engine', 'update-replace', 'preflight.ts'),
      join('src', 'deployment', 'replace-resource-targets.ts'),
    ]);
  });
});

/** A record no conditional arm of the guard clears, with no protection. */
function record(resourceType: string): ResourceState {
  return {
    physicalId: 'old-id',
    resourceType,
    properties: {},
  } as ResourceState;
}

const IMMUTABLE = 'SomeImmutableProperty';

function refusal(input: {
  resourceType: string;
  desired: Record<string, unknown>;
  renamed?: string;
  replace?: boolean;
  currentProps?: Record<string, unknown>;
  replacing?: string;
}): string | undefined {
  const change: ResourceChange = {
    logicalId: 'Res',
    changeType: 'UPDATE',
    resourceType: input.resourceType,
    desiredProperties: input.desired,
    propertyChanges: [
      { path: input.replacing ?? IMMUTABLE, oldValue: 'a', newValue: 'b', requiresReplacement: true },
      ...(input.renamed === undefined
        ? []
        : [{ path: input.renamed, oldValue: 'old-name', newValue: 'new-name', requiresReplacement: true }]),
    ],
  } as ResourceChange;
  try {
    refuseStatefulPropertyReplacement(
      { forceStatefulRecreation: false, replace: input.replace === true, stackRegion: 'us-east-1' },
      {
        change,
        currentProps: input.currentProps ?? {},
        currentResource: record(input.resourceType),
        logicalId: 'Res',
        oldResourceType: input.resourceType,
        resourceType: input.resourceType,
        typeChanged: false,
      }
    );
    return undefined;
  } catch (error) {
    if (!(error instanceof CdkdError) || error.code !== 'STATEFUL_REPLACE_BLOCKED') throw error;
    return error.message;
  }
}

const BARE_FLAG = 'Re-run with --force-stateful-recreation';
const NAMED_ARM = '--force-stateful-recreation alone cannot replace it';

describe('every stateful type x {named, unnamed, renamed}', () => {
  const rows = [...STATEFUL_TYPES].map((t) => [t, declaredNamePropertyFor(t)] as const);
  const named = rows.filter((row): row is readonly [string, string] => row[1] !== undefined);

  it('covers a real population (floor)', () => {
    // 2026-12-12: 54.
    expect(named.length).toBeGreaterThanOrEqual(50);
  });

  it.each(named)('%s with %s declared and kept: names the collision', (resourceType, property) => {
    const message = refusal({ resourceType, desired: { [property]: 'kept-name', [IMMUTABLE]: 'b' } });
    expect(message).toBeDefined();
    // A measured kept-name row words the same collision its own way.
    if (message!.includes('it replaces only when the name changes too')) return;
    expect(message).toContain(NAMED_ARM);
    expect(message).toContain(`declares ${property}`);
    // A name the schema requires cannot be removed.
    const required = findTopLevelRequiredViolation(resourceType, {}, undefined)?.missing ?? [];
    expect(message).toContain(
      `To replace it, ${required.includes(property) ? 'change' : 'change or remove'} ${property} as well`
    );
    expect(message).not.toContain(BARE_FLAG);
  });

  it.each(rows)('%s with no name declared: advises the flag', (resourceType) => {
    const message = refusal({ resourceType, desired: { [IMMUTABLE]: 'b' } });
    expect(message).toBeDefined();
    if (message!.includes('it replaces only when the name changes too')) return;
    expect(message).not.toContain(NAMED_ARM);
    expect(message).toContain(BARE_FLAG);
  });

  it.each(named)('%s with %s changed too: advises the flag', (resourceType, property) => {
    const message = refusal({
      resourceType,
      desired: { [property]: 'new-name', [IMMUTABLE]: 'b' },
      renamed: property,
    });
    expect(message).toBeDefined();
    if (message!.includes('it replaces only when the name changes too')) return;
    expect(message).not.toContain(NAMED_ARM);
    expect(message).toContain(BARE_FLAG);
  });

  // `--replace` deletes first only where the holder proof knows the name.
  it.each(named)('%s under --replace: the flag only where the delete-first retry frees the name', (resourceType, property) => {
    const message = refusal({
      resourceType,
      desired: { [property]: 'kept-name', [IMMUTABLE]: 'b' },
      replace: true,
    });
    expect(message).toBeDefined();
    if (message!.includes('it replaces only when the name changes too')) return;
    if (replaceFreesKeptName(resourceType)) {
      expect(message).not.toContain(NAMED_ARM);
      expect(message).toContain(BARE_FLAG);
    } else {
      expect(message).toContain(NAMED_ARM);
    }
  });

  it('--replace covers both sides', () => {
    expect(replaceFreesKeptName('AWS::RDS::DBInstance')).toBe(true);
    // go-to-k/cdkd#8124 keyed the replication group on a measured name key.
    expect(replaceFreesKeptName('AWS::ElastiCache::ReplicationGroup')).toBe(true);
    // A stateful type left without a measured key still cannot be freed.
    expect(replaceFreesKeptName('AWS::Timestream::Database')).toBe(false);
  });

  it('a measured kept-name row keeps its own sentence, not the declared-name arm', () => {
    const message = refusal({
      resourceType: 'AWS::CloudFront::KeyValueStore',
      desired: { Name: 'kvs', ImportSource: { SourceType: 'S3', SourceArn: 'arn' } },
      replacing: 'ImportSource',
    });
    expect(message).toContain('it replaces only when the name changes too');
    expect(message).not.toContain('declares Name');
  });
});

describe('keptDeclaredName', () => {
  const change = (desired: Record<string, unknown>, paths: string[] = []): ResourceChange =>
    ({
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      desiredProperties: desired,
      propertyChanges: paths.map((path) => ({ path, oldValue: 'a', newValue: 'b', requiresReplacement: true })),
    }) as ResourceChange;

  it('reads BucketNamePrefix as a declared bucket name', () => {
    expect(keptDeclaredName(change({ BucketNamePrefix: 'p' }), 'AWS::S3::Bucket', 'AWS::S3::Bucket')).toBe(
      'BucketNamePrefix'
    );
  });

  it('a changed BucketNamePrefix moves the name', () => {
    expect(
      keptDeclaredName(change({ BucketNamePrefix: 'p' }, ['BucketNamePrefix']), 'AWS::S3::Bucket', 'AWS::S3::Bucket')
    ).toBeUndefined();
  });

  it('an empty or null name is no declared name', () => {
    for (const value of ['', null]) {
      expect(keptDeclaredName(change({ BucketName: value }), 'AWS::S3::Bucket', 'AWS::S3::Bucket')).toBeUndefined();
    }
  });

  it('reads a nested Glue name, and a nested change beside it keeps it', () => {
    const glue = (desired: Record<string, unknown>, pcs: PropertyChange[] = []) =>
      keptDeclaredName({ desiredProperties: desired, propertyChanges: pcs }, 'AWS::Glue::Database', 'AWS::Glue::Database');
    expect(glue({ DatabaseInput: { Name: 'db' } })).toBe('DatabaseInput.Name');
    expect(
      glue({ DatabaseInput: { Name: 'db', LocationUri: 's3://b' } }, [
        { path: 'DatabaseInput', oldValue: { Name: 'db' }, newValue: { Name: 'db', LocationUri: 's3://b' } } as PropertyChange,
      ])
    ).toBe('DatabaseInput.Name');
    expect(
      glue({ DatabaseInput: { Name: 'db2' } }, [
        { path: 'DatabaseInput', oldValue: { Name: 'db' }, newValue: { Name: 'db2' } } as PropertyChange,
      ])
    ).toBeUndefined();
  });

  it('a scope move gives the name a new place (Timestream table in another database)', () => {
    const table = (pcs: PropertyChange[]) =>
      keptDeclaredName(
        { desiredProperties: { TableName: 't', DatabaseName: 'd2' }, propertyChanges: pcs },
        'AWS::Timestream::Table',
        'AWS::Timestream::Table'
      );
    expect(table([])).toBe('TableName');
    expect(table([{ path: 'DatabaseName', oldValue: 'd1', newValue: 'd2' } as PropertyChange])).toBeUndefined();
  });

  it('a case-only rename on a case-folding type keeps the name', () => {
    const rds = (oldValue: string, newValue: string) =>
      keptDeclaredName(
        {
          desiredProperties: { DBInstanceIdentifier: newValue },
          propertyChanges: [{ path: 'DBInstanceIdentifier', oldValue, newValue } as PropertyChange],
        },
        'AWS::RDS::DBInstance',
        'AWS::RDS::DBInstance'
      );
    expect(rds('mydb', 'MyDb')).toBe('DBInstanceIdentifier');
    expect(rds('mydb', 'otherdb')).toBeUndefined();
  });

  it('a name change carrying no values reads as moved', () => {
    expect(
      keptDeclaredName(
        { desiredProperties: { BucketName: 'b' }, propertyChanges: [{ path: 'BucketName' } as PropertyChange] },
        'AWS::S3::Bucket',
        'AWS::S3::Bucket'
      )
    ).toBeUndefined();
  });

  it('a Type change keeps no name (two name spaces)', () => {
    expect(
      keptDeclaredName(change({ BucketName: 'b' }), 'AWS::S3Express::DirectoryBucket', 'AWS::S3::Bucket')
    ).toBeUndefined();
  });
});

describe('the recorded-protection arm', () => {
  it('names the declared-name collision beside the protection note', () => {
    const message = refusal({
      resourceType: 'AWS::RDS::DBInstance',
      desired: { DBInstanceIdentifier: 'db', [IMMUTABLE]: 'b' },
      currentProps: { DeletionProtection: true },
    });
    expect(message).toContain('The template also declares DBInstanceIdentifier');
  });
});

describe('the --replace-resource pre-flight (create-first too)', () => {
  const run = (properties: Record<string, unknown>, recorded: Record<string, unknown>): string => {
    try {
      refuseStatefulReplaceResourceTargets({
        targetIds: ['Group'],
        state: {
          resources: {
            Group: { physicalId: 'g', resourceType: 'AWS::ElastiCache::ReplicationGroup', properties: recorded },
          },
        } as unknown as StackState,
        template: { Resources: { Group: { Type: 'AWS::ElastiCache::ReplicationGroup', Properties: properties } } },
        forceStatefulRecreation: false,
        replace: false,
      });
    } catch (error) {
      if (error instanceof CdkdError && error.code === 'STATEFUL_REPLACE_BLOCKED') return error.message;
      throw error;
    }
    return '';
  };

  it('names a declared, kept name', () => {
    expect(run({ ReplicationGroupId: 'g' }, { ReplicationGroupId: 'g' })).toContain(
      'the template declares ReplicationGroupId'
    );
  });

  it('says nothing more for an undeclared or renamed one', () => {
    expect(run({}, {})).not.toContain('the template declares');
    expect(run({ ReplicationGroupId: 'g2' }, { ReplicationGroupId: 'g' })).not.toContain('the template declares');
  });
});

describe('a name the schema requires is never advised to be removed (#8875)', () => {
  const advice = (resourceType: string, property: string): string =>
    findTopLevelRequiredViolation(resourceType, {}, undefined)?.missing.includes(property)
      ? 'change it as well'
      : 'change or remove it as well';

  it.each([
    ['AWS::Wisdom::KnowledgeBase', 'Name', 'change it as well'],
    ['AWS::DynamoDB::Table', 'TableName', 'change or remove it as well'],
  ])('--replace-resource on %s', (resourceType, property, expected) => {
    const Properties = { [property]: 'kept' };
    expect(() =>
      refuseStatefulReplaceResourceTargets({
        targetIds: ['Res'],
        state: {
          resources: { Res: { physicalId: 'old', resourceType, properties: Properties } },
        } as unknown as StackState,
        template: { Resources: { Res: { Type: resourceType, Properties } } },
        forceStatefulRecreation: false,
        replace: false,
      })
    ).toThrow(`collide on: ${expected}`);
  });

  it('a nested name may be removed although its block is required', () => {
    const message = refusal({
      resourceType: 'AWS::Glue::Database',
      desired: { DatabaseInput: { Name: 'db' }, [IMMUTABLE]: 'b' },
    });
    expect(message).toContain('To replace it, change or remove DatabaseInput.Name as well');
  });

  it('a protected resource', () => {
    const seen = new Set<string>();
    for (const resourceType of STATEFUL_TYPES) {
      const property = declaredNamePropertyFor(resourceType);
      if (property === undefined) continue;
      const message = refusal({
        resourceType,
        desired: { [property]: 'kept-name', [IMMUTABLE]: 'b' },
        currentProps: { DeletionProtection: true, DeletionProtectionEnabled: true },
      });
      if (!message?.includes('The template also declares')) continue;
      seen.add(advice(resourceType, property));
      expect(message, resourceType).toContain(`collide on: ${advice(resourceType, property)}`);
    }
    // Today no stateful type has both a protection flag and a required name.
    expect(seen).toContain('change or remove it as well');
  });
});
