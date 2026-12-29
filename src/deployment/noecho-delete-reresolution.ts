import { holdsUnfinishedCreateMark } from '../state/nested-child-record.js';
import { isDeepStrictEqual } from 'node:util';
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
import {
  heldNoEchoReadBy,
  holdsReferenceText,
  holdsSecureReference,
} from './held-noecho-references.js';
import { carriesResolvedSecret } from '../provisioning/custom-resource-secure-references.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { isNoEchoDeclared } from './noecho-declared.js';
import { givenNumberTexts } from './scalar-spelling.js';

export interface NoEchoDeleteValues {
  /** Plaintext: in memory only, never persisted; mask all printed or thrown text with maskSecrets. */
  readonly leaves: readonly { readonly coordinate: NoEchoCoordinate; readonly value: unknown }[];
  readonly maskSecrets: (text: string) => string;
}

/** Only these providers' DeleteContext may be given the plaintext. */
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

export function maskedNoEchoCoordinates(
  properties: unknown,
  recordedLeaves: readonly NoEchoCoordinate[] | undefined
): NoEchoCoordinate[] {
  return (recordedLeaves ?? []).filter((coordinate) =>
    holdsMaskLeaf(valueAtCoordinate(properties, coordinate))
  );
}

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

function recordLeaves(bag: RecordedSecretValues, value: unknown): void {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const child of Object.values(value)) recordLeaves(bag, child);
    return;
  }
  recordLogOnlyParameterValue(bag, value);
}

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
  const now = fingerprinter === undefined ? undefined : await fingerprinter(key);
  return now !== undefined && now === bound;
}

export async function noEchoDeleteValuesFromResolved(options: {
  record: ResourceState;
  templateResource: { Type?: unknown; Properties?: unknown } | undefined;
  resolvedProperties: Record<string, unknown> | undefined;
  noEchoParameters: ReadonlySet<string>;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  secrets: RecordedSecretValues;
  inputSources?: MaskedInputSources | undefined;
}): Promise<NoEchoDeleteValues | undefined> {
  const { record, templateResource, resolvedProperties } = options;
  if (!readsNoEchoDeleteValues(record.resourceType)) return undefined;
  const masked = maskedNoEchoCoordinates(record.properties, noEchoLeavesOf(record));
  if (masked.length === 0 || templateResource === undefined || resolvedProperties === undefined) {
    return undefined;
  }
  if (templateResource.Type !== record.resourceType) return undefined;
  // Custom resource create/update refuse to send a resolved secret, so delete sends none either.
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
        // Deliberately untrimmed, unlike subStringReadsNoEcho: a padded `${ P }` is refused (fail
        // closed).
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

export interface TemplateNoEchoReresolverOptions {
  template: CloudFormationTemplate;
  stackName: string;
  /** `AWS::StackName` of a nested child; `stackName` stays its record name. */
  resolvedStackName?: (() => string | undefined) | undefined;
  region: string;
  nestedTemplates?: Readonly<Record<string, string>> | undefined;
  parameters?: Record<string, string> | undefined;
  inheritedNoEchoParameters?: ReadonlySet<string> | undefined;
  maskedParameters?: ReadonlySet<string> | undefined;
  inheritedSecrets?: RecordedSecretValues | undefined;
  passedClasses?: ReadonlyMap<string, PassedParameterClass> | undefined;
  /**
   * PRINT-ONLY, never bound, compared or sent: parent rows from before schema v11 have no
   * noEchoLeaves.
   */
  printingSeed?: RecordedSecretValues | undefined;
}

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

  /** Never lend this template to another stack's record: the same logical id may differ there. */
  templateOf(stackName: string): CloudFormationTemplate | undefined {
    return stackName === this.options.stackName ? this.options.template : undefined;
  }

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
        recordPseudoParameters: false,
        asDeployed: true,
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
          givenNumberTexts: givenNumberTexts(
            this.options.template,
            bound,
            this.options.parameters,
            {
              names: this.options.inheritedNoEchoParameters,
              secrets: this.options.inheritedSecrets,
            }
          ),
          stackName: this.options.stackName,
          resolvedStackName: () => this.options.resolvedStackName?.(),
          recordedSecretValues: secrets,
          skipDynamicReferences: true,
        });
        return { value, secrets };
      },
    };
  }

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

  /** Callers must treat the returned bag as read-only. */
  printingNoEchoValues(): Promise<RecordedSecretValues | undefined> {
    this.printingNoEchoPromise ??= this.printingNeedles().then((bag) =>
      hasMaskableValues(bag) ? bag : undefined
    );
    return this.printingNoEchoPromise;
  }

  private async printingNeedles(): Promise<RecordedSecretValues> {
    const bag = this.newBag();
    if (this.options.printingSeed !== undefined) carryLogOnlyValues(this.options.printingSeed, bag);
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
      // An SSM-typed parameter's Default is the parameter name, not its value.
      if (typeof definition?.Type === 'string' && definition.Type.startsWith('AWS::SSM::'))
        continue;
      if (definition?.Default !== undefined) recordLogOnlyParameterValue(bag, definition.Default);
    }
    return bag;
  }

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
    const held = new Map(
      [...this.noEchoParameters]
        .filter((name) => Object.hasOwn(parameters, name) && holdsReferenceText(parameters[name]))
        .map((name) => [name, parameters[name]])
    );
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
        const reads = heldNoEchoReadBy(node, held, undefined);
        const values = reads.some((name) => holdsSecureReference(held.get(name)))
          ? undefined
          : await this.publicValuesOf(reads, held);
        const texts = givenNumberTexts(this.options.template, parameters, this.options.parameters, {
          names: this.options.inheritedNoEchoParameters,
          secrets: this.options.inheritedSecrets,
        });
        const resolveWith = (numberTexts?: typeof texts): Promise<unknown> =>
          this.resolver.resolve(structuredClone(node), {
            template: this.options.template,
            resources: {},
            parameters: { ...parameters, ...values },
            ...(numberTexts && { givenNumberTexts: numberTexts }),
            stackName: this.options.stackName,
            resolvedStackName: () => this.options.resolvedStackName?.(),
            recordedSecretValues: bag,
            // A handler is given the text it was given before, never the secret.
            ...(values === undefined && { skipDynamicReferences: true, keepHeldText: true }),
          });
        value = await resolveWith(texts);
        // An earlier cdkd sent a Number as its number: which one the create sent is unknown.
        if (texts.size > 0 && !isDeepStrictEqual(value, await resolveWith())) continue;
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

  /** What the references stand for, or `undefined` where one of them names a secret. */
  private async publicValuesOf(
    names: readonly string[],
    held: ReadonlyMap<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    const values: Record<string, unknown> = {};
    const secrets: RecordedSecretValues = new Map();
    for (const name of names) {
      values[name] = await this.resolver.resolve(structuredClone(held.get(name)), {
        template: this.options.template,
        resources: {},
        stackName: this.options.stackName,
        resolvedStackName: () => this.options.resolvedStackName?.(),
        recordedSecretValues: secrets,
      });
    }
    // `ssm` also names a SecureString.
    return carriesResolvedSecret(secrets) ? undefined : values;
  }

  async forNestedChild(
    logicalId: string,
    row: {
      properties: Record<string, unknown> | undefined;
      noEchoLeaves: readonly NoEchoCoordinate[] | undefined;
      values: NoEchoDeleteValues | undefined;
    },
    childName: { recordName: string; resolvedName: () => string | undefined },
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
      const replaced = replaceAtCoordinates(row.properties ?? {}, row.values?.leaves ?? []);
      const parameters = extractParameters(replaced);
      const inherited = new Set<string>();
      for (const coordinate of leaves) {
        if (coordinate.length >= 2 && coordinate[0] === 'Parameters') {
          inherited.add(String(coordinate[1]));
        }
      }
      // Judge the un-joined row value: joined lists (`***,***`) are not a whole-leaf mask.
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
      // The row records no parameter, and a Default need not be what the create sent.
      if (holdsUnfinishedCreateMark(row.properties)) {
        for (const name of Object.keys(child.template.Parameters ?? {})) masked.add(name);
      }
      const parentNeedles = await this.noEchoNeedles();
      const inheritedSecrets = this.newBag();
      for (const name of inherited) {
        if (!masked.has(name) && Object.hasOwn(parameters, name)) {
          recordLogOnlyParameterValue(inheritedSecrets, parameters[name]);
          carryLogOnlyValuesCarriedBy(parentNeedles, inheritedSecrets, parameters[name]);
        }
      }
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
      const printingSeed = await this.printingNoEchoValues().catch(() => undefined);
      return new TemplateNoEchoReresolver({
        ...(passedClasses !== undefined && { passedClasses }),
        ...(printingSeed !== undefined && { printingSeed }),
        template: child.template,
        stackName: childName.recordName,
        resolvedStackName: childName.resolvedName,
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
