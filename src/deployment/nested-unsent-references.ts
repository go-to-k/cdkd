import { isDeepStrictEqual } from 'node:util';
import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { isReadableBag, type ResourceState, type StackState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import type { ResolverContext } from './intrinsic-resolver/context.js';
import { coerceParameterTypedValue } from './intrinsic-resolver/support.js';
import { IntrinsicFunctionResolver } from './intrinsic-function-resolver.js';
import type { ChildTemplateLoader } from './masked-property-fingerprints.js';
import { childTemplateLoader } from './nested-output-templates.js';
import { mayForceNestedRow, type NestedRecordReader } from './nested-ssm-name-check.js';
import { heldNoEchoReadBy, heldNoEchoTexts, readsHeldTextAlone } from './held-noecho-references.js';
import { createNoEchoValueMacs, macsOfSentTexts, noEchoValueMacsOf } from './noecho-value-macs.js';
import { declaresNoEcho } from './noecho-declared.js';
import { SECRET_MASK } from './secret-redaction.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { getCreateOnlyPropertyPaths } from '../provisioning/create-only-properties.js';
import { healUnsentReferences } from './unsent-reference-heal.js';
import {
  nestedRowParameterReadings,
  type RowParameterReading,
  UNKNOWN_PASSED,
} from './secret-redaction/nested-row-parameters.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

interface NestedReferenceCheck {
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  stackName: string;
  region: string;
  readRecord: NestedRecordReader;
  compareProperties: DiffCalculator['compareProperties'];
  /**
   * What to answer about a hidden value where no MAC can be computed. The deploy runs the child,
   * which then does what a top-level stack does.
   */
  withoutMacs: boolean;
  /** This level's condition verdicts, which select the branch of a row's `Fn::If` Parameters. */
  conditions?: Readonly<Record<string, boolean>> | undefined;
}

interface LevelCheck extends NestedReferenceCheck {
  resolver: IntrinsicFunctionResolver;
}

/**
 * Nested stacks whose own defaults or mappings hold a reference an earlier cdkd sent as text: the
 * row above them does not change, so nothing else would run them. Reads a child's record only
 * where its template holds such text.
 */
export async function nestedRowsHoldingSentText(
  args: NestedReferenceCheck & { nestedTemplates: Readonly<Record<string, string>> | undefined }
): Promise<Set<string>> {
  const loader = childTemplateLoader(args.nestedTemplates);
  if (loader === undefined) return new Set();
  // It does not have what the parent hands down, and would report each such `Ref` as not found.
  const resolver = new IntrinsicFunctionResolver(args.region, { quiet: true });
  return checkLevel({ ...args, resolver }, loader, new Set());
}

export function nestedSentTextNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a resource below it may hold the text of a {{resolve:...}} reference that an earlier cdkd sent instead of its value, so this deploy updates the nested stack to correct it`;
}

async function checkLevel(
  args: LevelCheck,
  loader: ChildTemplateLoader,
  chain: ReadonlySet<string>
): Promise<Set<string>> {
  const forced = new Set<string>();
  await Promise.all(
    Object.entries(args.template.Resources ?? {}).map(async ([logicalId, declared]) => {
      const row = Object.hasOwn(args.resources, logicalId) ? args.resources[logicalId] : undefined;
      if (declared?.Type !== NESTED_STACK_TYPE || row?.resourceType !== NESTED_STACK_TYPE) return;
      const child = loader(logicalId);
      if (child === undefined || chain.has(child.identity)) return;
      // A block no name can be read from: as if it passed none.
      const readings = nestedRowParameterReadings(
        declared.Properties?.['Parameters'],
        args.conditions
      ) ?? [{}];
      const owns = readings.map((reading) => ownParameters(child.template, reading));
      const nested = Object.values(child.template.Resources ?? {}).some(
        (resource) => resource?.Type === NESTED_STACK_TYPE
      );
      const holding = owns.filter((own) =>
        JSON.stringify([own, child.template.Mappings ?? {}]).includes('{{resolve:')
      );
      if (holding.length === 0 && !nested) return;
      if (
        holding.length === 0 &&
        !belowHolds(child.template, child.childTemplate, new Set(chain))
      ) {
        return;
      }
      const stackName = `${args.stackName}~${logicalId}`;
      let state: StackState | null | undefined;
      try {
        state = await args.readRecord(stackName, args.region);
      } catch {
        return;
      }
      if (!state || !isReadableBag(state.resources)) return;
      // Its own conditions have no verdict from here.
      const level = {
        ...args,
        conditions: undefined,
        template: child.template,
        resources: state.resources,
        stackName,
      };
      let below = false;
      for (const own of holding) {
        below ||=
          (await holdsSentText(level, state, own)) ||
          (await holdsSentNoEchoText(level, state, own));
      }
      if (
        (below ||
          (await checkLevel(level, child.childTemplate, new Set(chain).add(child.identity))).size >
            0) &&
        mayForceNestedRow(row, declared)
      ) {
        forced.add(logicalId);
      }
    })
  );
  return forced;
}

/** Its default names the parameter whose value it takes. */
const isSsmTyped = (type: unknown): boolean => String(type).startsWith('AWS::SSM::Parameter::');

function belowHolds(
  template: CloudFormationTemplate,
  loader: ChildTemplateLoader,
  seen: Set<string>
): boolean {
  return Object.entries(template.Resources ?? {}).some(([logicalId, resource]) => {
    if (resource?.Type !== NESTED_STACK_TYPE) return false;
    const child = loader(logicalId);
    if (child === undefined || seen.has(child.identity)) return false;
    seen.add(child.identity);
    const { Parameters, Mappings } = child.template;
    return (
      JSON.stringify([Parameters ?? {}, Mappings ?? {}]).includes('{{resolve:') ||
      belowHolds(child.template, child.childTemplate, seen)
    );
  });
}

/** The parameters the check binds: each default, and each literal the row passes in its stead. */
function ownParameters(
  template: CloudFormationTemplate,
  passed: RowParameterReading
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const { Default: declared, Type: type } = (definition ?? {}) as unknown as Record<
      string,
      unknown
    >;
    const value = Object.hasOwn(passed, name) ? passed[name] : declared;
    if (value === undefined || value === UNKNOWN_PASSED || isSsmTyped(type)) continue;
    // As an earlier cdkd bound it: a text untrimmed.
    const coerced = coerceParameterTypedValue(String(value), String(type));
    out[name] = typeof coerced === 'string' ? String(value) : coerced;
  }
  return out;
}

function heldBack(
  template: CloudFormationTemplate,
  parameters: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(parameters).map(([name, value]) => [
      name,
      declaresNoEcho(template.Parameters?.[name]) ? SECRET_MASK : value,
    ])
  );
}

async function holdsSentText(
  args: LevelCheck,
  state: StackState,
  parameters: Record<string, unknown>
): Promise<boolean> {
  const { template, resolver } = args;
  const base = { template, resources: state.resources, parameters } as ResolverContext;
  let conditions: Record<string, boolean>;
  try {
    // It reads what an earlier deploy recorded below the row; the child's own run refuses.
    conditions = await resolver.evaluateConditions({
      ...base,
      template: { ...template, Conditions: conditionsOver(template, parameters) },
      evaluateRefusedConditionSection: true,
    });
  } catch {
    // The child's own run reports it.
    conditions = {};
  }
  // As the record holds them.
  const hidden = heldBack(template, parameters);
  const context: ResolverContext = {
    ...base,
    parameters: hidden,
    conditions,
    skipDynamicReferences: true,
    recordedSecretValues: new Map(),
  };
  const resources = { ...state.resources };
  const { found } = await healUnsentReferences({
    resources,
    stateVersion: state.version,
    template,
    parameters: hidden,
    conditions,
    resolve: (value) => resolver.resolve(value, context),
    compareProperties: args.compareProperties,
    isInheritedSecret: () => false,
    handedDownParameters: new Set(),
    inheritedProvenance: undefined,
    region: args.region,
    // The child's own run says it.
    warn: () => undefined,
  });
  if (found.size > 0) return true;
  const earlier: ResolverContext = {
    ...context,
    keepHeldText: 'as-sent',
    recordedSecretValues: new Map(),
  };
  for (const [logicalId, record] of Object.entries(state.resources)) {
    const declared = template.Resources?.[logicalId];
    if (declared?.Type !== record.resourceType || !isReadableBag(record.properties)) continue;
    for (const [key, node] of Object.entries(declared.Properties ?? {})) {
      const stored = (record.properties as Record<string, unknown>)[key];
      const given = async (from: ResolverContext): Promise<unknown> =>
        resolver.resolve(structuredClone(node), from);
      try {
        const sent = await given(earlier);
        if (isDeepStrictEqual(sent, await given(context))) continue;
        // A mask shows no text; a record this version wrote was reported by the deploy that did.
        const unsaid =
          holdsMaskLeaf(stored) && record.maskedPropertySpelledFingerprints?.[key] === undefined;
        if (unsaid || isDeepStrictEqual(stored, sent)) return true;
      } catch {
        // The child's own run reports it.
      }
    }
  }
  return false;
}

/** Compares MACs, as the record of a property that reads a NoEcho parameter holds only a mask. */
async function holdsSentNoEchoText(
  { template, stackName, region, withoutMacs }: NestedReferenceCheck,
  state: StackState,
  parameters: Record<string, unknown>
): Promise<boolean> {
  const texts = heldNoEchoTexts(template, parameters);
  if (texts.size === 0) return false;
  const candidates: Array<{ recorded: Map<string, string> | undefined; reads: string[] }> = [];
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    const record = Object.hasOwn(state.resources, logicalId)
      ? state.resources[logicalId]
      : undefined;
    if (record?.resourceType !== resource?.Type || isCustomResourceType(resource?.Type)) continue;
    const properties = (record?.properties ?? {}) as Record<string, unknown>;
    const read = Object.entries(resource?.Properties ?? {})
      .map(([key, node]) => ({ key, node, reads: heldNoEchoReadBy(node, texts, undefined) }))
      .filter(
        ({ key, node, reads }) =>
          reads.length > 0 && holdsMaskLeaf(properties[key]) && readsHeldTextAlone(node, texts)
      );
    if (read.length === 0) continue;
    const createOnly = await getCreateOnlyPropertyPaths(resource.Type).catch(
      () => [] as ReadonlyArray<readonly string[]>
    );
    const recorded = noEchoValueMacsOf(record);
    for (const { key, reads } of read) {
      if (createOnly.some((path) => path[0] === key)) continue;
      candidates.push({ recorded: recorded.get(key), reads });
    }
  }
  if (candidates.length === 0) return false;
  const current = await createNoEchoValueMacs({
    template,
    parameterValues: parameters,
    heldTexts: texts,
    stackName,
    region,
    stackInstanceId: () => state.stackInstanceId,
    logger: { debug: () => undefined, info: () => undefined },
    purpose: 'diff',
  })?.macs();
  if (current === undefined) return withoutMacs;
  return candidates.some(
    ({ recorded, reads }) =>
      recorded === undefined || macsOfSentTexts(recorded, reads, current) !== undefined
  );
}

/** The conditions that depend on nothing the parent hands down, and on no value read from AWS. */
function conditionsOver(
  template: CloudFormationTemplate,
  parameters: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const texts = new Map(
    Object.entries(template.Conditions ?? {}).map(([name, node]) => [name, JSON.stringify(node)])
  );
  const handed = Object.keys(template.Parameters ?? {}).filter(
    (name) => !Object.hasOwn(parameters, name)
  );
  const unknown = new Set<string>();
  for (let before = -1; before !== unknown.size;) {
    before = unknown.size;
    for (const [name, text] of texts) {
      if (
        text.includes('{{resolve:') ||
        handed.some(
          (p) => text.includes(`"Ref":${JSON.stringify(p)}`) || text.includes(`\${${p}}`)
        ) ||
        [...unknown].some((other) => text.includes(`"Condition":${JSON.stringify(other)}`))
      ) {
        unknown.add(name);
      }
    }
  }
  return Object.fromEntries(
    Object.entries(template.Conditions ?? {}).filter(([name]) => !unknown.has(name))
  );
}
