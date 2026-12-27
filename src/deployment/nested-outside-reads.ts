import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import type { AssetRedirectMap } from '../assets/asset-redirect.js';
import { rewriteTemplateAssetReferences } from '../assets/asset-redirect.js';
import { applyStackTagsToTemplate } from '../provisioning/stack-tag-targets.js';
import { childStackTags, literalRowTags } from '../provisioning/stack-tags.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { previewStackPseudoFields } from '../state/nested-stack-name.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import { isReadableBag } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { withLogMuted } from '../utils/log-mute.js';
import { readsParameterStore } from '../utils/parameter-types.js';
import type { ResolverContext } from './intrinsic-resolver/context.js';
import { IntrinsicFunctionResolver } from './intrinsic-function-resolver.js';
import type { ChildTemplateLoader, NestedTemplate } from './masked-property-fingerprints.js';
import { childTemplateLoader } from './nested-output-templates.js';
import { mayForceNestedRow, type NestedRecordReader } from './nested-ssm-name-check.js';
import { numberParameterText } from './scalar-coerce.js';
import { mentionsMask } from './secret-redaction/recorded-secrecy.js';

type ResolverOptions = NonNullable<ConstructorParameters<typeof IntrinsicFunctionResolver>[1]>;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export interface NestedOutsideReadRows {
  forcedRows: Set<string>;
  /** Rows with an unexplained stored mask, whose update the redacted-read refusal would fail. */
  deferredRows: Set<string>;
}

interface OutsideReadCheck {
  region: string;
  readRecord: NestedRecordReader;
  stateBackend: S3StateBackend;
  /** One of its own: its caches must not serve the run a value read before the run wrote it. */
  resolver: IntrinsicFunctionResolver;
  /** What a cross-stack read resolves through. */
  crossStack: Pick<ResolverContext, 'exportIndex' | 'crossStackPreview'>;
  calculator: DiffCalculator;
  canonicalizeProperties: Parameters<DiffCalculator['calculateDiff']>[3];
  allowedUnsupportedProperties?: ReadonlySet<string> | undefined;
  assetRedirect: AssetRedirectMap | undefined;
}

interface Level {
  template: CloudFormationTemplate;
  stackName: string;
  stackTags: Readonly<Record<string, string>> | undefined;
  resources: Readonly<Record<string, ResourceState>> | undefined;
}

/**
 * Recorded nested stack rows below which a template reads a value from outside the stack (Parameter
 * Store, another stack's export or output) that is no longer the one its record was deployed with.
 * CloudFormation reads those again on every update, so the child runs although its row is
 * unchanged. A value that cannot be compared counts as moved. Reads a child's record, and AWS, only
 * where its template, or one below it, holds such a read.
 */
export async function nestedRowsWithMovedOutsideReads(
  args: OutsideReadCheck &
    Level & {
      nestedTemplates: Readonly<Record<string, string>> | undefined;
      /** Rows that run anyway. */
      alreadyForced?: ReadonlySet<string>;
    }
): Promise<NestedOutsideReadRows> {
  const out: NestedOutsideReadRows = { forcedRows: new Set(), deferredRows: new Set() };
  const loader = childTemplateLoader(args.nestedTemplates);
  if (loader === undefined) return out;
  await Promise.all(
    recordedRows(args).map(async ([logicalId, record]) => {
      if (args.alreadyForced?.has(logicalId) === true) return;
      if (!(await rowMoved(args, args, loader, logicalId, record, new Set()))) return;
      const forceable = mayForceNestedRow(record, args.template.Resources[logicalId]);
      (forceable ? out.forcedRows : out.deferredRows).add(logicalId);
    })
  );
  return out;
}

export function outsideReadResolver(options: {
  region: string;
  cfnFallback: boolean | undefined;
  producerLookup: ResolverOptions['producerLookup'];
  consumerAccount: ResolverOptions['consumerAccount'];
  previewedSsm?: ResolverOptions['previewedSsm'];
}): IntrinsicFunctionResolver {
  const { region, cfnFallback, producerLookup, consumerAccount, previewedSsm } = options;
  return new IntrinsicFunctionResolver(region, {
    quiet: true,
    cfnFallback: cfnFallback ?? true,
    ...(producerLookup && { producerLookup }),
    ...(consumerAccount && { consumerAccount }),
    ...(previewedSsm && { previewedSsm }),
  });
}

function recordedRows({ template, resources }: Level): Array<[string, ResourceState]> {
  return Object.entries(template.Resources ?? {}).flatMap(([logicalId, declared]) => {
    const record =
      resources && Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    return declared?.Type === NESTED_STACK_TYPE && record?.resourceType === NESTED_STACK_TYPE
      ? [[logicalId, record] as [string, ResourceState]]
      : [];
  });
}

async function rowMoved(
  check: OutsideReadCheck,
  parent: Level,
  loader: ChildTemplateLoader,
  logicalId: string,
  record: ResourceState,
  chain: ReadonlySet<string>
): Promise<boolean> {
  const child = loader(logicalId);
  if (child === undefined || chain.has(child.identity)) return false;
  const below = new Set(chain).add(child.identity);
  if (!readsOutsideBelow(child, record, below)) return false;
  const stackName = `${parent.stackName}~${logicalId}`;
  let state: StackState | null | undefined;
  try {
    state = await check.readRecord(stackName, check.region);
  } catch {
    return true;
  }
  if (!state || !isReadableBag(state.resources)) return false;
  const level: Level = {
    template: child.template,
    stackName,
    stackTags: childStackTags(parent.stackTags, literalRowTags(record.properties?.['Tags'])),
    resources: state.resources,
  };
  const passed = passedParameters(record);
  const reads = outsideReadsOf(child.template, passed);
  if (reads !== undefined) {
    const own = state;
    const moved = await withLogMuted(() => ownReadsMoved(check, level, own, passed, reads)).catch(
      () => true
    );
    if (moved) return true;
  }
  const rows = await Promise.all(
    recordedRows(level).map(([id, row]) =>
      rowMoved(check, level, child.childTemplate, id, row, below)
    )
  );
  return rows.includes(true);
}

function readsOutsideBelow(
  child: NestedTemplate,
  record: ResourceState | undefined,
  chain: ReadonlySet<string>
): boolean {
  if (outsideReadsOf(child.template, record && passedParameters(record)) !== undefined) return true;
  return Object.entries(child.template.Resources ?? {}).some(([id, resource]) => {
    if (resource?.Type !== NESTED_STACK_TYPE) return false;
    const next = child.childTemplate(id);
    if (next === undefined || chain.has(next.identity)) return false;
    return readsOutsideBelow(next, undefined, new Set(chain).add(next.identity));
  });
}

/** As `extractParameters` hands them to the child. */
function passedParameters(record: ResourceState): Record<string, string> {
  const given: unknown = record.properties?.['Parameters'];
  if (!isReadableBag(given)) return {};
  return Object.fromEntries(
    Object.entries(given ?? {}).map(([name, value]) => [
      name,
      Array.isArray(value) ? value.map(String).join(',') : String(value),
    ])
  );
}

/** Whether a node reads a value from outside the stack, itself or through what it names. */
type ReadsOutside = (node: unknown) => boolean;

const REFERENCE = '{{resolve:';
/** cdkd never plans an update for a rotated secret, and a pinned version does not move. */
const FIXED_REFERENCE = /\{\{resolve:(?:secretsmanager:|ssm-secure:|ssm:[^{}$]*:\d+\}\})/g;

function holdsMovableReference(text: string): boolean {
  return text.includes(REFERENCE) && text.replace(FIXED_REFERENCE, '').includes(REFERENCE);
}

/** `undefined` where nothing in the template reads one. `passed`: absent where unknown. */
export function outsideReadsOf(
  template: CloudFormationTemplate,
  passed?: Readonly<Record<string, unknown>>
): ReadsOutside | undefined {
  const parameters = new Set<string>();
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const { Type, Default } = (definition ?? {}) as { Type?: unknown; Default?: unknown };
    const given = passed !== undefined && Object.hasOwn(passed, name);
    if (readsParameterStore(Type) || (!given && holdsMovableReference(String(Default ?? '')))) {
      parameters.add(name);
    }
  }
  const mappings = new Set(
    Object.entries(template.Mappings ?? {})
      .filter(([, mapping]) => holdsMovableReference(JSON.stringify(mapping) ?? ''))
      .map(([name]) => name)
  );
  const conditions = new Set<string>();
  const reads: ReadsOutside = (node) => {
    if (typeof node === 'string') return holdsMovableReference(node);
    if (Array.isArray(node)) return node.some(reads);
    if (typeof node !== 'object' || node === null) return false;
    return Object.entries(node).some(([key, value]: [string, unknown]) => {
      const named = Array.isArray(value) ? (value as unknown[])[0] : value;
      switch (key) {
        case 'Fn::ImportValue':
        case 'Fn::GetStackOutput':
          return true;
        case 'Ref':
          return parameters.has(String(value));
        case 'Condition':
          return conditions.has(String(value)) || reads(value);
        case 'Fn::If':
          return conditions.has(String(named)) || reads(value);
        case 'Fn::FindInMap':
          return (
            (typeof named === 'string' ? mappings.has(named) : mappings.size > 0) || reads(value)
          );
        case 'Fn::Sub':
          return (
            reads(value) ||
            [...String(named).matchAll(/\$\{([^!}][^}]*)\}/g)].some((m) =>
              parameters.has(m[1]!.trim())
            )
          );
        default:
          return reads(value);
      }
    });
  };
  const declared = Object.entries(template.Conditions ?? {});
  for (let before = -1; before !== conditions.size;) {
    before = conditions.size;
    for (const [name, node] of declared) if (reads(node)) conditions.add(name);
  }
  const { Resources, Outputs } = template;
  return reads(Resources) || reads(Outputs) ? reads : undefined;
}

async function ownReadsMoved(
  check: OutsideReadCheck,
  level: Level,
  state: StackState,
  passed: Record<string, string>,
  reads: ReadsOutside
): Promise<boolean> {
  const { resolver, region } = check;
  const { stackName } = level;
  const template = structuredClone(level.template);
  if (check.assetRedirect) rewriteTemplateAssetReferences(template, check.assetRedirect);
  const parameters = await resolver.resolveParameters(withoutConstraints(template, passed), passed);
  const context: ResolverContext = {
    template,
    resources: state.resources,
    parameters,
    stateBackend: check.stateBackend,
    stackName,
    ...previewStackPseudoFields(stackName, state, check.stateBackend, region),
    ...check.crossStack,
    // State holds a secret reference as its expression.
    skipDynamicReferences: true,
    recordedSecretValues: new Map(),
  };
  const conditions = await resolver.evaluateConditions({
    ...context,
    evaluateRefusedConditionSection: true,
  });
  context.conditions = conditions;
  const holds = (name: unknown): boolean => typeof name !== 'string' || conditions[name] !== false;
  const resolve = (node: unknown): Promise<unknown> =>
    resolver.resolve(structuredClone(node), context);

  const resources: CloudFormationTemplate['Resources'] = {};
  const records: Record<string, ResourceState> = {};
  for (const [logicalId, declared] of Object.entries(template.Resources ?? {})) {
    if (declared?.Type === 'AWS::CDK::Metadata') continue;
    const record = Object.hasOwn(state.resources, logicalId)
      ? state.resources[logicalId]
      : undefined;
    const present = holds(declared.Condition);
    if (reads({ Condition: declared.Condition }) && present !== (record !== undefined)) return true;
    if (!present || record === undefined || record.resourceType !== declared.Type) continue;
    const keys = Object.keys(declared.Properties ?? {}).filter((key) =>
      reads(declared.Properties![key])
    );
    if (keys.length === 0) continue;
    const properties = picked(declared.Properties!, keys);
    if (await readsMaskedImport(properties, resolve)) return true;
    // The comparison below keeps a value it could not resolve instead of throwing.
    await resolve(properties);
    resources[logicalId] = { Type: declared.Type, Properties: properties };
    records[logicalId] = {
      physicalId: record.physicalId,
      resourceType: record.resourceType,
      ...(record.provisionedBy !== undefined && { provisionedBy: record.provisionedBy }),
      properties: picked(record.properties, keys),
    } as ResourceState;
  }
  if (await outputsMoved(template, state, reads, holds, resolve)) return true;
  if (Object.keys(resources).length === 0) return false;

  const tagged = await applyStackTagsToTemplate(
    { ...template, Resources: resources },
    level.stackTags,
    () => undefined
  );
  for (const [logicalId, { Properties }] of Object.entries(resources)) {
    const target = tagged.Resources[logicalId]!;
    target.Properties = picked(target.Properties ?? {}, Object.keys(Properties ?? {}));
  }
  const changes = await check.calculator.calculateDiff(
    { ...state, resources: records },
    tagged,
    resolve,
    check.canonicalizeProperties,
    check.allowedUnsupportedProperties,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { parameterText: numberParameterText(template, passed), conditions }
  );
  return [...changes.values()].some(({ changeType }) => changeType !== 'NO_CHANGE');
}

/** The child's own run checks what it is passed; a value its record hides would fail here. */
function withoutConstraints(
  template: CloudFormationTemplate,
  passed: Readonly<Record<string, string>>
): CloudFormationTemplate {
  const Parameters = Object.fromEntries(
    Object.entries(template.Parameters ?? {}).map(([name, definition]) => [
      name,
      Object.hasOwn(passed, name) ? { Type: definition.Type } : definition,
    ])
  ) as CloudFormationTemplate['Parameters'];
  return { ...template, ...(Parameters && { Parameters }) };
}

function picked(bag: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(bag ?? {}, key)).map((key) => [key, bag[key]])
  );
}

/** A producer's record hides a NoEcho value as a mask, which reads the same after it moved. */
async function readsMaskedImport(
  node: unknown,
  resolve: (node: unknown) => Promise<unknown>
): Promise<boolean> {
  if (typeof node !== 'object' || node === null) return false;
  if ('Fn::ImportValue' in node || 'Fn::GetStackOutput' in node) {
    return mentionsMask(await resolve(node));
  }
  for (const value of Object.values(node)) {
    if (await readsMaskedImport(value, resolve)) return true;
  }
  return false;
}

async function outputsMoved(
  template: CloudFormationTemplate,
  state: StackState,
  reads: ReadsOutside,
  holds: (condition: unknown) => boolean,
  resolve: (node: unknown) => Promise<unknown>
): Promise<boolean> {
  const recorded = isReadableBag(state.outputs) ? (state.outputs ?? {}) : {};
  for (const [name, output] of Object.entries(template.Outputs ?? {})) {
    const { Value, Condition } = (output ?? {}) as { Value?: unknown; Condition?: unknown };
    if (!reads({ Condition, Value })) continue;
    const present = holds(Condition);
    if (present !== Object.hasOwn(recorded, name)) return true;
    if (!present) continue;
    if (await readsMaskedImport(Value, resolve)) return true;
    if (outputText(await resolve(Value)) !== outputText(recorded[name])) return true;
  }
  return false;
}

function outputText(value: unknown): string {
  return typeof value === 'object' ? (JSON.stringify(value) ?? '') : String(value);
}

/** Marks the rows only a moved outside value runs, so what is shown names that cause. */
export function markOutsideReadChildRuns(
  changes: ReadonlyMap<string, ResourceChange>,
  rows: ReadonlySet<string> | undefined,
  otherwiseForced: ReadonlySet<string>
): void {
  for (const logicalId of rows ?? []) {
    const change = changes.get(logicalId);
    if (otherwiseForced.has(logicalId) || change?.nestedChildHeal !== true) continue;
    if (change.nestedChildSsmKey !== true) change.nestedChildOutsideRead = true;
  }
}

export function nestedOutsideReadDeferredNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a value its template, or one below it, reads from outside the stack (Parameter Store, or another stack's export or output) may have changed, but its record holds a value cdkd stores masked, so this deploy does not run it to send that value; the next deploy that changes the nested stack does`;
}
