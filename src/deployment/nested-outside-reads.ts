import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import type { AssetRedirectMap } from '../assets/asset-redirect.js';
import { rewriteTemplateAssetReferences } from '../assets/asset-redirect.js';
import { applyStackTagsToTemplate } from '../provisioning/stack-tag-targets.js';
import { childStackTags, literalRowTags } from '../provisioning/stack-tags.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { previewStackPseudoFields } from '../state/nested-stack-name.js';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import { isReadableBag } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { withLogMuted } from '../utils/log-mute.js';
import { readsParameterStore } from '../utils/parameter-types.js';
import type { ResolverContext } from './intrinsic-resolver/context.js';
import { IntrinsicFunctionResolver } from './intrinsic-function-resolver.js';
import type { ChildTemplateLoader, NestedTemplate } from './masked-property-fingerprints.js';
import { declaresUnsentProperty, mayBeUnsentProperty } from './nested-unsent-properties.js';
import { mayForceNestedRow, type NestedRecordReader } from './nested-ssm-name-check.js';
import { exportNameText } from './intrinsic-resolver/number-text.js';
import {
  differsOnlyInNumberText,
  numberRespellingsOf,
  numberSpellingsOf,
  readsInputs,
} from './number-spelling-refusal.js';
import { givenParameterTexts, type GivenTexts } from './child-number-spellings.js';
import { declaresNoEcho, noEchoParameterNames } from './noecho-declared.js';
import { exportNameNoEchoParameters, isExportAliasCollision } from './outputs-export-alias.js';
import { numberParameterText } from './scalar-coerce.js';
import { givenNumberTexts } from './scalar-spelling.js';
import {
  countDynamicReferenceOpenings,
  mentionsDynamicReference,
  mentionsMask,
  opensDynamicReferenceTo,
} from './secret-redaction/recorded-secrecy.js';
import { dynamicReferenceTokens } from './secret-redaction/redact-path/reference-tokens.js';

type ResolverOptions = NonNullable<ConstructorParameters<typeof IntrinsicFunctionResolver>[1]>;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export interface NestedOutsideReadRows {
  forcedRows: Set<string>;
  /** Rows where only a value stored masked may differ: the child's own run can tell. */
  unprovenRows: Set<string>;
  /** Rows with an unexplained stored mask, whose update the redacted-read refusal would fail. */
  deferredRows: Set<string>;
}

/** `unproven`: a value stored masked may have moved with what was read. */
type Verdict = 'same' | 'unproven' | 'moved';

interface OutsideReadCheck {
  /**
   * `unsent`: looks instead for a property an SDK write left out and this run sends, because
   * `--prefer-sdk-route` no longer names it.
   */
  subject?: 'outside' | 'unsent';
  /** By stack name: the two subjects resolve a child's parameters and conditions once. */
  contexts: Map<string, Promise<LevelContext>>;
  loader: ChildTemplateLoader | undefined;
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

type LevelContext = ResolverContext & Required<Pick<ResolverContext, 'template' | 'conditions'>>;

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
      /** Rows that run anyway. */
      alreadyForced?: ReadonlySet<string>;
    }
): Promise<NestedOutsideReadRows> {
  const out: NestedOutsideReadRows = {
    forcedRows: new Set(),
    unprovenRows: new Set(),
    deferredRows: new Set(),
  };
  const { loader } = args;
  if (loader === undefined) return out;
  await Promise.all(
    recordedRows(args).map(async ([logicalId, record]) => {
      if (args.alreadyForced?.has(logicalId) === true) return;
      if (passesNewLiteral(record, args.template.Resources[logicalId])) return;
      const verdict = await rowVerdict(args, args, loader, logicalId, record, new Set());
      if (verdict === 'same') return;
      if (!mayForceNestedRow(record, args.template.Resources[logicalId])) {
        out.deferredRows.add(logicalId);
      } else (verdict === 'moved' ? out.forcedRows : out.unprovenRows).add(logicalId);
    })
  );
  return out;
}

/**
 * As `nestedRowsWithMovedOutsideReads`, for the rows below which a property was left unsent. Never
 * force an unproven one: it would run the child again on every deploy.
 */
export async function nestedRowsHoldingUnsentProperties(
  args: Omit<Parameters<typeof nestedRowsWithMovedOutsideReads>[0], 'subject'>
): Promise<NestedOutsideReadRows> {
  return nestedRowsWithMovedOutsideReads({ ...args, subject: 'unsent' });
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

async function rowVerdict(
  check: OutsideReadCheck,
  parent: Level,
  loader: ChildTemplateLoader,
  logicalId: string,
  record: ResourceState,
  chain: ReadonlySet<string>
): Promise<Verdict> {
  const child = loader(logicalId);
  if (child === undefined || chain.has(child.identity)) return 'same';
  const below = new Set(chain).add(child.identity);
  const unsent = check.subject === 'unsent';
  if (!subjectBelow(check, child, record, below)) return 'same';
  const stackName = `${parent.stackName}~${logicalId}`;
  let state: StackState | null | undefined;
  try {
    state = await check.readRecord(stackName, check.region);
  } catch {
    return unsent ? 'unproven' : 'moved';
  }
  if (!state || !isReadableBag(state.resources)) return 'same';
  const level: Level = {
    template: child.template,
    stackName,
    stackTags: childStackTags(parent.stackTags, literalRowTags(record.properties?.['Tags'])),
    resources: state.resources,
  };
  const passed = passedParameters(record);
  const reads = unsent
    ? declaresUnsentProperty(child.template, check.allowedUnsupportedProperties, state.resources)
      ? (): boolean => false
      : undefined
    : (outsideReadsOf(child.template, passed) ??
      (publishesGivenNumber(child.template, givenParameterTexts(child.template, passed), record)
        ? (): boolean => false
        : undefined));
  let own: Verdict = 'same';
  if (reads !== undefined) {
    const recorded = state;
    own = await withLogMuted(() => ownReadsVerdict(check, level, recorded, passed, reads)).catch(
      () => (unsent || mentionsMask(passed) ? 'unproven' : 'moved')
    );
    if (own === 'moved') return own;
  }
  const rows = await Promise.all(
    recordedRows(level).map(async ([id, row]) => {
      const verdict = await rowVerdict(check, level, child.childTemplate, id, row, below);
      // The child's own run would leave such a row too, so running the child sends nothing.
      const left = unsent && !mayForceNestedRow(row, level.template.Resources[id]);
      return left && verdict === 'moved' ? 'unproven' : verdict;
    })
  );
  if (rows.includes('moved')) return 'moved';
  return rows.includes('unproven') ? 'unproven' : own;
}

function subjectBelow(
  check: OutsideReadCheck,
  child: NestedTemplate,
  record: ResourceState | undefined,
  chain: ReadonlySet<string>,
  given = givenParameterTexts(child.template, record ? passedParameters(record) : {})
): boolean {
  const own =
    check.subject === 'unsent'
      ? declaresUnsentProperty(child.template, check.allowedUnsupportedProperties)
      : outsideReadsOf(child.template, record && passedParameters(record)) !== undefined ||
        publishesGivenNumber(child.template, given, record);
  if (own) return true;
  return Object.entries(child.template.Resources ?? {}).some(([id, resource]) => {
    if (resource?.Type !== NESTED_STACK_TYPE) return false;
    const next = child.childTemplate(id);
    if (next === undefined || chain.has(next.identity)) return false;
    const passed = (resource.Properties?.['Parameters'] ?? {}) as Record<string, unknown>;
    const texts = givenParameterTexts(next.template, passed, given);
    return subjectBelow(check, next, undefined, new Set(chain).add(next.identity), texts);
  });
}

/** Such a row changes by itself, so its child runs whatever it reads. */
function passesNewLiteral(record: ResourceState, declared: TemplateResource | undefined): boolean {
  const passes: unknown = declared?.Properties?.['Parameters'];
  if (!isObject(passes)) return false;
  const recorded = passedParameters(record);
  return Object.entries(passes).some(
    ([name, value]) => typeof value === 'string' && !Object.hasOwn(recorded, name)
  );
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

/**
 * cdkd never plans an update for a rotated secret, and a pinned version does not move. Counts
 * openings: a reference a template joins from pieces is no whole token yet.
 */
function holdsMovableReference(text: string): boolean {
  if (!mentionsDynamicReference(text)) return false;
  const pinned = dynamicReferenceTokens(text).filter(
    (token) => opensDynamicReferenceTo(token, 'ssm') && /:\d+\}\}$/.test(token)
  );
  return (
    countDynamicReferenceOpenings(text) >
    countDynamicReferenceOpenings(text, 'secretsmanager') +
      countDynamicReferenceOpenings(text, 'ssm-secure') +
      pinned.length
  );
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
          return typeof value === 'string' && parameters.has(value);
        case 'Condition':
          return (typeof value === 'string' && conditions.has(value)) || reads(value);
        case 'Fn::If':
          return (typeof named === 'string' && conditions.has(named)) || reads(value);
        case 'Fn::FindInMap':
          return (
            (typeof named === 'string' ? mappings.has(named) : mappings.size > 0) || reads(value)
          );
        case 'Fn::Sub':
          return (
            reads(value) ||
            (typeof named === 'string' &&
              substituted(named).some((variable) => parameters.has(variable)))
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
  const read =
    Object.values(template.Resources ?? {}).some((r) =>
      reads({ Condition: r?.Condition, Properties: r?.Properties })
    ) || reads(template.Outputs);
  return read ? reads : undefined;
}

/** Whether an export name may give one of the Number parameters `numbers` itself, not text with it. */
function mayBeNumber(name: unknown, numbers: ReadonlySet<string>): boolean {
  if (typeof name !== 'object' || name === null) return false;
  return Object.entries(name).some(([key, value]: [string, unknown]) =>
    key === 'Ref'
      ? typeof value === 'string' && numbers.has(value)
      : key !== 'Fn::Sub' && key !== 'Fn::Join' && mayBeNumber(value, numbers)
  );
}

/**
 * Whether an output may be recorded as the number of a Number parameter it reads, or an export
 * named by one be missing. `record`, the nested stack's row, repeats the outputs: one already
 * published as the text costs no read.
 */
function publishesGivenNumber(
  template: CloudFormationTemplate,
  given: ReadonlyMap<string, GivenTexts>,
  record?: ResourceState
): boolean {
  const numbers = new Set<string>();
  const respelled = new Set<string>();
  const texts = new Set<string>();
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const Type = (definition as { Type?: unknown } | null)?.Type;
    if (Type !== 'Number' && Type !== 'List<Number>') continue;
    if (!declaresNoEcho(definition)) numbers.add(name);
    const { texts: items, open } = given.get(name) ?? { texts: [], open: true };
    if (open) respelled.add(name);
    const trimmed = items.map((item) => item.trim());
    for (const [item] of numberRespellingsOf(new Map([[name, trimmed]]))) {
      respelled.add(name);
      texts.add(item);
    }
  }
  if (numbers.size === 0 && respelled.size === 0) return false;
  const attributes = record?.attributes ?? {};
  const listed = Object.keys(attributes).some((key) => key.startsWith('Outputs.'));
  return Object.entries(template.Outputs ?? {}).some(([name, output]) => {
    if (mayBeNumber(output?.Export?.Name, numbers)) return true;
    if (respelled.size === 0) return false;
    if (readsInputs(output?.Export?.Name, respelled)) return true;
    if (!readsInputs(output?.Value, respelled)) return false;
    const published = attributes[`Outputs.${name}`];
    if (published === undefined) return !listed;
    const plain = isObject(output.Value) && ('Ref' in output.Value || 'Fn::Select' in output.Value);
    return !(plain && typeof published === 'string' && texts.has(published));
  });
}

/**
 * Whether the record holds an output an earlier cdkd published with a Number parameter's number in
 * place of its text, or lacks an export it dropped because a Number parameter names it: the child
 * runs once to publish them.
 */
async function publishesEarlierNumber(
  context: LevelContext,
  state: StackState,
  holds: ConditionVerdict,
  publish: (node: unknown) => Promise<unknown>,
  /** Without `publishes`: a Number gives its number. */
  resolve: (node: unknown) => Promise<unknown>
): Promise<boolean> {
  const spellings = numberSpellingsOf(context.givenNumberTexts ?? new Map(), undefined, []);
  if (!isReadableBag(state.outputs)) return false;
  const outputs = Object.entries(context.template.Outputs ?? {});
  const parameters = new Set(Object.keys(context.template.Parameters ?? {}));
  const names = new Set(
    outputs.flatMap(([name, o]) => (holds(o.Condition) === true ? [name] : []))
  );
  for (const [name, output] of outputs) {
    if (
      names.has(name) &&
      Object.hasOwn(state.outputs ?? {}, name) &&
      !selectsByUnknown(output.Export?.Name, holds)
    ) {
      const exportName = output.Export?.Name;
      const known = namesKnownTo(state);
      const number =
        mayBeNumber(exportName, parameters) && (await resolve(exportName).catch(() => undefined));
      const exported =
        (Number.isFinite(number) || readsInputs(exportName, spellings.readers)) &&
        exportNameText(await publish(exportName).catch(() => undefined));
      if (
        typeof exported === 'string' &&
        !known.has(exported) &&
        (Number.isFinite(number) ||
          [...known].some((one) =>
            differsOnlyInNumberText(one, exported, spellings.respellings)
          )) &&
        !isExportAliasCollision(exported, name, names) &&
        !readsNoEcho(exportName, context.template, holds)
      ) {
        return true;
      }
    }
    if (spellings.respellings.size === 0) continue;
    if (!readsInputs(output?.Value, spellings.readers) || holds(output.Condition) !== true)
      continue;
    const recorded = Object.hasOwn(state.outputs ?? {}, name) ? state.outputs?.[name] : undefined;
    if (recorded === undefined || mentionsMask(recorded)) continue;
    const now = await publish(output.Value).catch(() => undefined);
    if (
      now !== undefined &&
      differsOnlyInNumberText(outputText(recorded), outputText(now), spellings.respellings)
    ) {
      return true;
    }
  }
  return false;
}

function substituted(text: string): string[] {
  return [...text.matchAll(/\$\{([^!}][^}]*)\}/g)].map((m) => m[1]!.trim());
}

/** Conditions over a hidden parameter value or a secret reference: their verdict is not known here. */
function conditionsOnHiddenParameters(
  template: CloudFormationTemplate,
  passed: Readonly<Record<string, string>>
): ReadonlySet<string> {
  const hides = (name: string): boolean =>
    mentionsMask(passed[name] ?? '') || mentionsDynamicReference(passed[name] ?? '');
  const found = new Set<string>();
  const reads = (node: unknown): boolean => {
    if (typeof node === 'string') {
      return (
        substituted(node).some(hides) ||
        countDynamicReferenceOpenings(node, 'secretsmanager') > 0 ||
        countDynamicReferenceOpenings(node, 'ssm-secure') > 0
      );
    }
    if (typeof node !== 'object' || node === null) return false;
    return Object.entries(node).some(([key, value]: [string, unknown]) => {
      if (typeof value !== 'string') return reads(value);
      if (key === 'Ref') return hides(value);
      return key === 'Condition' ? found.has(value) : reads(value);
    });
  };
  const declared = Object.entries(template.Conditions ?? {});
  for (let before = -1; before !== found.size;) {
    before = found.size;
    for (const [name, node] of declared) if (reads(node)) found.add(name);
  }
  return found;
}

/** What a template's `Fn::If` selects here; `undefined` for a condition not known. */
type ConditionVerdict = (name: unknown) => boolean | undefined;

function branchOf(node: unknown, holds: ConditionVerdict): { branch: unknown } | undefined {
  const args = isObject(node) ? node['Fn::If'] : undefined;
  if (!Array.isArray(args)) return undefined;
  const verdict = holds(args[0]);
  return verdict === undefined ? undefined : { branch: args[verdict ? 1 : 2] as unknown };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A node without the branches a condition skips. One over an outside value stays whole: another
 * branch may have been selected when the record was written.
 */
function selected(node: unknown, reads: ReadsOutside, holds: ConditionVerdict): unknown {
  if (Array.isArray(node)) return node.map((item) => selected(item, reads, holds));
  if (!isObject(node)) return node;
  const chosen = branchOf(node, holds);
  if (chosen !== undefined && !reads({ Condition: (node['Fn::If'] as unknown[])[0] })) {
    return selected(chosen.branch, reads, holds);
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, selected(value, reads, holds)])
  );
}

function selectsByUnknown(node: unknown, holds: ConditionVerdict): boolean {
  if (typeof node !== 'object' || node === null) return false;
  const chosen = branchOf(node, holds);
  if (chosen !== undefined) return selectsByUnknown(chosen.branch, holds);
  return 'Fn::If' in node || Object.values(node).some((value) => selectsByUnknown(value, holds));
}

/**
 * `desired` with each value the record holds masked taken from the record, and whether one of those
 * reads a value from outside, which the mask hides the movement of.
 */
function asRecordedMasks(
  raw: unknown,
  recorded: unknown,
  desired: unknown,
  reads: ReadsOutside
): { value: unknown; unproven: boolean } {
  if (!mentionsMask(recorded)) return { value: desired, unproven: false };
  const inner = (key: string | number): { value: unknown; unproven: boolean } =>
    asRecordedMasks(
      (raw as Record<string | number, unknown>)[key],
      (recorded as Record<string | number, unknown>)[key],
      (desired as Record<string | number, unknown>)[key],
      reads
    );
  if (
    Array.isArray(raw) &&
    Array.isArray(recorded) &&
    Array.isArray(desired) &&
    raw.length === recorded.length &&
    raw.length === desired.length
  ) {
    const items = raw.map((_, index) => inner(index));
    return { value: items.map((i) => i.value), unproven: items.some((i) => i.unproven) };
  }
  const isIntrinsic =
    isObject(raw) && Object.keys(raw).some((key) => key === 'Ref' || key.startsWith('Fn::'));
  if (isObject(raw) && !isIntrinsic && isObject(recorded) && isObject(desired)) {
    const members = Object.keys(desired).map((key) => [key, inner(key)] as const);
    return {
      value: Object.fromEntries(members.map(([key, { value }]) => [key, value])),
      unproven: members.some(([, { unproven }]) => unproven),
    };
  }
  return { value: recorded, unproven: reads(raw) };
}

async function levelContext(
  check: OutsideReadCheck,
  level: Level,
  state: StackState,
  passed: Record<string, string>
): Promise<LevelContext> {
  const { resolver, region } = check;
  const { stackName } = level;
  const template = structuredClone(level.template);
  if (check.assetRedirect) rewriteTemplateAssetReferences(template, check.assetRedirect);
  const parameters = await resolver.resolveParameters(template, passed, {
    asDeployed: true,
  });
  const context: ResolverContext = {
    template,
    resources: state.resources,
    parameters,
    stateBackend: check.stateBackend,
    stackName,
    ...previewStackPseudoFields(stackName, state, check.stateBackend, region),
    ...check.crossStack,
    suppliedParameterTexts: passed,
    givenNumberTexts: givenNumberTexts(template, parameters, passed),
    // State holds a secret reference as its expression.
    skipDynamicReferences: true,
    recordedSecretValues: new Map(),
  };
  const conditions = await resolver.evaluateConditions({
    ...context,
    evaluateRefusedConditionSection: true,
  });
  return { ...context, template, conditions };
}

async function ownReadsVerdict(
  check: OutsideReadCheck,
  level: Level,
  state: StackState,
  passed: Record<string, string>,
  reads: ReadsOutside
): Promise<Verdict> {
  const { resolver } = check;
  let pending = check.contexts.get(level.stackName);
  if (pending === undefined) {
    pending = levelContext(check, level, state, passed);
    check.contexts.set(level.stackName, pending);
  }
  const context = await pending;
  const { template, conditions } = context;
  const unknown = conditionsOnHiddenParameters(template, passed);
  const holds: ConditionVerdict = (name) =>
    typeof name !== 'string' ? true : unknown.has(name) ? undefined : conditions[name] !== false;
  let unproven = false;
  const resolve = (node: unknown): Promise<unknown> =>
    resolver.resolve(structuredClone(node), context);
  const publish = (node: unknown): Promise<unknown> =>
    resolver.resolve(structuredClone(node), { ...context, publishes: true });

  const resources: CloudFormationTemplate['Resources'] = {};
  const records: Record<string, ResourceState> = {};
  for (const [logicalId, declared] of Object.entries(template.Resources ?? {})) {
    if (declared?.Type === 'AWS::CDK::Metadata') continue;
    const record = Object.hasOwn(state.resources, logicalId)
      ? state.resources[logicalId]
      : undefined;
    const present = holds(declared.Condition);
    if (reads({ Condition: declared.Condition })) {
      if (present === undefined) unproven = true;
      else if (present !== (record !== undefined)) return 'moved';
    }
    if (present === false || record === undefined || record.resourceType !== declared.Type) {
      continue;
    }
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(declared.Properties ?? {})) {
      const live = selected(value, reads, holds);
      const considered =
        check.subject === 'unsent'
          ? record.provisionedBy !== 'cc-api' &&
            mayBeUnsentProperty(declared.Type, key, live, check.allowedUnsupportedProperties)
          : reads(live);
      if (!considered) continue;
      if (selectsByUnknown(value, holds) || (await readsMaskedImport(value, holds, resolve))) {
        unproven = true;
        continue;
      }
      // The comparison below keeps a value it could not resolve instead of throwing.
      const desired = await resolve(value);
      const recorded = isReadableBag(record.properties) ? record.properties?.[key] : undefined;
      properties[key] = value;
      if (!mentionsMask(recorded)) continue;
      const settled = asRecordedMasks(live, recorded, desired, reads);
      unproven ||= settled.unproven;
      properties[key] = settled.value;
    }
    const keys = Object.keys(properties);
    if (keys.length === 0) continue;
    resources[logicalId] = { Type: declared.Type, Properties: properties };
    records[logicalId] = {
      physicalId: record.physicalId,
      resourceType: record.resourceType,
      ...(record.provisionedBy !== undefined && { provisionedBy: record.provisionedBy }),
      properties: picked(record.properties, keys),
    } as ResourceState;
  }
  const outputs = await outputsVerdict(template, state, reads, holds, publish, resolve);
  if (outputs === 'moved') return outputs;
  if (
    check.subject !== 'unsent' &&
    (await publishesEarlierNumber(context, state, holds, publish, resolve))
  )
    return 'moved';
  const settled: Verdict = unproven ? 'unproven' : outputs;
  if (Object.keys(resources).length === 0) return settled;

  const tagged = await applyStackTagsToTemplate(
    { ...template, Resources: resources },
    level.stackTags,
    () => undefined,
    state.resources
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
    {
      parameterText: numberParameterText(template, passed),
      conditions,
      given: context.givenNumberTexts,
    }
  );
  const moved = [...changes.values()].some(({ changeType }) => changeType !== 'NO_CHANGE');
  return moved ? 'moved' : settled;
}

function picked(bag: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(bag ?? {}, key)).map((key) => [key, bag[key]])
  );
}

/** A producer's record hides a NoEcho value as a mask, which reads the same after it moved. */
async function readsMaskedImport(
  node: unknown,
  holds: ConditionVerdict,
  resolve: (node: unknown) => Promise<unknown>
): Promise<boolean> {
  if (typeof node !== 'object' || node === null) return false;
  const chosen = branchOf(node, holds);
  if (chosen !== undefined) return readsMaskedImport(chosen.branch, holds, resolve);
  if ('Fn::ImportValue' in node || 'Fn::GetStackOutput' in node) {
    return mentionsMask(await resolve(node));
  }
  for (const value of Object.values(node)) {
    if (await readsMaskedImport(value, holds, resolve)) return true;
  }
  return false;
}

async function outputsVerdict(
  template: CloudFormationTemplate,
  state: StackState,
  reads: ReadsOutside,
  holds: ConditionVerdict,
  resolve: (node: unknown) => Promise<unknown>,
  /** Without `publishes`: a Number gives its number. */
  asNumber: (node: unknown) => Promise<unknown>
): Promise<Verdict> {
  const recorded = isReadableBag(state.outputs) ? (state.outputs ?? {}) : {};
  const exportNames = namesKnownTo(state);
  let verdict: Verdict = 'same';
  for (const [name, output] of Object.entries(template.Outputs ?? {})) {
    const { Value, Condition, Export } = (output ?? {}) as {
      Value?: unknown;
      Condition?: unknown;
      Export?: { Name?: unknown };
    };
    const exported = Export?.Name;
    if (!reads({ Condition, Value, exported })) continue;
    const present = holds(Condition);
    if (present === undefined) {
      verdict = 'unproven';
      continue;
    }
    if (present !== Object.hasOwn(recorded, name)) return 'moved';
    if (!present) continue;
    if (reads(exported) && selectsByUnknown(exported, holds)) {
      verdict = 'unproven';
    } else if (
      reads(exported) &&
      // The deploy refuses such a name, so its number is never recorded.
      !(readsNoEcho(exported, template, holds) && typeof (await asNumber(exported)) === 'number')
    ) {
      const now = exportNameText(await resolve(exported));
      // Two exports may have swapped their names.
      if (
        typeof now === 'string' &&
        !mentionsMask(now) &&
        (!exportNames.has(now) || outputText(recorded[now]) !== outputText(recorded[name]))
      ) {
        return 'moved';
      }
    }
    if (!reads(selected(Value, reads, holds))) continue;
    if (
      mentionsMask(recorded[name]) ||
      selectsByUnknown(Value, holds) ||
      (await readsMaskedImport(Value, holds, resolve))
    ) {
      verdict = 'unproven';
    } else if (outputText(await resolve(Value)) !== outputText(recorded[name])) {
      return 'moved';
    }
  }
  return verdict;
}

/** The deploy never publishes under a name that reads a NoEcho parameter. */
function readsNoEcho(
  exportName: unknown,
  template: CloudFormationTemplate,
  holds: ConditionVerdict
): boolean {
  const conditions = Object.fromEntries(
    Object.keys(template.Conditions ?? {}).flatMap((name) => {
      const verdict = holds(name);
      return verdict === undefined ? [] : [[name, verdict]];
    })
  );
  const parameters = noEchoParameterNames(template);
  return exportNameNoEchoParameters(exportName, { parameters, conditions }).length > 0;
}

function namesKnownTo(state: StackState): ReadonlySet<string> {
  return new Set(state.exportNames ?? Object.keys(state.outputs ?? {}));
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
  return safeMsg`Nested stack ${logicalId}: a value its template, or one below it, reads from outside the stack (Parameter Store, or another stack's export or output), or the spelling of a Number parameter it publishes, may have changed, but its record holds a value cdkd stores masked, so this deploy does not run it to send that value; the next deploy that changes the nested stack does`;
}

export function nestedOutsideReadUnprovenNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a value its template, or one below it, reads from outside the stack (Parameter Store, or another stack's export or output) is used together with a value cdkd stores masked, so this diff cannot tell whether it changed; the deploy runs the nested stack and updates only what did`;
}
