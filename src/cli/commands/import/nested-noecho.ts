import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { migrationNoEchoSources, readsMigrationNoEchoSource } from './deployed-properties.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';

const NO_RESOURCES = { Resources: {} } as CloudFormationTemplate;

const conditionVerdicts = new WeakMap<object, Readonly<Record<string, boolean>>>();

/**
 * Remember the condition verdicts the import resolved `stackState` with, so
 * the nested walk positions a child parameter by the `Fn::If` branch the
 * parent's row takes, as the deploy does (go-to-k/cdkd#7449).
 */
export function recordImportConditionVerdicts(
  stackState: object,
  conditions: Readonly<Record<string, boolean>>
): void {
  conditionVerdicts.set(stackState, conditions);
}

/**
 * A nested child's verdicts without the ones the deploy may decide otherwise
 * (go-to-k/cdkd#7449): the import binds a child's parameters to their
 * `Default`, the deploy to what the parent passes, so a condition reading any
 * declared parameter (directly or through another condition) is dropped, and
 * its `Fn::If` reads both branches. So is one reading `AWS::StackName` or
 * `AWS::StackId`, which the import evaluates without the stack's name
 * (go-to-k/cdkd#7592). A definition too deep to walk is dropped.
 */
export function verdictsIndependentOfParameters(
  template: CloudFormationTemplate,
  verdicts: Readonly<Record<string, boolean>> | undefined
): Record<string, boolean> | undefined {
  if (verdicts === undefined) return undefined;
  const parameters = new Set([
    ...Object.keys(ownObject(template, 'Parameters') ?? {}),
    'AWS::StackName',
    'AWS::StackId',
  ]);
  const definitions = ownObject(template, 'Conditions') ?? {};
  const known = new Map<string, boolean>();
  const readsParameter = (name: string, visiting: Set<string>): boolean => {
    const cached = known.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return false;
    visiting.add(name);
    const walk = (node: unknown, depth: number): boolean => {
      if (depth > 256) return true;
      if (node === null || typeof node !== 'object') return false;
      if (Array.isArray(node)) return node.some((item) => walk(item, depth + 1));
      const record = node as Record<string, unknown>;
      const ref = record['Ref'];
      if (typeof ref === 'string' && parameters.has(ref)) return true;
      const condition = record['Condition'];
      if (typeof condition === 'string' && readsParameter(condition, visiting)) return true;
      return Object.values(record).some((value) => walk(value, depth + 1));
    };
    const reads = walk(Object.hasOwn(definitions, name) ? definitions[name] : undefined, 0);
    visiting.delete(name);
    known.set(name, reads);
    return reads;
  };
  const kept: Record<string, boolean> = {};
  for (const [name, verdict] of Object.entries(verdicts)) {
    if (!readsParameter(name, new Set())) kept[name] = verdict;
  }
  return kept;
}

/** The verdicts {@link recordImportConditionVerdicts} recorded, or `undefined`. */
export function importConditionVerdictsOf(
  stackState: object
): Readonly<Record<string, boolean>> | undefined {
  return conditionVerdicts.get(stackState);
}

/** A nested child's parent-fed parameters, as two sets (go-to-k/cdkd#7449). */
export interface ParentFedParameters {
  /**
   * Fed from anything a migration counts as secret: the child's overlay
   * blocker (#7431) and deployed-only id mask (#7422) treat each as `NoEcho`.
   */
  readonly secret: ReadonlySet<string>;
  /**
   * Fed by the deploy's own rule: the child's positional arm writes `***` for
   * each, so the record matches what the next deploy positions.
   */
  readonly positioned: ReadonlySet<string>;
}

/** What the root passes: nothing inherited. */
export const NO_PARENT_FED_PARAMETERS: ParentFedParameters = {
  secret: new Set(),
  positioned: new Set(),
};

/**
 * go-to-k/cdkd#7449: the parameters of nested child `childLogicalId` that its
 * parent's row fills from a secret source, for a `--migrate-from-cloudformation`
 * import. The child declares them plain (CDK's `referenceto...` parameters
 * carry no `NoEcho`).
 *
 * Both sets apply the deploy's rule (`recordPassedNoEchoParameters`, `cdkd
 * diff`'s `noEchoFedChildParameters`: a `Parameters` entry whose value reads a
 * `NoEcho` source), read off BOTH parent templates (either may have passed the
 * secret), an `Fn::If` on both branches, the parent's own inherited set
 * included. They differ in what counts as a source:
 *
 * - `secret`, fail-closed, as the migration reads every bag
 *   ({@link migrationNoEchoSources}): any custom-resource attribute and nested
 *   `Outputs.<Key>` too, an entry naming a dynamic reference, and every
 *   parameter either child template declares for a row whose `Parameters` an
 *   intrinsic builds. A wrong guess only keeps a synthesized bag or masks a
 *   printed id.
 * - `positioned`: `NoEcho` parameters and the attributes the import's own
 *   positional arm declares (one echoing a property that reads a `NoEcho`
 *   source), read as the deploy reads its desired template: off the
 *   SYNTHESIZED parent row and parameters only, on the `Fn::If` branch the
 *   parent's condition verdicts select (both, for a verdict not known). A position written `***` that the next deploy does not position
 *   is a stale coordinate that deploy reads back from AWS, a create-only one
 *   warned on every deploy, so a CDK sibling reference
 *   (`Fn::GetAtt [Sibling, Outputs.VpcId]`) must not become one. At import no
 *   producer attribute holds a value to mask anyway, and the child binds a
 *   dynamic reference's parameter only to its `Default`.
 */
export function migrationNoEchoFedChildParameters(args: {
  parentSynthTemplate: CloudFormationTemplate;
  parentDeployedTemplate: CloudFormationTemplate | undefined;
  /** The parent's own parent-fed parameters ({@link NO_PARENT_FED_PARAMETERS} at the root). */
  parentInherited: ParentFedParameters;
  /** The parent's condition verdicts ({@link importConditionVerdictsOf}), for `positioned`. */
  parentConditions: Readonly<Record<string, boolean>> | undefined;
  childLogicalId: string;
  /** The child's synthesized and deployed templates, for the fail-closed answer. */
  childTemplates: readonly (CloudFormationTemplate | undefined)[];
}): ParentFedParameters {
  const deployed = args.parentDeployedTemplate ?? NO_RESOURCES;
  const secretSources = migrationNoEchoSources(
    args.parentSynthTemplate,
    deployed,
    args.parentInherited.secret
  );
  const positionSources = {
    ...migrationNoEchoSources(
      args.parentSynthTemplate,
      NO_RESOURCES,
      args.parentInherited.positioned,
      false
    ),
    ...(args.parentConditions !== undefined && { conditions: args.parentConditions }),
  };
  const secret = new Set<string>();
  const positioned = new Set<string>();
  for (const template of [args.parentSynthTemplate, deployed]) {
    const row = ownObject(ownObject(template, 'Resources'), args.childLogicalId);
    const properties = ownObject(row, 'Properties');
    if (properties === undefined || !Object.hasOwn(properties, 'Parameters')) continue;
    const passed = properties['Parameters'];
    if (passed === undefined) continue;
    if (!isParameterMap(passed)) {
      for (const child of args.childTemplates) {
        for (const name of Object.keys(ownObject(child, 'Parameters') ?? {})) secret.add(name);
      }
      continue;
    }
    for (const [name, value] of Object.entries(passed)) {
      if (
        mentionsDynamicReferenceOrUnreadable(value) ||
        readsMigrationNoEchoSource(value, secretSources)
      ) {
        secret.add(name);
      }
      if (
        template === args.parentSynthTemplate &&
        readsMigrationNoEchoSource(value, positionSources)
      ) {
        positioned.add(name);
      }
    }
  }
  return { secret, positioned };
}

/** {@link valueMentionsDynamicReference}, a value too deep to serialize reading as one. */
function mentionsDynamicReferenceOrUnreadable(value: unknown): boolean {
  try {
    return valueMentionsDynamicReference(value);
  } catch {
    return true;
  }
}

function isParameterMap(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return !(keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::')));
}

function ownObject(node: unknown, key: string): Record<string, unknown> | undefined {
  if (node === null || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined;
  const value = (node as Record<string, unknown>)[key];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
