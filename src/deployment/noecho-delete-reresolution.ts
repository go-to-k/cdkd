import { holdsMaskLeaf, mentionsDynamicReference } from './secret-redaction/recorded-secrecy.js';
import * as fs from 'node:fs';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { IntrinsicFunctionResolver } from './intrinsic-function-resolver.js';
import {
  type NoEchoCoordinate,
  type RecordedSecretValues,
  carryLogOnlyValues,
  carryLogOnlyValuesCarriedBy,
  createSecretMasker,
  hasMaskableValues,
  noEchoLeavesOf,
  noEchoParameterNodesAt,
  recordedNoEchoValuesOf,
  recordLogOnlyParameterValue,
  replaceAtCoordinates,
  valueAtCoordinate,
} from './secret-redaction.js';
import { canonicalJson } from './secret-redaction/noecho-leaves.js';
import {
  type InputFingerprinter,
  type MaskedInputSources,
  type PassedParameterClass,
  classifyPassedParameters,
  inputFingerprinter,
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  parameterInputsFor,
} from './masked-property-fingerprints.js';
import { carriesResolvedSecret } from '../provisioning/custom-resource-secure-references.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { isNoEchoDeclared } from './noecho-declared.js';

/**
 * Re-resolving a record's `NoEcho` coordinates into a custom resource's
 * `Delete` payload (go-to-k/cdkd#4682).
 *
 * Schema v11 persists `***` wherever a `NoEcho` parameter served a property
 * (`ResourceState.noEchoLeaves`), so the record no longer holds what the
 * handler was created with, and a custom resource's delete is skipped rather
 * than sending the mask (`CR_NOECHO_PROPERTIES_SKIP_REASON`). A command that
 * HOLDS the template re-resolves each marked coordinate from TODAY's template
 * and the parameters it binds, as the deploy would, and the provider sends
 * that payload instead. Nothing here is persisted: the values live in this
 * object for one delete, and every text the delete prints or throws is masked
 * with {@link NoEchoDeleteValues.maskSecrets}.
 *
 * Fail-closed: a coordinate is re-resolved only when today's template still
 * reads a `NoEcho` PARAMETER at it, for a resource of the same type, with the
 * property's template text unchanged where the record hashed it. A coordinate
 * an attribute fills (a producer that DECLARED it `NoEcho`) has no template
 * value; the provider keeps the skip for any coordinate left without one.
 */
export interface NoEchoDeleteValues {
  /** Today's value per re-resolved coordinate. In memory only. */
  readonly leaves: readonly { readonly coordinate: NoEchoCoordinate; readonly value: unknown }[];
  /** Masks every re-resolved value, and the `NoEcho` values read, in a text about to be printed. */
  readonly maskSecrets: (text: string) => string;
}

/**
 * The delete providers that read {@link NoEchoDeleteValues}: a custom
 * resource, and a nested-stack row handing them to its child. No other
 * provider's `DeleteContext` is given the plaintext.
 */
export function readsNoEchoDeleteValues(resourceType: string): boolean {
  return (
    resourceType === 'AWS::CloudFormation::CustomResource' ||
    resourceType.startsWith('Custom::') ||
    resourceType === 'AWS::CloudFormation::Stack'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The record's `noEchoLeaves` coordinates whose value holds the mask. */
export function maskedNoEchoCoordinates(
  properties: unknown,
  recordedLeaves: readonly NoEchoCoordinate[] | undefined
): NoEchoCoordinate[] {
  return (recordedLeaves ?? []).filter((coordinate) =>
    holdsMaskLeaf(valueAtCoordinate(properties, coordinate))
  );
}

/**
 * The payload a delete sends: `properties` with each masked recorded
 * coordinate replaced by its re-resolved value, and the coordinates left
 * without one. `properties` itself is never mutated.
 */
export function applyNoEchoDeleteValues<T>(
  properties: T,
  recordedLeaves: readonly NoEchoCoordinate[] | undefined,
  values: NoEchoDeleteValues | undefined
): { payload: T; unresolved: NoEchoCoordinate[] } {
  const masked = maskedNoEchoCoordinates(properties, recordedLeaves);
  if (masked.length === 0) return { payload: properties, unresolved: [] };
  const byKey = new Map(
    (values?.leaves ?? []).map((leaf) => [canonicalJson(leaf.coordinate), leaf])
  );
  const entries: { coordinate: NoEchoCoordinate; value: unknown }[] = [];
  const unresolved: NoEchoCoordinate[] = [];
  for (const coordinate of masked) {
    const leaf = byKey.get(canonicalJson(coordinate));
    if (leaf === undefined) unresolved.push(coordinate);
    else entries.push({ coordinate, value: leaf.value });
  }
  if (unresolved.length > 0) return { payload: properties, unresolved };
  return { payload: replaceAtCoordinates(properties, entries), unresolved };
}

/** Every scalar leaf of `value` recorded as a log-only needle of `bag`. */
function recordLeaves(bag: RecordedSecretValues, value: unknown): void {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const child of Object.values(value)) recordLeaves(bag, child);
    return;
  }
  recordLogOnlyParameterValue(bag, value);
}

/**
 * Whether the top-level property holding `coordinate` is today what the deploy
 * that wrote the record sent: its template TEXT (`maskedPropertyFingerprints`,
 * go-to-k/cdkd#4451) and, where the record holds one bound to that text, its
 * resolved non-secret INPUTS (`maskedPropertyInputFingerprints`, #4543: a
 * changed `Default`, a flipped condition, a dropped `AWS::NoValue` element). A
 * coordinate whose property moved may read ANOTHER source today, so it is
 * refused. An entry the record holds but cannot compare (a refused or
 * malformed text hash, an input fingerprint unknown today) refuses too; only
 * a property the record never fingerprinted (an older cdkd) is accepted.
 */
async function fingerprintsUnchanged(
  record: ResourceState,
  templateProperties: unknown,
  coordinate: NoEchoCoordinate,
  fingerprinter: InputFingerprinter | undefined
): Promise<boolean> {
  const key = coordinate[0];
  if (typeof key !== 'string') return false;
  const props =
    templateProperties !== null && typeof templateProperties === 'object'
      ? (templateProperties as Record<string, unknown>)
      : {};
  const raw = (record as { maskedPropertyFingerprints?: unknown }).maskedPropertyFingerprints;
  const hasEntry = raw !== null && typeof raw === 'object' && Object.hasOwn(raw, key);
  if (!hasEntry) return true;
  const recorded = maskedPropertyFingerprintsOf(record).get(key);
  if (recorded === undefined || !Object.hasOwn(props, key)) return false;
  if (recorded !== maskedPropertyFingerprint(props[key])) return false;
  const bound = maskedPropertyInputFingerprintsOf(record).get(key);
  if (bound === undefined) return true;
  // Same text half by construction, so the whole strings compare the inputs.
  const now = fingerprinter === undefined ? undefined : await fingerprinter(key);
  return now !== undefined && now === bound;
}

/**
 * The deploy's twin (a replacement deleting the resource it replaced): the
 * resource is still in the template, so the values are today's RESOLVED bag
 * at each coordinate the template still serves from a `NoEcho` parameter.
 * `secrets` is the resolution pass's bag; it is copied, never written. Two
 * routes replace a custom resource still in its template. One is
 * `cdkd deploy --recreate-via-cc-api <id>`: validation does not refuse a custom
 * type and `getProviderFor` rule 1 sends both halves to the custom-resource
 * provider. The other route is an in-place update whose handler answered a
 * new physical id, whose old id is deleted after the deploy (#6117). Nothing
 * else does (no create-only list, #1016; a `ServiceToken` change is refused,
 * #4749), and this fails closed where it cannot re-resolve.
 */
export async function noEchoDeleteValuesFromResolved(options: {
  record: ResourceState;
  templateResource: { Type?: unknown; Properties?: unknown } | undefined;
  resolvedProperties: Record<string, unknown> | undefined;
  noEchoParameters: ReadonlySet<string>;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  secrets: RecordedSecretValues;
  /** This deploy's input-fingerprint sources (`deploy-engine/resolver-context.ts`'s `maskedInputSources`). */
  inputSources?: MaskedInputSources | undefined;
}): Promise<NoEchoDeleteValues | undefined> {
  const { record, templateResource, resolvedProperties } = options;
  // Only the providers that read the values are handed plaintext.
  if (!readsNoEchoDeleteValues(record.resourceType)) return undefined;
  const masked = maskedNoEchoCoordinates(record.properties, noEchoLeavesOf(record));
  if (masked.length === 0 || templateResource === undefined || resolvedProperties === undefined) {
    return undefined;
  }
  if (templateResource.Type !== record.resourceType) return undefined;
  // A resolved SECRET in this resource's bag: a custom resource's create and
  // update refuse to send one (#4009), so its delete sends none either.
  if (carriesResolvedSecret(options.secrets)) return undefined;
  const nodes = noEchoParameterNodesAt(
    templateResource.Properties,
    resolvedProperties,
    options.noEchoParameters,
    options.conditions
  );
  const bag: RecordedSecretValues = new Map(options.secrets);
  carryLogOnlyValues(options.secrets, bag);
  const templateProps = isRecord(templateResource.Properties) ? templateResource.Properties : {};
  const fingerprinter =
    options.inputSources === undefined
      ? undefined
      : inputFingerprinter(templateProps, options.inputSources);
  const leaves: { coordinate: NoEchoCoordinate; value: unknown }[] = [];
  for (const coordinate of masked) {
    if (!nodes.has(canonicalJson(coordinate))) continue;
    if (!(await fingerprintsUnchanged(record, templateProps, coordinate, fingerprinter))) continue;
    const value = valueAtCoordinate(resolvedProperties, coordinate);
    if (value === undefined || holdsMaskLeaf(value)) continue;
    recordLeaves(bag, value);
    leaves.push({ coordinate, value });
  }
  if (leaves.length === 0) return undefined;
  return { leaves, maskSecrets: createSecretMasker(bag) };
}

/** Pseudo parameters a template-only resolution can answer without the stack's resources. */
const PSEUDO_PARAMETERS = new Set([
  'AWS::Region',
  'AWS::Partition',
  'AWS::URLSuffix',
  'AWS::AccountId',
  'AWS::StackName',
]);
const SUB_VARIABLE = /\$\{([^}!][^}]*)\}/g;
const PARAMETER_ONLY_INTRINSICS = new Set([
  'Ref',
  'Fn::Join',
  'Fn::Sub',
  'Fn::Select',
  'Fn::Split',
  'Fn::Base64',
]);

/**
 * Whether `node` is built from parameters, the pseudo parameters above and
 * literals alone. A destroy resolves with no resource records, so anything
 * reading a resource, a condition, another stack or a dynamic reference is
 * refused rather than guessed.
 */
function readsParametersOnly(
  node: unknown,
  declared: ReadonlySet<string>,
  refused: ReadonlySet<string>
): boolean {
  const isParameter = (name: unknown): boolean =>
    typeof name === 'string' &&
    ((declared.has(name) && !refused.has(name)) || PSEUDO_PARAMETERS.has(name));
  const walk = (value: unknown): boolean => {
    if (typeof value === 'string') return !mentionsDynamicReference(value);
    if (value === null || typeof value !== 'object') return true;
    if (Array.isArray(value)) return value.every(walk);
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const intrinsic =
      keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))
        ? keys[0]!
        : undefined;
    if (keys.includes('Condition')) return false;
    if (intrinsic === undefined) return Object.values(record).every(walk);
    if (!PARAMETER_ONLY_INTRINSICS.has(intrinsic)) return false;
    const argument = record[intrinsic];
    if (intrinsic === 'Ref') return isParameter(argument);
    if (intrinsic === 'Fn::Sub') {
      const [text, variables] = Array.isArray(argument) ? argument : [argument, undefined];
      if (typeof text !== 'string' || mentionsDynamicReference(text)) return false;
      const local =
        variables !== null && typeof variables === 'object' && !Array.isArray(variables)
          ? (variables as Record<string, unknown>)
          : undefined;
      if (Array.isArray(argument) && argument.length === 2 && local === undefined) return false;
      for (const match of text.matchAll(SUB_VARIABLE)) {
        // Untrimmed, unlike `subStringReadsNoEcho`: a padded `${ P }` is
        // refused here rather than read as `P` (fail closed).
        const name = match[1]!;
        if (local !== undefined && Object.hasOwn(local, name)) continue;
        if (!isParameter(name)) return false;
      }
      return local === undefined || Object.values(local).every(walk);
    }
    return walk(argument);
  };
  return walk(node);
}

/** What a destroy re-resolves from: one stack's synthesized template and the values it binds. */
export interface TemplateNoEchoReresolverOptions {
  template: CloudFormationTemplate;
  stackName: string;
  region: string;
  /** Child template files one level below this stack, by logical id (`StackInfo.nestedTemplates`). */
  nestedTemplates?: Readonly<Record<string, string>> | undefined;
  /** A nested child's parameter values, from its parent's row. Absent at the top level. */
  parameters?: Record<string, string> | undefined;
  /** A child's parameters whose value carries a parent's `NoEcho` value. */
  inheritedNoEchoParameters?: ReadonlySet<string> | undefined;
  /** A child's parameters the parent could not re-resolve (still the mask): never read. */
  maskedParameters?: ReadonlySet<string> | undefined;
  /** The parent's log-only needles, so the child's masks cover what it was handed. */
  inheritedSecrets?: RecordedSecretValues | undefined;
  /** How the parent classed each value it passes (#4543), for the child's input fingerprints. */
  passedClasses?: ReadonlyMap<string, PassedParameterClass> | undefined;
  /**
   * The parent's {@link TemplateNoEchoReresolver.printingNoEchoValues}, read by
   * the child's alone (go-to-k/cdkd#3869): a parent row written before schema
   * v11 names no `noEchoLeaves`, so nothing else says which child parameter
   * carries one. PRINT-ONLY: never bound, compared or sent.
   */
  printingSeed?: RecordedSecretValues | undefined;
}

/**
 * The template-holding source a `cdkd destroy` threads to its deletes
 * (go-to-k/cdkd#4682). `cdkd state destroy` holds no template and builds none,
 * so its deletes keep the skip. Every failure (an unbindable parameter, an
 * unreadable child template, a resolution error) answers "nothing re-resolved"
 * and is logged at debug WITHOUT the error text, which can carry a value.
 */
export class TemplateNoEchoReresolver {
  private readonly logger = getLogger().child('NoEchoDeleteReresolution');
  private readonly resolver: IntrinsicFunctionResolver;
  private parametersPromise: Promise<Record<string, unknown> | undefined> | undefined;
  private printingNoEchoPromise: Promise<RecordedSecretValues | undefined> | undefined;
  private readonly noEchoParameters: ReadonlySet<string>;
  private readonly options: TemplateNoEchoReresolverOptions;

  constructor(options: TemplateNoEchoReresolverOptions) {
    this.options = options;
    this.resolver = new IntrinsicFunctionResolver(options.region);
    const declared = new Set<string>();
    const section = options.template.Parameters;
    if (section !== null && typeof section === 'object') {
      for (const [name, definition] of Object.entries(section)) {
        const noEcho = (definition as { NoEcho?: unknown } | undefined)?.NoEcho;
        if (isNoEchoDeclared(noEcho)) declared.add(name);
      }
    }
    for (const name of options.inheritedNoEchoParameters ?? []) declared.add(name);
    this.noEchoParameters = declared;
  }

  /**
   * The synthesized template this source holds -- `usable` and of the
   * record's region -- when it is `stackName`'s own, else `undefined`.
   * go-to-k/cdkd#7710 reads the type and `DeletionPolicy` of a create only the
   * create-token ledger names from it; a destroy context passed down to
   * another stack's record (a child record's retire carries its parent's)
   * must not lend that stack's template, whose same logical id may differ.
   */
  templateOf(stackName: string): CloudFormationTemplate | undefined {
    return stackName === this.options.stackName ? this.options.template : undefined;
  }

  /** A template a macro would rewrite is not what was deployed: never re-resolved from. */
  static usable(template: CloudFormationTemplate | undefined): template is CloudFormationTemplate {
    return (
      template !== undefined &&
      template !== null &&
      typeof template === 'object' &&
      (template as { Transform?: unknown }).Transform === undefined
    );
  }

  private newBag(): RecordedSecretValues {
    const bag: RecordedSecretValues = new Map(this.options.inheritedSecrets ?? []);
    if (this.options.inheritedSecrets !== undefined) {
      carryLogOnlyValues(this.options.inheritedSecrets, bag);
    }
    return bag;
  }

  private boundParameters(): Promise<Record<string, unknown> | undefined> {
    this.parametersPromise ??= this.resolver
      .resolveParameters(this.options.template, this.options.parameters, {
        inheritedSecrets: this.newBag(),
        // No collision walk or re-read reads this bag's pseudo table, so no
        // account lookup for it (issue #4975).
        recordPseudoParameters: false,
      })
      .catch(() => {
        this.logger.debug(
          safeMsg`Could not bind the parameters of ${this.options.stackName}'s template; NoEcho ` +
            `coordinates are not re-resolved for its custom resources' deletes.`
        );
        return undefined;
      });
    return this.parametersPromise;
  }

  /**
   * The input-fingerprint sources a deploy of this template builds (#4543),
   * over no resource records: a `Ref` / `Fn::GetAtt` of a resource reads as
   * an unknown input, which refuses a property that bound one.
   */
  private inputSources(parameters: Record<string, unknown>): MaskedInputSources {
    const { parameterInput, bound } = parameterInputsFor({
      template: this.options.template,
      values: parameters,
      nestedChild: this.options.parameters !== undefined,
      supplied: this.options.parameters,
      passedClasses: this.options.passedClasses,
    });
    return {
      template: this.options.template,
      parameterInput,
      resolve: async (node: unknown) => {
        const secrets: RecordedSecretValues = new Map();
        const value = await this.resolver.resolve(structuredClone(node), {
          template: this.options.template,
          resources: {},
          parameters: bound,
          stackName: this.options.stackName,
          recordedSecretValues: secrets,
          // As the deploy's sources: an input never resolves a reference.
          skipDynamicReferences: true,
        });
        return { value, secrets };
      },
    };
  }

  /** This stack's `NoEcho` values (and what it inherited) as log-only needles of a fresh bag. */
  private async noEchoNeedles(): Promise<RecordedSecretValues> {
    const bag = this.newBag();
    const parameters = await this.boundParameters();
    for (const name of this.noEchoParameters) {
      if (parameters !== undefined && Object.hasOwn(parameters, name)) {
        recordLogOnlyParameterValue(bag, parameters[name]);
      }
    }
    return bag;
  }

  /**
   * This stack's `NoEcho` values (and what it inherited) as the log-only
   * needles of a bag, for the destroy's printing bags (go-to-k/cdkd#3869): a
   * record written before schema v11 holds such a value in plaintext, which
   * nothing else marks as secret. Bound at most once (the parameters' binding
   * is shared with {@link valuesFor}), and only when the template declares a
   * `NoEcho` parameter ({@link printingNeedles}); `undefined` when there is
   * nothing to mask. READ-ONLY to callers.
   */
  printingNoEchoValues(): Promise<RecordedSecretValues | undefined> {
    this.printingNoEchoPromise ??= this.printingNeedles().then((bag) =>
      hasMaskableValues(bag) ? bag : undefined
    );
    return this.printingNoEchoPromise;
  }

  /**
   * {@link noEchoNeedles} for printing alone: it also carries the parent's
   * `printingSeed`, and when the binding fails AS A WHOLE (an unrelated
   * SSM-typed parameter's lookup, say) it still records each `NoEcho` value
   * this stack was handed, or a literal `Default`: cdkd takes no
   * `--parameters`, so that is what it deployed with. A wrong guess only
   * over-masks.
   */
  private async printingNeedles(): Promise<RecordedSecretValues> {
    const bag = this.newBag();
    if (this.options.printingSeed !== undefined) carryLogOnlyValues(this.options.printingSeed, bag);
    // Nothing of its own to bind: no lookup, and no binding-failure line.
    if (this.noEchoParameters.size === 0) return bag;
    const parameters = await this.boundParameters();
    const section = (this.options.template.Parameters ?? {}) as Record<string, unknown>;
    const supplied = this.options.parameters;
    for (const name of this.noEchoParameters) {
      if (parameters !== undefined) {
        if (Object.hasOwn(parameters, name)) recordLogOnlyParameterValue(bag, parameters[name]);
        continue;
      }
      if (supplied !== undefined && Object.hasOwn(supplied, name)) {
        const value = supplied[name];
        if (!this.options.maskedParameters?.has(name)) {
          recordLogOnlyParameterValue(bag, value);
        }
        continue;
      }
      const definition = Object.hasOwn(section, name)
        ? (section[name] as { Type?: unknown; Default?: unknown } | undefined)
        : undefined;
      // An SSM-typed parameter's Default is the parameter NAME, not its value.
      if (typeof definition?.Type === 'string' && definition.Type.startsWith('AWS::SSM::'))
        continue;
      if (definition?.Default !== undefined) recordLogOnlyParameterValue(bag, definition.Default);
    }
    return bag;
  }

  /**
   * What `record` stores where a `NoEcho` parameter of this template served it
   * (`recordedNoEchoValuesOf`, go-to-k/cdkd#3869), for the destroy's printing
   * judge: a pre-v11 record holds a name taken from such a value in plaintext,
   * which a CHANGED value no longer spells. Today's template positions it
   * when it still declares the resource as the record's type; the record's
   * own `noEchoLeaves` do either way. No binding, no AWS call. PRINT-ONLY.
   */
  recordedNoEchoValuesFor(
    logicalId: string,
    record: ResourceState | undefined
  ): RecordedSecretValues {
    const resources = this.options.template.Resources as Record<string, unknown> | undefined;
    const templateResource =
      resources !== undefined && resources !== null && Object.hasOwn(resources, logicalId)
        ? (resources[logicalId] as { Type?: unknown; Properties?: unknown } | undefined)
        : undefined;
    return recordedNoEchoValuesOf(
      templateResource?.Type === record?.resourceType ? templateResource?.Properties : undefined,
      record,
      this.noEchoParameters,
      undefined
    );
  }

  /**
   * Today's values at `record`'s masked `noEchoLeaves` coordinates, or
   * `undefined` when none could be re-resolved. A partial answer is returned
   * as such: the provider skips while any masked coordinate lacks a value.
   */
  async valuesFor(
    logicalId: string,
    record: ResourceState
  ): Promise<NoEchoDeleteValues | undefined> {
    const masked = maskedNoEchoCoordinates(record.properties, noEchoLeavesOf(record));
    if (masked.length === 0) return undefined;
    const resources = this.options.template.Resources as Record<string, unknown> | undefined;
    const templateResource =
      resources !== undefined && Object.hasOwn(resources, logicalId)
        ? (resources[logicalId] as { Type?: unknown; Properties?: unknown } | undefined)
        : undefined;
    if (templateResource?.Type !== record.resourceType) return undefined;
    const parameters = await this.boundParameters();
    if (parameters === undefined) return undefined;

    const nodes = noEchoParameterNodesAt(
      templateResource.Properties,
      record.properties,
      this.noEchoParameters,
      undefined
    );
    const declared = new Set(Object.keys(this.options.template.Parameters ?? {}));
    const templateProps = isRecord(templateResource.Properties) ? templateResource.Properties : {};
    const fingerprinter = inputFingerprinter(templateProps, this.inputSources(parameters));
    const refused = this.options.maskedParameters ?? new Set<string>();
    const bag = await this.noEchoNeedles();
    const leaves: { coordinate: NoEchoCoordinate; value: unknown }[] = [];
    for (const coordinate of masked) {
      const key = canonicalJson(coordinate);
      if (!nodes.has(key)) continue;
      const node = nodes.get(key)?.node;
      if (!readsParametersOnly(node, declared, refused)) continue;
      if (!(await fingerprintsUnchanged(record, templateProps, coordinate, fingerprinter))) {
        continue;
      }
      let value: unknown;
      try {
        value = await this.resolver.resolve(structuredClone(node), {
          template: this.options.template,
          resources: {},
          parameters,
          stackName: this.options.stackName,
          recordedSecretValues: bag,
        });
      } catch {
        this.logger.debug(
          safeMsg`Could not re-resolve a NoEcho coordinate of ${logicalId} from today's template.`
        );
        continue;
      }
      if (value === undefined || holdsMaskLeaf(value)) continue;
      recordLeaves(bag, value);
      leaves.push({ coordinate, value });
    }
    if (leaves.length === 0) return undefined;
    return { leaves, maskSecrets: createSecretMasker(bag) };
  }

  /**
   * The source a nested-stack row's CHILD destroy re-resolves from: its
   * template (this stack's `nestedTemplates` entry) and the parameters this
   * row hands it, with each masked `Parameters` coordinate re-resolved here.
   * `load` and `extractParameters` are the nested-stack provider's own, so the
   * child binds exactly what a deploy would hand it.
   */
  async forNestedChild(
    logicalId: string,
    row: {
      properties: Record<string, unknown> | undefined;
      noEchoLeaves: readonly NoEchoCoordinate[] | undefined;
      values: NoEchoDeleteValues | undefined;
    },
    childStackName: string,
    load: (templatePath: string) => {
      template: CloudFormationTemplate;
      nestedTemplates: Record<string, string>;
    },
    extractParameters: (properties: Record<string, unknown>) => Record<string, string>
  ): Promise<TemplateNoEchoReresolver | undefined> {
    const nested = this.options.nestedTemplates;
    const templatePath =
      nested !== undefined && Object.hasOwn(nested, logicalId) ? nested[logicalId] : undefined;
    if (templatePath === undefined || !fs.existsSync(templatePath)) return undefined;
    try {
      const child = load(templatePath);
      if (!TemplateNoEchoReresolver.usable(child.template)) return undefined;
      const leaves = row.noEchoLeaves ?? [];
      // A partial answer is used as such: the re-resolved coordinates go in,
      // the rest stay the mask and are refused to every child read below.
      const replaced = replaceAtCoordinates(row.properties ?? {}, row.values?.leaves ?? []);
      const parameters = extractParameters(replaced);
      const inherited = new Set<string>();
      for (const coordinate of leaves) {
        if (coordinate.length >= 2 && coordinate[0] === 'Parameters') {
          inherited.add(String(coordinate[1]));
        }
      }
      // Judged on the UN-joined row value: `extractParameters` joins a list,
      // and `***,***` is no whole-leaf mask `carriesSecretMask` would see.
      const rowParameters = (replaced as { Parameters?: unknown }).Parameters;
      const masked = new Set<string>();
      for (const [name, value] of Object.entries(parameters)) {
        const raw =
          rowParameters !== null &&
          typeof rowParameters === 'object' &&
          Object.hasOwn(rowParameters, name)
            ? (rowParameters as Record<string, unknown>)[name]
            : value;
        if (holdsMaskLeaf(raw) || holdsMaskLeaf(value)) masked.add(name);
      }
      // The child masks what it was handed, and every parent NoEcho value it
      // carries (one a row EMBEDS, e.g. `user:${Password}@host`), as a deploy
      // does through `carryLogOnlyValuesCarriedBy`.
      const parentNeedles = await this.noEchoNeedles();
      const inheritedSecrets = this.newBag();
      for (const name of inherited) {
        if (!masked.has(name) && Object.hasOwn(parameters, name)) {
          recordLogOnlyParameterValue(inheritedSecrets, parameters[name]);
          carryLogOnlyValuesCarriedBy(parentNeedles, inheritedSecrets, parameters[name]);
        }
      }
      // How this stack classes each value the row passes, as its deploy did,
      // so the child's input fingerprints compare like for like.
      const parameters0 = await this.boundParameters();
      const rowTemplate = (
        this.options.template.Resources as Record<string, unknown> | undefined
      )?.[logicalId] as { Properties?: { Parameters?: unknown } } | undefined;
      const passedClasses =
        parameters0 === undefined
          ? undefined
          : await classifyPassedParameters(
              rowTemplate?.Properties?.Parameters,
              this.inputSources(parameters0)
            ).catch(() => undefined);
      // A masking-only failure must not drop the child's delete re-resolution.
      const printingSeed = await this.printingNoEchoValues().catch(() => undefined);
      return new TemplateNoEchoReresolver({
        ...(passedClasses !== undefined && { passedClasses }),
        ...(printingSeed !== undefined && { printingSeed }),
        template: child.template,
        stackName: childStackName,
        region: this.options.region,
        nestedTemplates: child.nestedTemplates,
        parameters,
        inheritedNoEchoParameters: inherited,
        maskedParameters: masked,
        inheritedSecrets,
      });
    } catch {
      this.logger.debug(
        safeMsg`Could not load nested stack ${logicalId}'s template to re-resolve its NoEcho values.`
      );
      return undefined;
    }
  }
}
