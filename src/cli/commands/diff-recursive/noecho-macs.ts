import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  macWriteOnlyKeys,
  readsOnlyNoEchoParameters,
  type MacWriteOnlyLookups,
} from '../../../deployment/deploy-engine/update/noecho-macs.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import {
  maskedInputProof,
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
  type MaskedInputSources,
} from '../../../deployment/masked-property-fingerprints.js';
import {
  createNoEchoValueMacs,
  macsOfSentTexts,
  noEchoMacBinding,
  noEchoMacParametersOf,
  noEchoMacVerdict,
  noEchoValueMacsOf,
  type NoEchoMac,
  type NoEchoMacClient,
} from '../../../deployment/noecho-value-macs.js';
import {
  heldNoEchoReadBy,
  heldNoEchoTexts,
  holdsReferenceText,
  readsHeldTextAlone,
} from '../../../deployment/held-noecho-references.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import type { NoEchoPositionSources } from '../../../deployment/secret-redaction.js';
import { getCreateOnlyPropertyPaths } from '../../../provisioning/create-only-properties.js';

/** Never log this cache. */
export type NoEchoMacCache = Map<string, Promise<ReadonlyMap<string, NoEchoMac> | undefined>>;

function heldTextsOf(
  args: Parameters<typeof previewNoEchoMacChanges>[0]
): ReadonlyMap<string, unknown> {
  const texts = heldNoEchoTexts(args.template, args.parameterValues);
  if (args.nestedChild) {
    for (const [name, value] of Object.entries(args.parameterValues ?? {})) {
      if (args.sources.parameters.has(name) && holdsReferenceText(value)) texts.set(name, value);
    }
  }
  return texts;
}

function macsFor(args: Parameters<typeof previewNoEchoMacChanges>[0]) {
  const heldTexts = heldTextsOf(args);
  return (
    createNoEchoValueMacs({
      template: args.template,
      parameterValues: args.nestedChild ? Object.fromEntries(heldTexts) : args.parameterValues!,
      inherited: args.sources.parameters,
      heldTexts,
      ...(args.untrimmed && { untrimmed: args.untrimmed }),
      stackName: args.stackName,
      region: args.region,
      stackInstanceId: () => args.stackInstanceId,
      logger: args.logger,
      purpose: 'diff',
      ...(args.client !== undefined && { client: args.client }),
    })?.macs() ?? Promise.resolve(undefined)
  );
}

/**
 * Also search string leaves joined together: an empty-delimiter Fn::Join can assemble a NoEcho
 * value from two operands.
 */
async function resolvesWithoutEcho(
  value: unknown,
  parameters: readonly string[],
  args: Parameters<typeof previewNoEchoMacChanges>[0]
): Promise<boolean> {
  if (args.inputSources === undefined || args.parameterValues === undefined) return false;
  const proof = await maskedInputProof(value, args.inputSources, new Set(parameters)).catch(
    () => undefined
  );
  if (proof === undefined) return false;
  const leaves: string[] = [];
  const collect = (node: unknown): void => {
    if (typeof node === 'string') leaves.push(node);
    else if (Array.isArray(node)) node.forEach(collect);
    else if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        leaves.push(key);
        collect(child);
      }
    }
  };
  collect(proof.form);
  const texts = [JSON.stringify(proof.form) ?? '', leaves.join('')];
  for (const name of args.sources.parameters) {
    if (!Object.hasOwn(args.parameterValues, name) || args.parameterValues[name] === undefined) {
      return false;
    }
    const raw = args.parameterValues[name];
    const values = Array.isArray(raw) ? raw : [raw];
    for (const item of values) {
      const needle = typeof item === 'string' ? item : JSON.stringify(item);
      if (needle === undefined || needle.length === 0) continue;
      if (texts.some((text) => text.includes(needle))) return false;
    }
  }
  return true;
}

export async function previewNoEchoMacChanges(args: {
  changes: Map<string, ResourceChange>;
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  parameterValues: Readonly<Record<string, unknown>> | undefined;
  sources: NoEchoPositionSources;
  nestedChild: boolean;
  stackName: string;
  region: string;
  stackInstanceId: string | undefined;
  logger: { debug(message: string): void; info(message: string): void };
  client?: () => NoEchoMacClient;
  cache?: NoEchoMacCache;
  writeOnlyLookups?: MacWriteOnlyLookups;
  inputSources?: MaskedInputSources;
  /** Collects the properties an earlier cdkd sent the text of a reference. */
  heldText?: string[];
  /** The whitespace an untrimmed binding kept around a value: a record may hold that MAC. */
  untrimmed?: ReadonlyMap<string, { lead: string; trail: string }>;
}): Promise<string[]> {
  if (args.parameterValues === undefined) return [];
  // The diff does not have every value a nested stack is given, but it has the texts.
  const held = heldTextsOf(args);
  if (args.nestedChild && held.size === 0) return [];
  if (args.sources.parameters.size === 0) return [];
  const candidates: Array<[string, ResourceChange, ResourceState]> = [];
  for (const [logicalId, change] of args.changes) {
    if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;
    const record = Object.hasOwn(args.resources, logicalId) ? args.resources[logicalId] : undefined;
    if (record === undefined || noEchoValueMacsOf(record).size === 0) continue;
    candidates.push([logicalId, change, record]);
  }
  if (candidates.length === 0) return [];
  // Never key this cache by a parameter value (no plaintext keys).
  const cacheKey = noEchoMacBinding(args.stackInstanceId, args.stackName, args.region);
  const cached = args.cache?.get(cacheKey);
  const current = await (cached ?? macsFor(args));
  if (cached === undefined) args.cache?.set(cacheKey, Promise.resolve(current));
  if (current === undefined) return [];
  const moved: string[] = [];
  const writeOnlyLookups: MacWriteOnlyLookups = args.writeOnlyLookups ?? new Map();
  for (const [logicalId, change, record] of candidates) {
    const definition = args.template.Resources?.[logicalId];
    const templateProps = (definition?.Properties ?? {}) as Record<string, unknown>;
    const recorded = noEchoValueMacsOf(record);
    const fingerprints = maskedPropertyFingerprintsOf(record);
    const unsettled = new Set(record.unsettledProperties ?? []);
    const writeOnly = await macWriteOnlyKeys(change.resourceType, writeOnlyLookups);
    const keys: string[] = [];
    const texts = new Set<string>();
    for (const [key, entry] of recorded) {
      if (!Object.hasOwn(templateProps, key)) continue;
      const readsHeld =
        !isCustomResourceType(change.resourceType) &&
        heldNoEchoReadBy(templateProps[key], held, args.sources.conditions).length > 0;
      if ((writeOnly?.has(key) !== true && !readsHeld) || unsettled.has(key)) continue;
      if (fingerprints.get(key) !== maskedPropertyFingerprint(templateProps[key])) continue;
      if ((change.propertyChanges ?? []).some((pc) => pc.path === key)) continue;
      const parameters = noEchoMacParametersOf(templateProps[key], args.sources);
      const sentTexts = macsOfSentTexts(entry, parameters, current);
      const sentText = sentTexts !== undefined && readsHeldTextAlone(templateProps[key], held);
      const verdict = noEchoMacVerdict(entry, parameters, sentTexts ?? current);
      if (!sentText && (args.nestedChild || verdict !== 'changed')) continue;
      if (sentText) texts.add(key);
      if (
        readsOnlyNoEchoParameters(templateProps[key], args.sources.parameters) ||
        (await resolvesWithoutEcho(templateProps[key], parameters, args))
      ) {
        keys.push(key);
      }
    }
    if (keys.length === 0) continue;
    const createOnly = await getCreateOnlyPropertyPaths(change.resourceType).catch(
      () => [] as ReadonlyArray<readonly string[]>
    );
    for (const key of keys) {
      if (createOnly.some((path) => path[0] === key)) continue;
      change.propertyChanges = [
        ...(change.propertyChanges ?? []),
        {
          path: key,
          oldValue: change.currentProperties?.[key],
          newValue: change.desiredProperties?.[key],
          requiresReplacement: false,
        },
      ];
      if (change.changeType === 'NO_CHANGE') change.changeType = 'UPDATE';
      (texts.has(key) ? (args.heldText ?? moved) : moved).push(`${logicalId}.${key}`);
    }
  }
  return moved;
}
