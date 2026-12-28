/**
 * Every `DescribeType`-backed resolver answers a FAILED lookup from cdkd's
 * committed registry snapshot, or says in {@link RESOLVERS} why it must not
 * (go-to-k/cdkd#8015).
 *
 * The defect is a MISSING failure branch: #8007 (create-only), #8009
 * (read-only) and #8015 (the `try` write-only variant) were one shape found
 * three times, a throttle past the retries read as "unknown" or "none" while a
 * committed snapshot knew the answer. So the subject is the population:
 *
 * 1. An AST scan finds every exported function of `src/` that reaches
 *    `describeTypeWithThrottleRetry` / `scheduleDescribeType` within its own
 *    file (directly, through a same-file helper, or as a default argument). The
 *    set must equal {@link RESOLVERS}' keys, so a new resolver fails here until
 *    it is classified.
 * 2. Each `snapshot` row is called with every `DescribeType` call failing, for
 *    a type the snapshot carries, and must return the snapshot's answer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
// `typescript-v6` is an npm alias of typescript@6 (see the sibling AST tests).
import ts from 'typescript-v6';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockSend } }),
}));

import { describeTypeRetryDelays } from '../../../src/provisioning/describe-type.js';
import {
  clearCreateOnlyPropertiesCache,
  getCreateOnlyPropertyPaths,
} from '../../../src/provisioning/create-only-properties.js';
import {
  clearReadOnlyPropertiesCache,
  getReadOnlyPropertyPaths,
} from '../../../src/provisioning/read-only-properties.js';
import {
  clearWriteOnlyPropertiesCache,
  getTopLevelWriteOnlyProperties,
  tryGetTopLevelWriteOnlyProperties,
} from '../../../src/provisioning/write-only-properties.js';
import {
  applyStackTagsToTemplate,
  clearStackTagTargetCache,
  getStackTagTarget,
  prepareStackTags,
} from '../../../src/provisioning/stack-tag-targets.js';
import {
  cachedTypeSchemaInfo,
  fetchPrimaryIdentifier,
} from '../../../src/cli/commands/export/type-schema.js';
import {
  clearPrimaryIdentifierCache,
  getPrimaryIdentifierFields,
} from '../../../src/provisioning/cc-import-identifier.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { readOnlyPathsFromSegments } from '../../../src/provisioning/read-only-paths.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const SRC_ROOT = new URL('../../../src', import.meta.url).pathname;
const SEEDS = new Set(['describeTypeWithThrottleRetry', 'scheduleDescribeType']);

type Row =
  | {
      kind: 'snapshot';
      /** The resolver's answer with every DescribeType call failing. */
      call: () => Promise<unknown>;
      /** The answer derived from the committed snapshot alone. */
      expected: () => unknown;
    }
  | { kind: 'no-snapshot'; reason: string };

const SQS = 'AWS::SQS::Queue';
const CONNECTION = 'AWS::Events::Connection';
// A Cloud Control routed type with a composite identifier: the snapshot must
// keep the schema's ORDER, which Cloud Control joins the identifier in (#8359).
const PRIMARY_ID_TYPE = 'AWS::EC2::VPCCidrBlock';
const rejectingClient = { send: mockSend } as unknown as AwsClients['cloudFormation'];
const writeOnlyTopLevel = (type: string): ReadonlySet<string> =>
  new Set(WRITE_ONLY_PATHS_SNAPSHOT.get(type)!.map((path) => path[0]!));
const snapshotFields = (type: string): string[] =>
  PRIMARY_IDENTIFIER_SNAPSHOT.get(type)!.map((p) => p.replace(/^\/properties\//, ''));
const primaryIdentifierFromSnapshot = (type: string): unknown => ({
  fields: snapshotFields(type),
  importSupport: 'unknown',
});
// Every type is walked by stack-tag-fallback-class-9603.test.ts.
const HOSTED_ZONE = 'AWS::Route53::HostedZone';
const tagTemplate = (): CloudFormationTemplate => ({
  Resources: { Zone: { Type: HOSTED_ZONE, Properties: {} } },
});

/** `<file under src>#<export>` -> how its failed lookup answers. */
const RESOLVERS: Record<string, Row> = {
  'provisioning/create-only-properties.ts#getCreateOnlyPropertyPaths': {
    kind: 'snapshot',
    call: async () => getCreateOnlyPropertyPaths(SQS),
    // `withSpecReplacementPaths` may add measured rows: the snapshot's paths
    // must all be there.
    expected: () => expect.arrayContaining(CREATE_ONLY_PATHS_SNAPSHOT.get(SQS)!.map((p) => [...p])),
  },
  'provisioning/create-only-properties.ts#prefetchCreateOnlyPropertyPaths': {
    kind: 'no-snapshot',
    reason: 'answers nothing: it warms the cache getCreateOnlyPropertyPaths reads',
  },
  'provisioning/cc-model-validation-empty-key-retry.ts#schemaRemovableMembers': {
    kind: 'no-snapshot',
    reason:
      'removability needs the FULL schema (maps, required members), which no committed snapshot ' +
      'carries; undefined removes nothing, so a failed lookup sends the patch as before (#8078)',
  },
  'provisioning/cc-model-validation-empty-key-retry.ts#schemaNamedRemovableMembers': {
    kind: 'no-snapshot',
    reason:
      'the same FULL-schema guard as schemaRemovableMembers, any optional member; undefined ' +
      're-sends nothing, so a failed lookup propagates the refusal as before (#8165)',
  },
  'provisioning/cc-model-validation-empty-key-retry.ts#schemaReplaceableKeys': {
    kind: 'no-snapshot',
    reason:
      'the same FULL-schema lookup, top-level keys outside create-only / read-only / write-only ' +
      'pointers; undefined re-sends no declared spelling, so a failed lookup propagates the ' +
      'refusal as before (#8168)',
  },
  'provisioning/cc-model-validation-empty-key-retry.ts#sendWithEmptyKeyRetry': {
    kind: 'no-snapshot',
    reason:
      'reaches DescribeType only through schemaRemovableMembers (#8078), ' +
      'schemaNamedRemovableMembers (#8165) and schemaReplaceableKeys (#8168)',
  },
  'provisioning/cc-read-model-refusals.ts#readModelSchema': {
    kind: 'no-snapshot',
    reason:
      'the FULL schema (required members, the tag property) after a refusal; undefined corrects ' +
      'nothing, so a failed lookup propagates the refusal (#8873)',
  },
  'provisioning/read-only-properties.ts#getReadOnlyPropertyPaths': {
    kind: 'snapshot',
    call: async () => getReadOnlyPropertyPaths(SQS),
    expected: () => readOnlyPathsFromSegments(READ_ONLY_PATHS_SNAPSHOT.get(SQS)!).paths,
  },
  'provisioning/read-only-properties.ts#getTopLevelReadOnlyProperties': {
    kind: 'no-snapshot',
    reason:
      'a top-level certification: its undefined arm fails closed (a Cloud Control identifier ' +
      'is not unique, so the resource is kept), and a capture lagging AWS would change that (#8012)',
  },
  'provisioning/read-only-properties.ts#getTopLevelAttributeNames': {
    kind: 'no-snapshot',
    reason: 'a top-level certification: undefined masks every attribute of an import (#8012)',
  },
  'provisioning/read-only-properties.ts#getTopLevelDeployAttributeNames': {
    kind: 'no-snapshot',
    reason:
      'a top-level certification: undefined keeps the model so Fn::GetAtt works without ' +
      'DescribeType (#2925, #8012)',
  },
  'provisioning/write-only-properties.ts#getTopLevelWriteOnlyProperties': {
    kind: 'snapshot',
    call: async () => getTopLevelWriteOnlyProperties(CONNECTION),
    expected: () => writeOnlyTopLevel(CONNECTION),
  },
  'provisioning/write-only-properties.ts#tryGetTopLevelWriteOnlyProperties': {
    kind: 'snapshot',
    call: async () => tryGetTopLevelWriteOnlyProperties(CONNECTION),
    expected: () => writeOnlyTopLevel(CONNECTION),
  },
  'provisioning/write-only-properties.ts#tryGetLiveTopLevelWriteOnlyProperties': {
    kind: 'no-snapshot',
    reason:
      'drift --revert asks it twice, then answers from the snapshot itself and warns (#7240; ' +
      'drift-revert-write-only-lookup-failed-7240.test.ts)',
  },
  'provisioning/stack-tag-targets.ts#getStackTagTarget': {
    kind: 'snapshot',
    call: async () => getStackTagTarget(HOSTED_ZONE),
    expected: () => ({ kind: 'apply', property: 'HostedZoneTags', shape: 'array' }),
  },
  'provisioning/stack-tag-targets.ts#prepareStackTags': {
    kind: 'snapshot',
    call: async () =>
      (await prepareStackTags(tagTemplate(), { team: 'a' }, () => {})({})).Resources['Zone']!
        .Properties?.['HostedZoneTags'],
    expected: () => [{ Key: 'team', Value: 'a' }],
  },
  'provisioning/stack-tag-targets.ts#applyStackTagsToTemplate': {
    kind: 'snapshot',
    call: async () =>
      (await applyStackTagsToTemplate(tagTemplate(), { team: 'a' }, () => {})).Resources['Zone']!
        .Properties?.['HostedZoneTags'],
    expected: () => [{ Key: 'team', Value: 'a' }],
  },
  'cli/commands/export/type-schema.ts#fetchPrimaryIdentifier': {
    kind: 'snapshot',
    call: async () => fetchPrimaryIdentifier(PRIMARY_ID_TYPE, rejectingClient),
    expected: () => primaryIdentifierFromSnapshot(PRIMARY_ID_TYPE),
  },
  'cli/commands/export/type-schema.ts#cachedTypeSchemaInfo': {
    kind: 'snapshot',
    call: async () => cachedTypeSchemaInfo(PRIMARY_ID_TYPE, rejectingClient, new Map()),
    expected: () => primaryIdentifierFromSnapshot(PRIMARY_ID_TYPE),
  },
  'provisioning/cc-import-identifier.ts#getPrimaryIdentifierFields': {
    kind: 'snapshot',
    call: async () => getPrimaryIdentifierFields(PRIMARY_ID_TYPE),
    expected: () => snapshotFields(PRIMARY_ID_TYPE),
  },
  'cli/commands/diff-recursive/preflight-refusals.ts#previewTemplatePreflightRefusals': {
    kind: 'no-snapshot',
    reason:
      "reads DescribeType only as the undeclared-properties check's shared reader, whose live " +
      'lookups CONFIRM what the snapshot nominates, as on the deploy path',
  },
  'provisioning/undeclared-properties.ts#liveRegistrySchemaProperties': {
    kind: 'no-snapshot',
    reason:
      'the live lookup CONFIRMS what the snapshot nominates: a failure must not refuse a ' +
      'property AWS published after the capture',
  },
  'provisioning/undeclared-properties.ts#validateUndeclaredProperties': {
    kind: 'no-snapshot',
    reason: 'reaches DescribeType only through liveRegistrySchemaProperties (its default)',
  },
  'provisioning/nested-undeclared-properties.ts#liveRegistryClosedObjects': {
    kind: 'no-snapshot',
    reason:
      'the live lookup CONFIRMS what the snapshot nominates: a failure must not refuse a ' +
      'nested member AWS published after the capture',
  },
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (path.endsWith('.ts') && !path.endsWith('.generated.ts')) out.push(path);
  }
  return out;
}

/**
 * The exported names of one source file that reach a seed within the file:
 * directly, through a same-file helper, or as a default argument. A seed
 * imported under an alias counts (`import { describeTypeWithThrottleRetry as
 * dt }`), as does a namespace import's member. Exports are top-level
 * functions, consts and CLASSES (a class reaching a seed is reported under its
 * own name, so a resolver method cannot slip past), each under the name an
 * `export { local as name }` list gives it.
 */
function resolversIn(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const seeds = new Set(SEEDS);
  const bodies = new Map<string, ts.Node>();
  /** local name -> the names it is exported under. */
  const exportedAs = new Map<string, Set<string>>();
  const exportUnder = (local: string, name: string): void => {
    if (!exportedAs.has(local)) exportedAs.set(local, new Set());
    exportedAs.get(local)!.add(name);
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (SEEDS.has(imported)) seeds.add(element.name.text);
        }
      }
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (statement.moduleSpecifier === undefined && clause !== undefined && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          exportUnder((element.propertyName ?? element.name).text, element.name.text);
        }
      }
      continue;
    }
    const isExported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      bodies.set(statement.name.text, statement);
      if (isExported) exportUnder(statement.name.text, statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
        bodies.set(declaration.name.text, declaration.initializer);
        if (isExported) exportUnder(declaration.name.text, declaration.name.text);
      }
    }
  }
  const mentions = new Map<string, Set<string>>();
  for (const [name, node] of bodies) {
    const names = new Set<string>();
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) names.add(n.text);
      ts.forEachChild(n, visit);
    };
    visit(node);
    mentions.set(name, names);
  }
  const reaches = new Set(
    [...mentions].filter(([, names]) => [...names].some((n) => seeds.has(n))).map(([n]) => n)
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, names] of mentions) {
      if (!reaches.has(name) && [...names].some((n) => reaches.has(n))) {
        reaches.add(name);
        grew = true;
      }
    }
  }
  return [...reaches].flatMap((local) => [...(exportedAs.get(local) ?? [])]).sort();
}

/** Every `<file under src>#<export>` {@link resolversIn} finds. */
function discoverResolvers(): string[] {
  const found: string[] = [];
  for (const file of sourceFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file);
    if (rel === 'provisioning/describe-type.ts') continue;
    const text = readFileSync(file, 'utf8');
    if (![...SEEDS].some((seed) => text.includes(seed))) continue;
    for (const name of resolversIn(file, text)) found.push(`${rel}#${name}`);
  }
  return found.sort();
}

/** `<file under src>.<field>` for each answer beside `Schema` -> what a failed lookup says instead. */
const OTHER_ANSWERS: Record<string, string> = {
  'provisioning/create-only-properties.ts.ProvisioningType':
    'NO_UPDATE_HANDLER_TYPES (every type: stack-tag-fallback-class-9603.test.ts)',
  'cli/commands/export/type-schema.ts.ProvisioningType': "importSupport 'unknown', never a refusal",
};
const RESPONSE_FIELD =
  /\.(ProvisioningType|DeprecatedStatus|Visibility|LoggingConfig|RequiredActivatedTypes|IsActivated|LatestPublicVersion|TypeTestsStatus|DefaultVersionId)\b/g;

function throttled(): Promise<never> {
  return Promise.reject(
    Object.assign(new Error('Rate exceeded'), {
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 400 },
    })
  );
}
function denied(): Promise<never> {
  return Promise.reject(
    Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
      name: 'AccessDeniedException',
      $metadata: { httpStatusCode: 403 },
    })
  );
}

describe('DescribeType-backed resolvers answer a failed lookup from the committed snapshot (go-to-k/cdkd#8015)', () => {
  it('every exported resolver reaching DescribeType is classified', () => {
    expect(discoverResolvers()).toEqual(Object.keys(RESOLVERS).sort());
  });

  it('every other field a resolver reads has an answer for a failed lookup', () => {
    const found = sourceFiles(SRC_ROOT).flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      if (![...SEEDS].some((seed) => text.includes(seed))) return [];
      return [...text.matchAll(RESPONSE_FIELD)].map((m) => `${relative(SRC_ROOT, file)}.${m[1]}`);
    });
    expect([...new Set(found)].sort()).toEqual(Object.keys(OTHER_ANSWERS).sort());
  });

  it.each<[string, string, string[]]>([
    [
      'an aliased seed import',
      `import { describeTypeWithThrottleRetry as dt } from './describe-type.js';
       export async function viaAlias(t: string) { return dt(t); }`,
      ['viaAlias'],
    ],
    [
      'a namespace import member',
      `import * as d from './describe-type.js';
       export async function viaNamespace(t: string) { return d.scheduleDescribeType(t).promise; }`,
      ['viaNamespace'],
    ],
    [
      'an exported class whose method reaches a seed',
      `import { describeTypeWithThrottleRetry } from './describe-type.js';
       export class Resolver { async get(t: string) { return describeTypeWithThrottleRetry(t); } }`,
      ['Resolver'],
    ],
    [
      'an export list, renamed, through a same-file helper',
      `import { scheduleDescribeType } from './describe-type.js';
       async function fetch(t: string) { return scheduleDescribeType(t).promise; }
       async function local(t: string) { return (await fetch(t)) ?? undefined; }
       const unrelated = 1;
       export { local as exportedName, unrelated };`,
      ['exportedName'],
    ],
  ])('the scan finds a resolver behind %s', (_label, text, expected) => {
    expect(resolversIn('provisioning/fake.ts', text)).toEqual(expected);
  });

  describe.each([
    ['throttled past its retries', throttled],
    ['denied', denied],
  ])('with every DescribeType call %s', (_label, fail) => {
    beforeEach(() => {
      describeTypeRetryDelays.sleep = async () => {};
      mockSend.mockReset();
      mockSend.mockImplementation(() => fail());
      clearCreateOnlyPropertiesCache();
      clearReadOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();
      clearStackTagTargetCache();
      clearPrimaryIdentifierCache();
    });
    afterEach(() => {
      delete describeTypeRetryDelays.sleep;
    });

    const snapshotRows = Object.entries(RESOLVERS).filter(
      (entry): entry is [string, Extract<Row, { kind: 'snapshot' }>] => entry[1].kind === 'snapshot'
    );
    it.each(snapshotRows)('%s answers from the snapshot', async (_key, row) => {
      const answer = await row.call();
      expect(mockSend).toHaveBeenCalled();
      expect(answer).toEqual(row.expected());
    });
  });

  it('the rows ask about types the snapshots carry, outside the hand-written fallbacks', () => {
    expect(CREATE_ONLY_PATHS_SNAPSHOT.get(SQS)?.length).toBeGreaterThan(0);
    expect(READ_ONLY_PATHS_SNAPSHOT.get(SQS)?.length).toBeGreaterThan(0);
    expect(WRITE_ONLY_PATHS_SNAPSHOT.get(CONNECTION)?.length).toBeGreaterThan(0);
    expect(PRIMARY_IDENTIFIER_SNAPSHOT.get(PRIMARY_ID_TYPE)?.length).toBeGreaterThan(1);
    expect(PROPERTY_COVERAGE_BY_TYPE.has(PRIMARY_ID_TYPE)).toBe(false);
  });
});
