/**
 * The registry captures against `@aws-cdk/aws-service-spec` (go-to-k/cdkd#8241).
 *
 * Most #8241 populations read the committed registry captures
 * (`tests/fixtures/cfn-registry-*.json`), so a type or property the captures
 * lack is silently outside every one of them. This holds the captures to the
 * spec: every spec resource type, each of its top-level properties, and each
 * member of a nested object the closed-object capture lists (walked through
 * the spec's type definitions, arrays transparent; a path the spec walk cannot
 * follow is not compared) must be in the captures, carry a reason in
 * {@link SPEC_ONLY}, or be a line of `scripts/registry-spec-gap-baseline.txt`.
 *
 * Why an entry can be missing, and where it goes:
 * - the type is a SAM transform (`AWS::Serverless::*`): never a registry type
 *   ({@link isTransformType});
 * - every regional registry bundle dropped it (a discontinued service, a
 *   member AWS removed) while the spec kept it: {@link SPEC_ONLY};
 * - the capture is older than the bundle, the us-east-1 schema lags the
 *   regions the spec read, or the type lives only in a region outside
 *   `FALLBACK_REGIONS`: the baseline. Such a line clears on a later refresh,
 *   and `vp run gen:registry-spec-gap` (run by the schema refresh) drops a
 *   cleared line and lowers the ceiling. It never adds one.
 *
 * The reverse, a registry type the pinned spec lacks, is reported, not held:
 * the registry leads the spec by design, and a spec bump closes it.
 *
 * `--check` prints every problem and exits 1. Offline.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_FILE = resolve(repoRoot, 'scripts/registry-spec-gap-baseline.txt');
const TOP_LEVEL_PROPERTIES = resolve(repoRoot, 'tests/fixtures/cfn-registry-top-level-properties.json');
const CLOSED_OBJECTS = resolve(repoRoot, 'tests/fixtures/cfn-registry-closed-objects.json');

export interface SpecPropertyType {
  readonly type: string;
  readonly reference?: { readonly $ref: string };
  readonly element?: SpecPropertyType;
  readonly types?: readonly SpecPropertyType[];
}
export interface SpecResource {
  readonly cloudFormationType: string;
  readonly properties: Readonly<Record<string, { readonly type: SpecPropertyType }>>;
}
export interface SpecView {
  readonly resources: readonly SpecResource[];
  /** A type definition's members, by its `$ref` id. */
  readonly typeDefinition: (
    id: string
  ) => { readonly properties: Readonly<Record<string, { readonly type: SpecPropertyType }>> } | undefined;
}
export interface Captures {
  /** Type -> its top-level properties, one-segment paths. */
  readonly topLevelProperties: Readonly<Record<string, readonly (readonly string[])[]>>;
  /** Type -> closed nested object path (dotted, arrays transparent) -> its members. */
  readonly closedObjects: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
}

/** A SAM resource: the `AWS::Serverless-2016-10-31` transform expands it before any registry type. */
export const isTransformType = (type: string): boolean => type.startsWith('AWS::Serverless::');

const DISCONTINUED = 'service discontinued: in no regional registry bundle, the spec keeps it';
const REMOVED = 'in no regional registry schema (15 regions read), the spec keeps it';

/** Entries the spec carries and no registry bundle does, each with why. */
export const SPEC_ONLY: Readonly<Record<string, string>> = {
  'type AWS::IoTEvents::AlarmModel': DISCONTINUED,
  'type AWS::IoTEvents::DetectorModel': DISCONTINUED,
  'type AWS::IoTEvents::Input': DISCONTINUED,
  'type AWS::IoTFleetHub::Application': DISCONTINUED,
  'type AWS::LookoutMetrics::Alert': DISCONTINUED,
  'type AWS::LookoutMetrics::AnomalyDetector': DISCONTINUED,
  'type AWS::LookoutVision::Project': DISCONTINUED,
  'type AWS::NimbleStudio::LaunchProfile': DISCONTINUED,
  'type AWS::NimbleStudio::StreamingImage': DISCONTINUED,
  'type AWS::NimbleStudio::StudioComponent': DISCONTINUED,
  'type AWS::OpsWorks::App': DISCONTINUED,
  'type AWS::OpsWorks::ElasticLoadBalancerAttachment': DISCONTINUED,
  'type AWS::OpsWorks::Instance': DISCONTINUED,
  'type AWS::OpsWorks::Layer': DISCONTINUED,
  'type AWS::OpsWorks::Stack': DISCONTINUED,
  'type AWS::OpsWorks::UserProfile': DISCONTINUED,
  'type AWS::OpsWorks::Volume': DISCONTINUED,
  'type AWS::OpsWorksCM::Server': DISCONTINUED,
  'property AWS::ApiGateway::BasePathMapping Id': REMOVED,
  'property AWS::ApiGatewayV2::Stage AccessPolicyId': REMOVED,
  'member AWS::ApiGatewayV2::ApiGatewayManagedOverrides Stage.DefaultRouteSettings.DataTraceEnabled': REMOVED,
  'member AWS::ApiGatewayV2::ApiGatewayManagedOverrides Stage.DefaultRouteSettings.LoggingLevel': REMOVED,
  'member AWS::Batch::JobDefinition ContainerProperties.InstanceType': REMOVED,
  'member AWS::Config::OrganizationConfigRule OrganizationCustomPolicyRuleMetadata.MaximumExecutionFrequency':
    REMOVED,
  'member AWS::EC2::LaunchTemplate LaunchTemplateData.ElasticGpuSpecifications': REMOVED,
  'member AWS::EC2::LaunchTemplate LaunchTemplateData.ElasticInferenceAccelerators': REMOVED,
  'member AWS::GuardDuty::Filter FindingCriteria.ItemType': REMOVED,
  'member AWS::IoTSiteWise::Gateway GatewayPlatform.Greengrass': REMOVED,
  'member AWS::KinesisAnalyticsV2::Application ApplicationConfiguration.SqlApplicationConfiguration': REMOVED,
  'member AWS::QuickSight::Analysis Permissions.Resource': REMOVED,
  'member AWS::QuickSight::Dashboard LinkSharingConfiguration.Permissions.Resource': REMOVED,
  'member AWS::QuickSight::Dashboard Permissions.Resource': REMOVED,
  'member AWS::QuickSight::Template Permissions.Resource': REMOVED,
  'member AWS::QuickSight::Theme Permissions.Resource': REMOVED,
  'member AWS::SageMaker::EndpointConfig ProductionVariants.AcceleratorType': REMOVED,
  'member AWS::SageMaker::EndpointConfig ShadowProductionVariants.AcceleratorType': REMOVED,
  'member AWS::WAFv2::LoggingConfiguration RedactedFields.JsonBody': REMOVED,
};

type Members = Readonly<Record<string, { readonly type: SpecPropertyType }>>;
const STRING: SpecPropertyType = { type: 'string' };
/** A `tag`: the `{Key, Value}` object CloudFormation's `Tags` lists carry. */
const TAG_MEMBERS: Members = { Key: { type: STRING }, Value: { type: STRING } };
/** The member a map's entries share, under any key (no CloudFormation name holds a space). */
const ANY_KEY = ' any key';

/** The member sets a property type reaches: a reference or a tag, through arrays, maps and unions. */
function memberSets(spec: SpecView, type: SpecPropertyType | undefined): Members[] {
  if (type === undefined) return [];
  if (type.type === 'ref' && type.reference) {
    const definition = spec.typeDefinition(type.reference.$ref);
    return definition === undefined ? [] : [definition.properties];
  }
  if (type.type === 'tag') return [TAG_MEMBERS];
  if (type.type === 'array') return memberSets(spec, type.element);
  // A map's keys are free: the next path segment is any key, its value the element.
  if (type.type === 'map' && type.element) return [{ [ANY_KEY]: { type: type.element } }];
  if (type.type === 'union') return (type.types ?? []).flatMap((t) => memberSets(spec, t));
  return [];
}

export interface Gaps {
  /** Spec entries the captures lack: `type <T>`, `property <T> <P>`, `member <T> <path>.<M>`. */
  readonly forward: readonly string[];
  /** Registry types the spec lacks. */
  readonly reverse: readonly string[];
  /** Closed-object paths compared with the spec, and those the spec walk cannot follow. */
  readonly walked: number;
  readonly unwalked: number;
}

/**
 * Every spec entry the captures lack, and every captured type the spec lacks.
 * Nested members are compared under the paths the closed-object capture
 * lists: closedness is the registry's alone, so a closed path the capture
 * drops entirely is outside this check.
 */
export function computeGaps(spec: SpecView, captures: Captures): Gaps {
  const forward: string[] = [];
  const specTypes = new Set<string>();
  let walked = 0;
  let unwalked = 0;
  for (const resource of spec.resources) {
    const type = resource.cloudFormationType;
    specTypes.add(type);
    const captured = captures.topLevelProperties[type];
    if (captured === undefined) {
      forward.push(`type ${type}`);
      continue;
    }
    const names = new Set(captured.map((path) => path[0]));
    for (const property of Object.keys(resource.properties)) {
      if (!names.has(property)) forward.push(`property ${type} ${property}`);
    }
    for (const [path, members] of Object.entries(captures.closedObjects[type] ?? {})) {
      let level: Members[] = [resource.properties];
      for (const segment of path.split('.')) {
        level = level.flatMap((properties) =>
          memberSets(
            spec,
            Object.hasOwn(properties, segment)
              ? properties[segment]!.type
              : Object.hasOwn(properties, ANY_KEY)
                ? properties[ANY_KEY]!.type
                : undefined
          )
        );
      }
      if (level.length === 0) {
        unwalked++;
        continue;
      }
      walked++;
      const known = new Set(members);
      for (const properties of level) {
        for (const member of Object.keys(properties)) {
          if (member !== ANY_KEY && !known.has(member)) forward.push(`member ${type} ${path}.${member}`);
        }
      }
    }
  }
  const reverse = Object.keys(captures.topLevelProperties).filter((type) => !specTypes.has(type));
  return { forward: [...new Set(forward)].sort(), reverse: reverse.sort(), walked, unwalked };
}

export interface Baseline {
  readonly ceiling: number;
  readonly lines: readonly string[];
}

const HEADER = [
  '# GENERATED by scripts/registry-spec-gap.ts (go-to-k/cdkd#8241).',
  '# Spec entries the registry captures lack for a reason a later schema refresh clears',
  '# (a capture older than the bundle, a us-east-1 schema behind the regions the spec',
  '# read). `vp run gen:registry-spec-gap` drops a cleared line and lowers the ceiling.',
  '# The prune never raises the ceiling. A line is added by hand only for such an entry,',
  '# raising the ceiling in a reviewed PR; any other gap is fixed at its cause or given',
  '# a SPEC_ONLY reason.',
];

export function parseBaseline(text: string): Baseline {
  const match = text.match(/^# Ceiling: (\d+)$/m);
  if (match === null) throw new Error('scripts/registry-spec-gap-baseline.txt has no `# Ceiling: N` line');
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return { ceiling: Number(match[1]), lines };
}

export function serializeBaseline(lines: readonly string[], ceiling = lines.length): string {
  return [...HEADER, `# Ceiling: ${ceiling}`, ...[...lines].sort(), ''].join('\n');
}

/** Each way the gaps disagree with the reasons and the baseline. Empty means clean. */
export function problems(gaps: Gaps, baseline: Baseline): string[] {
  const out: string[] = [];
  const forward = new Set(gaps.forward);
  const listed = new Set(baseline.lines);
  for (const entry of gaps.forward) {
    const type = entry.split(' ')[1]!;
    if (isTransformType(type) || Object.hasOwn(SPEC_ONLY, entry) || listed.has(entry)) continue;
    out.push(
      `${entry}: in @aws-cdk/aws-service-spec, absent from the registry captures — find why: fix a refresh script dropping it or a region missing from FALLBACK_REGIONS at that cause, give an entry no regional bundle carries a SPEC_ONLY reason in scripts/registry-spec-gap.ts, and list one a later refresh clears in scripts/registry-spec-gap-baseline.txt (raising its ceiling line in a reviewed PR)`
    );
  }
  for (const entry of Object.keys(SPEC_ONLY)) {
    if (!forward.has(entry)) out.push(`${entry}: SPEC_ONLY entry no longer a gap — remove it`);
  }
  for (const entry of baseline.lines) {
    if (Object.hasOwn(SPEC_ONLY, entry)) out.push(`${entry}: both in SPEC_ONLY and in the baseline`);
    else if (!forward.has(entry)) {
      out.push(`${entry}: stale line in scripts/registry-spec-gap-baseline.txt — run \`vp run gen:registry-spec-gap\``);
    }
  }
  if (new Set(baseline.lines).size !== baseline.lines.length) out.push('the baseline repeats a line');
  if (baseline.lines.length !== baseline.ceiling) {
    out.push(
      `scripts/registry-spec-gap-baseline.txt holds ${baseline.lines.length} lines under \`# Ceiling: ${baseline.ceiling}\` — the two must be equal, and the baseline only shrinks`
    );
  }
  return out;
}

/**
 * The baseline after a refresh: the lines still a gap, never a new one, and a
 * ceiling that never rises, so a hand-added line beyond it stays a problem.
 */
export function pruneBaseline(baseline: Baseline, gaps: Gaps): Baseline {
  const forward = new Set(gaps.forward);
  const lines = [
    ...new Set(baseline.lines.filter((line) => forward.has(line) && !Object.hasOwn(SPEC_ONLY, line))),
  ];
  return { lines, ceiling: Math.min(baseline.ceiling, lines.length) };
}

export function loadSpecView(): SpecView {
  const require = createRequire(import.meta.url);
  const { loadAwsServiceSpecSync } = require('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => {
      all(kind: 'resource'): readonly SpecResource[];
      get(kind: 'typeDefinition', id: string): ReturnType<SpecView['typeDefinition']>;
    };
  };
  const db = loadAwsServiceSpecSync();
  return { resources: db.all('resource'), typeDefinition: (id) => db.get('typeDefinition', id) };
}

export function loadCaptures(): Captures {
  const types = (path: string): unknown =>
    (JSON.parse(readFileSync(path, 'utf8')) as { types: unknown }).types;
  return {
    topLevelProperties: types(TOP_LEVEL_PROPERTIES) as Captures['topLevelProperties'],
    closedObjects: types(CLOSED_OBJECTS) as Captures['closedObjects'],
  };
}

function main(): void {
  const gaps = computeGaps(loadSpecView(), loadCaptures());
  const baseline = parseBaseline(readFileSync(BASELINE_FILE, 'utf8'));
  if (!process.argv.includes('--check')) {
    const kept = pruneBaseline(baseline, gaps);
    writeFileSync(BASELINE_FILE, serializeBaseline(kept.lines, kept.ceiling));
    process.stderr.write(
      `registry-spec-gap: kept ${kept.lines.length} of ${baseline.lines.length} baseline lines\n`
    );
  }
  const found = problems(gaps, parseBaseline(readFileSync(BASELINE_FILE, 'utf8')));
  process.stderr.write(
    `registry-spec-gap: ${gaps.reverse.length} registry types the pinned spec lacks (a spec bump closes them)\n`
  );
  for (const problem of found) process.stderr.write(`  ${problem}\n`);
  // Pruning reports and exits 0: the refresh collects the red from `--check`.
  if (found.length > 0 && process.argv.includes('--check')) process.exit(1);
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) main();
