import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSpec, type SpecResource } from './gen-getatt-attributes.ts';
import { readRegistryCreateOnlySnapshot } from './spec-replacement-candidates.ts';
import {
  SDK_IN_PLACE_ATTR_CLASSIFICATION,
  type InPlaceAttrVerdict,
} from './in-place-attr-classification.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
export const OUT_JSON = resolve(repoRoot, 'docs/_generated/in-place-attr-coverage.json');
export const OUT_MD = resolve(repoRoot, 'docs/_generated/in-place-attr-coverage.md');
export const OUT_SRC = resolve(
  repoRoot,
  'src/analyzer/diff-calculator/in-place-cc-derived-attrs.generated.ts'
);
const REGISTER_PROVIDERS = resolve(repoRoot, 'src/provisioning/register-providers.ts');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');

export function parseRegisteredTypes(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(/registry\.register\(\s*['"](AWS::[A-Za-z0-9:]+)['"]/g)) {
    out.add(m[1]!);
  }
  return out;
}

export interface TypeInput {
  readonly type: string;
  readonly attributes: readonly string[];
  /** `Fn::GetAtt` attributes that are writable properties: they move only when edited. */
  readonly propertyAttributes?: readonly string[];
  readonly properties: Readonly<Record<string, string | undefined>>;
  readonly primaryIdentifier?: readonly string[];
  readonly arnTemplate?: string;
}

/**
 * A nested create-only path leaves its top-level property in place: its other members still
 * update.
 */
export function registryTopLevelCreateOnly(
  snapshot: ReadonlyMap<string, readonly (readonly string[])[]>
): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const [type, paths] of snapshot) {
    out.set(type, new Set(paths.filter((p) => p.length === 1).map((p) => p[0]!)));
  }
  return out;
}

/**
 * When given, registryCreateOnly alone decides replacement: the spec's causesReplacement lags the
 * live registry.
 */
export function typeInputFromSpec(
  resource: SpecResource,
  registryCreateOnly?: ReadonlySet<string>
): TypeInput | undefined {
  const type = resource.cloudFormationType;
  if (typeof type !== 'string') return undefined;
  const rawProps = (resource.properties ?? {}) as Record<string, { causesReplacement?: unknown }>;
  const properties: Record<string, string | undefined> = {};
  for (const [name, prop] of Object.entries(rawProps)) {
    if (registryCreateOnly !== undefined) {
      properties[name] = registryCreateOnly.has(name) ? 'yes' : undefined;
      continue;
    }
    properties[name] =
      typeof prop?.causesReplacement === 'string' ? prop.causesReplacement : undefined;
  }
  const readable = Object.keys((resource.attributes ?? {}) as object).sort();
  const attributes = readable.filter((a) => !Object.hasOwn(properties, a));
  const rawPid = (resource as { primaryIdentifier?: unknown }).primaryIdentifier;
  const primaryIdentifier = Array.isArray(rawPid)
    ? rawPid.filter((p): p is string => typeof p === 'string')
    : [];
  const rawTemplate = (resource as { arnTemplate?: unknown }).arnTemplate;
  return {
    type,
    attributes,
    propertyAttributes: readable.filter((a) => Object.hasOwn(properties, a)),
    properties,
    primaryIdentifier,
    ...(typeof rawTemplate === 'string' && { arnTemplate: rawTemplate }),
  };
}

function typeInputFromFixture(type: string): TypeInput | undefined {
  const path = resolve(FIXTURE_DIR, `${type.replaceAll('::', '-')}.json`);
  if (!existsSync(path)) return undefined;
  const fixture = JSON.parse(readFileSync(path, 'utf8')) as { readOnlyProperties?: unknown };
  const ro = Array.isArray(fixture.readOnlyProperties) ? fixture.readOnlyProperties : [];
  return {
    type,
    attributes: ro.filter((a): a is string => typeof a === 'string').sort(),
    properties: {},
  };
}

function withFixtureAttributes(t: TypeInput): TypeInput {
  const extra = (typeInputFromFixture(t.type)?.attributes ?? []).filter(
    (a) => !a.includes('/') && !t.attributes.includes(a) && !Object.hasOwn(t.properties, a)
  );
  return extra.length === 0 ? t : { ...t, attributes: [...t.attributes, ...extra].sort() };
}

export type RuleName =
  | 'no-in-place-update'
  | 'creation-timestamp'
  | 'own-identity'
  | 'primary-identifier'
  | 'arn-template'
  | 'update-timestamp'
  | 'creator'
  | 'owner-account'
  | 'identifier-arn-member'
  | 'update-marker'
  | 'parent-fixed'
  | 'create-only-reference'
  | 'operational-status';

export const MOVING_RULES: ReadonlySet<RuleName> = new Set([
  'update-timestamp',
  'update-marker',
  'operational-status',
]);

const CREATOR = /^(CreatedBy|Creator|CreatorRequestId)$/;
/**
 * A bare OwnerId stays unsettled: it can name another owner (e.g. a repository owner), which an
 * in-place change moves.
 */
const OWNER_ACCOUNT = /^((Owner|Owning)(AccountId|Account)|AwsAccountId|ResourceOwner)$/;
/**
 * Versions an update of the resource does not write (service-side levels, a snapshot's source):
 * each takes a hand verdict.
 */
export const NOT_UPDATE_MARKERS: ReadonlySet<string> = new Set([
  'AWS::BackupExternal::Appliance.SoftwareVersion',
  'AWS::BackupExternal::ResourceProvider.AgentVersionCurrent',
  'AWS::BackupExternal::ResourceProvider.AgentVersionLatest',
  'AWS::ControlTower::LandingZone.LatestAvailableVersion',
  'AWS::ODB::CloudExadataInfrastructure.DbServerVersion',
  'AWS::ODB::CloudExadataInfrastructure.StorageServerVersion',
]);
const LAST_WRITER = /^(LastModified(By|User|Region)|(Last)?UpdatedBy|ETag)$/;

const CREATION_TIMESTAMP = /^(Create|Created|Creation)(At|Time|Date|Timestamp|DateTime|On)?$/;
const UPDATE_TIMESTAMP = /Update|Modif/;
const UPDATE_TIME =
  /^(Last)?(Update|Updated|Modified|Modification)(At|Time|Date|DateTime|Timestamp|TimeStamp|On|TimeSeconds)?$/;
const VERSIONED = /Version|Revision/;
const OPERATIONAL_STATUS =
  /(Status|State|Statuses|States)(Message|Reason|Reasons|Detail|Details|Info|Code|Description|Summary|Summaries|SummaryByRegion)?$|^(Last)?(Modification)?(Error|Errors|Failure)(Message|Reason|Reasons|Details|Info|Code)?$|^(Health|Progress)$/;
const IDENTITY_SHAPED = /(Arn|ARN|Id|ID|Identifier|Uuid|UUID)$/;
const PSEUDO_PLACEHOLDERS: ReadonlySet<string> = new Set(['Partition', 'Region', 'Account']);

export const RULE_HELD_OUT: ReadonlySet<string> = new Set([
  // Live registry makes ONTAP Protocol in place; unknown if an SMB password change re-mints the
  // secret, so no rule may settle these.
  'AWS::DataSync::LocationFSxONTAP.Protocol.SMB.ManagedSecretConfig',
  'AWS::DataSync::LocationFSxONTAP.Protocol.SMB.CmkSecretConfig.SecretArn',
]);

/**
 * Types whose in-place update registers a new revision carried in the ARN, though no name says so:
 * own identity is never rule-settled.
 */
export const REVISIONED_ARN_TYPES: ReadonlySet<string> = new Set([
  'AWS::Batch::JobDefinition',
]);
const OWN_IDENTITY = /^(.*?)(Arn|ARN|Id|ID|Uuid|UUID)$/;

const REFERENCE = /^(.+?)(Arn|ARN|Id|ID|Identifier|Name)$/;

/**
 * Another spelling of a reference the resource takes create-only (`CollaborationArn` beside
 * `CollaborationIdentifier`). Not when an in-place property names the same thing.
 */
function spellsCreateOnlyReference(input: TypeInput, attribute: string): boolean {
  const named = REFERENCE.exec(attribute)?.[1];
  if (named === undefined || VERSIONED.test(attribute)) return false;
  const typeName = input.type.split('::')[2]!;
  if (typeName.toLowerCase().endsWith(named.toLowerCase())) return false;
  const same = Object.entries(input.properties).filter(([name]) => name.startsWith(named));
  return (
    same.some(([name, replaces]) => replaces === 'yes' && REFERENCE.exec(name)?.[1] === named) &&
    same.every(([, replaces]) => replaces === 'yes')
  );
}

/** An update timestamp or status is left out under no-in-place-update: a tag edit may change it. */
export function classifyByRule(input: TypeInput, attribute: string): RuleName | undefined {
  if (RULE_HELD_OUT.has(`${input.type}.${attribute}`)) return undefined;
  const writable = Object.entries(input.properties).filter(
    ([name, replaces]) => name !== 'Tags' && replaces !== 'yes'
  );
  if (
    writable.length === 0 &&
    !UPDATE_TIMESTAMP.test(attribute) &&
    !OPERATIONAL_STATUS.test(attribute.slice(attribute.lastIndexOf('.') + 1))
  ) {
    return 'no-in-place-update';
  }
  if (attribute.includes('.')) {
    // A member moves only if its parent may, except update times and statuses, which may move
    // regardless of the parent.
    const leaf = attribute.slice(attribute.lastIndexOf('.') + 1);
    if (OPERATIONAL_STATUS.test(leaf)) return 'operational-status';
    const parent = attribute.slice(0, attribute.indexOf('.'));
    if (!input.attributes.includes(parent)) return undefined;
    const parentRule = classifyByRule(input, parent);
    if (parentRule === undefined) return undefined;
    if (MOVING_RULES.has(parentRule) || UPDATE_TIME.test(leaf)) return 'update-marker';
    return 'parent-fixed';
  }
  // Must stay after no-in-place-update; a tag-only type's update time is still moving, since a tag
  // edit may stamp it.
  if (UPDATE_TIME.test(attribute)) return 'update-timestamp';
  if (OPERATIONAL_STATUS.test(attribute)) return 'operational-status';
  if (CREATION_TIMESTAMP.test(attribute)) return 'creation-timestamp';
  if (CREATOR.test(attribute)) return 'creator';
  const primaryIdentifier = input.primaryIdentifier ?? [];
  const typeName = input.type.split('::')[2]!;
  if (
    LAST_WRITER.test(attribute) ||
    (VERSIONED.test(attribute) &&
      !attribute.startsWith('Initial') &&
      !typeName.endsWith('Version') &&
      !typeName.endsWith('Snapshot') &&
      !NOT_UPDATE_MARKERS.has(`${input.type}.${attribute}`) &&
      !primaryIdentifier.includes(attribute))
  ) {
    return 'update-marker';
  }
  if (
    OWNER_ACCOUNT.test(attribute) &&
    !writable.some(([name]) => /Account|Owner/.test(name))
  ) {
    return 'owner-account';
  }
  const placeholders = [...(input.arnTemplate ?? '').matchAll(/\$\{([^}]*)\}/g)].map(
    (x) => x[1]!
  );
  const templateNamesWritable = placeholders.some((ph) =>
    writable.some(([name]) => ph.endsWith(name))
  );
  const isArn = /(Arn|ARN)$/.test(attribute);
  const mutableName = writable.some(([name]) => name.endsWith('Name') || name === 'Path');
  // Re-pointing an in-place association target REPLACES the association under a new id (EC2
  // Replace*Association).
  const reassociable =
    typeName.endsWith('Association') && writable.some(([name]) => name.endsWith('Id'));
  if (reassociable) return undefined;
  const versioned =
    REVISIONED_ARN_TYPES.has(input.type) ||
    input.attributes.some((a) => VERSIONED.test(a)) ||
    writable.some(([name]) => VERSIONED.test(name));
  // ARNs may embed an in-place parent or foreign reference (...Arn/...Id/...Identifier, TypeName)
  // or a version; settle only own names.
  const ownNameOnly = writable.every(([name]) => {
    if (IDENTITY_SHAPED.test(name)) return false;
    if (!name.endsWith('Name') && name !== 'Path') return true;
    if (name === 'Name' || name === 'DisplayName' || name === 'Path') return true;
    const q = name.slice(0, -'Name'.length);
    return typeName.endsWith(q);
  });
  const isPrimaryIdentifier =
    IDENTITY_SHAPED.test(attribute) &&
    !VERSIONED.test(attribute) &&
    primaryIdentifier.includes(attribute) &&
    !(isArn && templateNamesWritable) &&
    !(isArn && input.arnTemplate === undefined && ((mutableName && versioned) || !ownNameOnly));
  if (spellsCreateOnlyReference(input, attribute)) return 'create-only-reference';
  const m = OWN_IDENTITY.exec(attribute);
  const prefix = m?.[1]!.toLowerCase();
  const own = prefix !== undefined && (prefix === '' || typeName.toLowerCase().endsWith(prefix));
  if (!own) return isPrimaryIdentifier ? 'primary-identifier' : undefined;
  // An in-place parent or foreign reference may be embedded in the own ARN or re-parent the
  // resource under a new id.
  const foreignReference = writable.some(([name]) => IDENTITY_SHAPED.test(name));
  if (!versioned && !mutableName && !foreignReference) return 'own-identity';
  if (isPrimaryIdentifier) return 'primary-identifier';
  const fixedOwnArn =
    input.arnTemplate !== undefined &&
    !templateNamesWritable &&
    primaryIdentifier.some(
      (p) =>
        /^(.*?)(Arn|ARN)$/.test(p) &&
        !VERSIONED.test(p) &&
        typeName.toLowerCase().endsWith(/^(.*?)(Arn|ARN)$/.exec(p)![1]!.toLowerCase())
    );
  const embedded = placeholders.some(
    (ph) =>
      ph.toLowerCase() === attribute.toLowerCase() ||
      ['Id', 'Identifier'].some(
        (s) =>
          ph === `${typeName}${s}` &&
          attribute.endsWith(s) &&
          typeName.toLowerCase().endsWith(attribute.slice(0, -s.length).toLowerCase())
      )
  );
  // Keep the VERSIONED guard: an `Initial...` name, a primary-identifier member or a `...Version`
  // type's number can still reach here.
  if (!isArn && fixedOwnArn && embedded && !VERSIONED.test(attribute)) {
    return 'identifier-arn-member';
  }
  if (versioned || !isArn || input.arnTemplate === undefined || templateNamesWritable) {
    return undefined;
  }
  const fixed = (name: string): boolean =>
    primaryIdentifier.includes(name) || input.properties[name] === 'yes';
  // The spec spells the own minted id ${ResourceId}, ${Id} or ${<Type>Id}; it is fixed when an id
  // is a primaryIdentifier member.
  const pidOwnId = primaryIdentifier.some(
    (p) => /(Id|Identifier)$/.test(p) && !/Account/.test(p) && !VERSIONED.test(p)
  );
  const ownIdPlaceholder = (ph: string): boolean => {
    if (ph === 'ResourceId' || ph === 'Id' || ph === 'Identifier') return true;
    const q = /^(.+?)(Id|Identifier)$/.exec(ph)?.[1];
    return q !== undefined && (q.endsWith(typeName) || typeName.endsWith(q));
  };
  const placeholderFixed = (ph: string): boolean =>
    PSEUDO_PLACEHOLDERS.has(ph) ||
    fixed(ph) ||
    ['Id', 'Name', 'Identifier'].some((s) => ph === `${typeName}${s}` && fixed(s)) ||
    (pidOwnId && ownIdPlaceholder(ph));
  return placeholders.every(placeholderFixed) ? 'arn-template' : undefined;
}

export function classificationKeyFor(
  byAttr: Readonly<Record<string, InPlaceAttrVerdict>>,
  attribute: string
): string | undefined {
  if (Object.hasOwn(byAttr, attribute)) return attribute;
  const segments = attribute.split('.');
  for (let i = segments.length - 1; i >= 1; i--) {
    const key = `${segments.slice(0, i).join('.')}.*`;
    if (Object.hasOwn(byAttr, key)) return key;
  }
  return undefined;
}

export interface SdkRow {
  readonly type: string;
  readonly attribute: string;
  readonly verdict: InPlaceAttrVerdict['kind'];
  readonly properties?: readonly string[];
  readonly prefix?: string;
  readonly reason: string;
}

export interface Report {
  readonly specVersion: string;
  readonly summary: {
    readonly sdkTypes: number;
    readonly sdkPairs: number;
    readonly sdkMoving: number;
    readonly ccTypes: number;
    readonly ccPairs: number;
    readonly ccByRule: Readonly<Record<RuleName, number>>;
    readonly ccByHand: number;
    readonly ccBaseline: number;
  };
  readonly sdk: readonly SdkRow[];
  readonly ccHand: readonly SdkRow[];
  readonly ccMoving: Readonly<Record<string, readonly string[]>>;
  readonly ccBaseline: Readonly<Record<string, readonly string[]>>;
  /** Attributes of an SDK-provider type only the registry lists. */
  readonly registryOnly: Readonly<Record<string, readonly string[]>>;
  /**
   * Settled pairs the runtime would take for unknown: outside the type's registry read-only paths,
   * or under a pair of `ccBaseline`.
   */
  readonly fixedOutsidePaths: Readonly<Record<string, readonly string[]>>;
}

export interface Findings {
  readonly unclassifiedSdk: string[];
  readonly staleClassification: string[];
  readonly unclassifiedCc: string[];
  readonly staleBaseline: string[];
}

export interface BuildInput {
  readonly types: readonly TypeInput[];
  readonly registered: ReadonlySet<string>;
  readonly classification: Readonly<Record<string, Readonly<Record<string, InPlaceAttrVerdict>>>>;
  readonly baseline: Readonly<Record<string, readonly string[]>>;
  readonly specVersion: string;
  readonly registryOnly: Readonly<Record<string, readonly string[]>>;
  /** The registry's read-only paths per type, dotted. */
  readonly readOnlyPaths: ReadonlyMap<string, readonly string[]>;
}

export function buildReport(input: BuildInput): { report: Report; findings: Findings } {
  const findings: Findings = {
    unclassifiedSdk: [],
    staleClassification: [],
    unclassifiedCc: [],
    staleBaseline: [],
  };
  const sdk: SdkRow[] = [];
  const ccHand: SdkRow[] = [];
  const ccBaseline: Record<string, string[]> = {};
  const ccMoving: Record<string, string[]> = {};
  const ccByRule: Record<RuleName, number> = {
    'no-in-place-update': 0,
    'creation-timestamp': 0,
    'own-identity': 0,
    'primary-identifier': 0,
    'arn-template': 0,
    'update-timestamp': 0,
    creator: 0,
    'owner-account': 0,
    'identifier-arn-member': 0,
    'update-marker': 0,
    'parent-fixed': 0,
    'create-only-reference': 0,
    'operational-status': 0,
  };
  const fixed: Array<readonly [string, string]> = [];
  let ccTypes = 0;
  let ccPairs = 0;
  const sdkTypes = new Set<string>();
  const usedKeys = new Set<string>();
  const unsettledCc = new Set<string>();
  const handRow = (
    type: string,
    byAttr: Readonly<Record<string, InPlaceAttrVerdict>>,
    attribute: string
  ): SdkRow | undefined => {
    const key = classificationKeyFor(byAttr, attribute);
    if (key === undefined) return undefined;
    usedKeys.add(`${type}\0${key}`);
    const v = byAttr[key]!;
    return {
      type,
      attribute,
      verdict: v.kind,
      ...(v.kind === 'moved-by' && { properties: [...v.properties] }),
      ...(v.kind === 'prefix' && { prefix: v.prefix }),
      reason: v.reason,
    };
  };

  for (const t of [...input.types].sort((a, b) => (a.type < b.type ? -1 : 1))) {
    for (const attribute of t.propertyAttributes ?? []) fixed.push([t.type, attribute]);
    if (t.attributes.length === 0) continue;
    if (input.registered.has(t.type)) {
      sdkTypes.add(t.type);
      const byAttr = Object.hasOwn(input.classification, t.type)
        ? input.classification[t.type]!
        : {};
      for (const attribute of t.attributes) {
        const row = handRow(t.type, byAttr, attribute);
        if (row === undefined) findings.unclassifiedSdk.push(`${t.type}.${attribute}`);
        else sdk.push(row);
        if (row?.verdict === 'never' || row?.verdict === 'moved-by') {
          fixed.push([t.type, attribute]);
        }
      }
      continue;
    }
    ccTypes++;
    const byAttr = Object.hasOwn(input.classification, t.type) ? input.classification[t.type]! : {};
    for (const attribute of t.attributes) {
      ccPairs++;
      const hand = handRow(t.type, byAttr, attribute);
      if (hand !== undefined) {
        ccHand.push(hand);
        if (hand.verdict === 'never' || hand.verdict === 'moved-by') fixed.push([t.type, attribute]);
        continue;
      }
      let rule = classifyByRule(t, attribute);
      // parent-fixed reads only the parent's RULE; a hand verdict calling the parent moving
      // unsettles the member.
      if (rule === 'parent-fixed') {
        const parent = handRow(t.type, byAttr, attribute.slice(0, attribute.indexOf('.')));
        if (parent !== undefined && parent.verdict !== 'never') rule = undefined;
      }
      if (rule !== undefined) {
        ccByRule[rule]++;
        if (MOVING_RULES.has(rule)) (ccMoving[t.type] ??= []).push(attribute);
        else fixed.push([t.type, attribute]);
        continue;
      }
      unsettledCc.add(`${t.type}\0${attribute}`);
      if (Object.hasOwn(input.baseline, t.type) && input.baseline[t.type]!.includes(attribute)) {
        (ccBaseline[t.type] ??= []).push(attribute);
      } else {
        findings.unclassifiedCc.push(`${t.type}.${attribute}`);
      }
    }
  }

  for (const [type, byAttr] of Object.entries(input.classification)) {
    for (const key of Object.keys(byAttr)) {
      if (!usedKeys.has(`${type}\0${key}`)) findings.staleClassification.push(`${type}.${key}`);
    }
  }
  for (const [type, attrs] of Object.entries(input.baseline)) {
    for (const attribute of attrs) {
      if (!unsettledCc.has(`${type}\0${attribute}`)) {
        findings.staleBaseline.push(`${type}.${attribute}`);
      }
    }
  }
  for (const list of Object.values(findings)) list.sort();

  const baselineCount = Object.values(ccBaseline).reduce((n, a) => n + a.length, 0);
  const under = (paths: readonly string[] | undefined, attribute: string): boolean =>
    paths?.some((p) => attribute === p || attribute.startsWith(`${p}.`)) === true;
  const fixedOutsidePaths: Record<string, string[]> = {};
  for (const [type, attribute] of fixed) {
    const unsettled = [...(ccBaseline[type] ?? []), ...(input.registryOnly[type] ?? [])];
    if (under(input.readOnlyPaths.get(type), attribute) && !under(unsettled, attribute)) continue;
    (fixedOutsidePaths[type] ??= []).push(attribute);
  }
  const report: Report = {
    specVersion: input.specVersion,
    summary: {
      sdkTypes: sdkTypes.size,
      sdkPairs: sdk.length,
      sdkMoving: sdk.filter((r) => r.verdict !== 'never').length,
      ccTypes,
      ccPairs,
      ccByRule,
      ccByHand: ccHand.length,
      ccBaseline: baselineCount,
    },
    sdk,
    ccHand,
    ccMoving,
    ccBaseline,
    registryOnly: input.registryOnly,
    fixedOutsidePaths,
  };
  return { report, findings };
}

function handLine(r: SdkRow, withType = true): string {
  const verdict =
    r.verdict === 'moved-by'
      ? `moved by ${r.properties!.map((p) => `\`${p}\``).join(', ')}`
      : r.verdict === 'prefix'
        ? `family \`${r.prefix}*\``
        : r.verdict;
  const subject = withType ? `\`${r.type}\` \`${r.attribute}\`` : `\`${r.attribute}\``;
  return `- ${subject}: ${verdict} — ${r.reason.replaceAll('\n', ' ')}`;
}

export function renderMarkdown(report: Report): string {
  const s = report.summary;
  const lines = [
    '---',
    'title: "In-place attribute coverage"',
    'unlisted: true',
    '---',
    '',
    '# In-place attribute coverage',
    '',
    '<!-- AUTO-GENERATED by scripts/gen-in-place-attr-coverage.ts — DO NOT EDIT BY HAND. -->',
    '<!-- Regenerate: `vp run gen:in-place-attr-coverage`. -->',
    '',
    'Whether an in-place update moves each read-only `Fn::GetAtt` attribute (issue ' +
      '[#7001](https://github.com/go-to-k/cdkd/issues/7001)). A moving attribute ' +
      'needs its row in `src/analyzer/diff-calculator/shared.ts`. A pair in the ' +
      'baseline counts as one that may move, so its readers are resolved again.',
    '',
    `Source: \`@aws-cdk/aws-service-spec\` ${report.specVersion}; create-only properties from ` +
      'the live-registry snapshot `tests/fixtures/cfn-registry-create-only-paths.json`.',
    '',
    `- SDK-provider types: **${s.sdkTypes}**, pairs classified by hand: **${s.sdkPairs}** ` +
      `(moving: **${s.sdkMoving}**)`,
    `- Cloud Control types: **${s.ccTypes}**, pairs: **${s.ccPairs}** — by rule: ` +
      Object.entries(s.ccByRule)
        .map(([rule, n]) => `\`${rule}\` ${n}`)
        .join(', ') +
      `; by hand: **${s.ccByHand}**; in the baseline: **${s.ccBaseline}**`,
    '',
    '## SDK-provider types (hand classification)',
  ];
  let lastType = '';
  for (const r of report.sdk) {
    if (r.type !== lastType) {
      lines.push('', `### \`${r.type}\``, '');
      lastType = r.type;
    }
    lines.push(handLine(r, false));
  }
  lines.push('', '## Cloud Control types classified by hand', '');
  for (const r of report.ccHand) lines.push(handLine(r));
  lines.push(
    '',
    '## Cloud Control pairs a moving rule settles',
    '',
    'Each is a row of `IN_PLACE_UPDATE_DERIVED_ATTRS` (any in-place update promotes ' +
      'its reader), emitted to `src/analyzer/diff-calculator/in-place-cc-derived-attrs.generated.ts`.',
    '',
    '| Type | Attributes |',
    '| --- | --- |'
  );
  for (const [type, attrs] of Object.entries(report.ccMoving)) {
    lines.push(`| \`${type}\` | ${attrs.map((a) => `\`${a}\``).join(', ')} |`);
  }
  lines.push(
    '',
    '## Cloud Control baseline',
    '',
    'Pairs no rule settles, per type (the list is in the JSON). Shrinking it is ' +
      'tracked as a follow-up; a new pair outside it fails CI.',
    '',
    '| Type | Unsettled pairs |',
    '| --- | --- |'
  );
  for (const [type, attrs] of Object.entries(report.ccBaseline)) {
    lines.push(`| \`${type}\` | ${attrs.length} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function renderSrc(report: Report): string {
  const lines = [
    '/**',
    ' * AUTO-GENERATED by scripts/gen-in-place-attr-coverage.ts — DO NOT EDIT BY HAND.',
    ' * Regenerate: `vp run gen:in-place-attr-coverage`.',
    ' *',
    ' * Cloud Control (type, attribute) pairs a MOVING rule of the in-place',
    ' * attribute audit settles (go-to-k/cdkd#7007): any in-place update may move',
    ' * them, so `IN_PLACE_UPDATE_DERIVED_ATTRS` in `shared.ts` merges them in.',
    ' */',
    '',
    'export const CC_IN_PLACE_UPDATE_DERIVED_ATTRS: Readonly<Record<string, readonly string[]>> = {',
  ];
  const row = (type: string, attrs: readonly string[]): void => {
    const one = `  '${type}': [${attrs.map((a) => `'${a}'`).join(', ')}],`;
    if (one.length <= 100) {
      lines.push(one);
      return;
    }
    lines.push(`  '${type}': [`, ...attrs.map((a) => `    '${a}',`), '  ],');
  };
  for (const [type, attrs] of Object.entries(report.ccMoving)) row(type, attrs);
  lines.push(
    '};',
    '',
    '/** Pairs nothing settles: an in-place update may move them (go-to-k/cdkd#9627). */',
    'export const UNMEASURED_IN_PLACE_ATTRS: Readonly<Record<string, readonly string[]>> = {'
  );
  const unmeasured = { ...report.ccBaseline, ...report.registryOnly };
  for (const type of Object.keys(unmeasured).sort()) row(type, unmeasured[type]!);
  lines.push(
    '};',
    '',
    '/** Settled pairs `READ_ONLY_PATHS_SNAPSHOT` lacks, or that sit under a pair above. */',
    'export const FIXED_ATTRS_OUTSIDE_READ_ONLY_PATHS: Readonly<',
    '  Record<string, readonly string[]>',
    '> = {'
  );
  for (const type of Object.keys(report.fixedOutsidePaths).sort()) {
    row(type, report.fixedOutsidePaths[type]!);
  }
  lines.push('};', '');
  return lines.join('\n');
}

export function renderJson(report: Report): string {
  return JSON.stringify(report, null, 2) + '\n';
}

function readCommittedBaseline(): Record<string, readonly string[]> {
  if (!existsSync(OUT_JSON)) return {};
  const parsed = JSON.parse(readFileSync(OUT_JSON, 'utf8')) as { ccBaseline?: unknown };
  const raw = parsed.ccBaseline;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${OUT_JSON}: ccBaseline is missing or not an object`);
  }
  const out: Record<string, readonly string[]> = {};
  for (const [type, attrs] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(attrs) || attrs.some((a) => typeof a !== 'string')) {
      throw new Error(`${OUT_JSON}: ccBaseline["${type}"] is not a string list`);
    }
    out[type] = attrs as string[];
  }
  return out;
}

export function loadInputs(): Omit<BuildInput, 'baseline' | 'classification'> {
  const { resources, version } = loadSpec();
  const registered = parseRegisteredTypes(readFileSync(REGISTER_PROVIDERS, 'utf8'));
  if (registered.size === 0) throw new Error(`${REGISTER_PROVIDERS}: no registered types parsed`);
  const createOnly = registryTopLevelCreateOnly(readRegistryCreateOnlySnapshot());
  const types: TypeInput[] = [];
  const seen = new Set<string>();
  for (const r of resources) {
    const cfnType = r.cloudFormationType;
    const t = typeInputFromSpec(
      r,
      typeof cfnType === 'string' ? createOnly.get(cfnType) : undefined
    );
    if (t === undefined || seen.has(t.type)) continue;
    seen.add(t.type);
    // A registered type's schema can gain an attribute before the pinned spec does; its fixture
    // adds it.
    types.push(registered.has(t.type) ? withFixtureAttributes(t) : t);
  }
  for (const type of registered) {
    if (seen.has(type)) continue;
    const t = typeInputFromFixture(type);
    if (t === undefined) {
      throw new Error(`${type}: registered, but neither the spec nor a schema fixture has it`);
    }
    types.push(t);
  }
  const readOnly = registryTypes('read-only-paths');
  const topLevel = registryTypes('top-level-properties');
  const identifiers = registryTypes('primary-identifiers');
  const registryOnly: Record<string, string[]> = {};
  const byType = new Map(types.map((t, i) => [t.type, i] as const));
  for (const [type, rawPaths] of readOnly) {
    const paths = (rawPaths as string[][]).filter((p) => !p.includes('*')).map((p) => p.join('.'));
    const at = byType.get(type);
    if (at === undefined) {
      const fixed = createOnly.get(type) ?? new Set<string>();
      const names = ((topLevel.get(type) ?? []) as string[][])
        .map((p) => p[0]!)
        .filter((n) => !paths.includes(n));
      types.push({
        type,
        attributes: paths.sort(),
        properties: Object.fromEntries(names.map((n) => [n, fixed.has(n) ? 'yes' : undefined])),
        primaryIdentifier: ((identifiers.get(type) ?? []) as string[]).map((p) =>
          p.replace('/properties/', '')
        ),
      });
      continue;
    }
    const t = types[at]!;
    const extra = paths.filter((a) => !t.attributes.includes(a) && !Object.hasOwn(t.properties, a));
    if (extra.length === 0) continue;
    if (registered.has(type)) registryOnly[type] = extra.sort();
    else types[at] = { ...t, attributes: [...t.attributes, ...extra].sort() };
  }
  return {
    types,
    registered,
    specVersion: version,
    registryOnly,
    readOnlyPaths: new Map(
      [...readOnly].map(([type, paths]) => [type, (paths as string[][]).map((p) => p.join('.'))])
    ),
  };
}

function registryTypes(name: string): ReadonlyMap<string, readonly unknown[]> {
  const path = resolve(repoRoot, `tests/fixtures/cfn-registry-${name}.json`);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { types?: Record<string, unknown[]> };
  if (!parsed.types || Object.keys(parsed.types).length === 0) throw new Error(`${path}: no types`);
  return new Map(Object.entries(parsed.types));
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function main(): void {
  const { report, findings } = buildReport({
    ...loadInputs(),
    classification: SDK_IN_PLACE_ATTR_CLASSIFICATION,
    baseline: readCommittedBaseline(),
  });
  const json = renderJson(report);
  const md = renderMarkdown(report);
  const src = renderSrc(report);
  if (!process.argv.includes('--check')) {
    mkdirSync(dirname(OUT_JSON), { recursive: true });
    atomicWrite(OUT_JSON, json);
    atomicWrite(OUT_MD, md);
    atomicWrite(OUT_SRC, src);
  }
  const problems: string[] = [];
  const section = (head: string, items: readonly string[]): void => {
    if (items.length > 0) problems.push(head, ...items.map((i) => `  ${i}`));
  };
  section(
    'SDK-provider attributes with no verdict — classify each in scripts/in-place-attr-classification.ts ' +
      '(a moving one also needs its row in src/analyzer/diff-calculator/shared.ts):',
    findings.unclassifiedSdk
  );
  section(
    'Classification entries naming no attribute — delete them:',
    findings.staleClassification
  );
  section(
    'Cloud Control attributes no rule settles — teach classifyByRule a sound rule, ' +
      'or add the pair to ccBaseline in docs/_generated/in-place-attr-coverage.json:',
    findings.unclassifiedCc
  );
  if (process.argv.includes('--check')) {
    section(
      'ccBaseline entries no longer unsettled — run `vp run gen:in-place-attr-coverage`:',
      findings.staleBaseline
    );
    const stale =
      !existsSync(OUT_JSON) ||
      readFileSync(OUT_JSON, 'utf8') !== json ||
      !existsSync(OUT_MD) ||
      readFileSync(OUT_MD, 'utf8') !== md ||
      !existsSync(OUT_SRC) ||
      readFileSync(OUT_SRC, 'utf8') !== src;
    if (stale) {
      problems.push(
        'docs/_generated/in-place-attr-coverage.{json,md} or ' +
          'src/analyzer/diff-calculator/in-place-cc-derived-attrs.generated.ts are stale — ' +
          'run `vp run gen:in-place-attr-coverage` and commit.'
      );
    }
  }
  if (problems.length > 0) {
    // Write mode must exit 0: the schema-refresh workflow runs the gen chain under set -e and its
    // PR must still open.
    if (!process.argv.includes('--check')) {
      process.stderr.write(`in-place-attr-coverage: WARN\n${problems.join('\n')}\n`);
      return;
    }
    process.stderr.write(`in-place-attr-coverage: FAIL\n${problems.join('\n')}\n`);
    process.exit(1);
  }
  const s = report.summary;
  process.stderr.write(
    `in-place-attr-coverage: OK — ${s.sdkPairs} SDK pairs by hand (${s.sdkMoving} moving), ` +
      `${s.ccPairs} Cloud Control pairs (${s.ccBaseline} in the baseline).\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`in-place-attr-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
