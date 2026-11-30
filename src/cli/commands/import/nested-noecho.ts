import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { migrationNoEchoSources, readsMigrationNoEchoSource } from './deployed-properties.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';

const NO_RESOURCES = { Resources: {} } as CloudFormationTemplate;

/**
 * go-to-k/cdkd#7449: the parameters of nested child `childLogicalId` that its
 * parent's row fills from a secret source, for a `--migrate-from-cloudformation`
 * import. The child declares them plain (CDK's `referenceto...` parameters
 * carry no `NoEcho`), so the child's migration counts each as a `NoEcho`
 * parameter: its overlay blocker (#7431), its deployed-only id mask (#7422)
 * and its positional arm (`positionImportedNoEcho`).
 *
 * The deploy's rule (`recordPassedNoEchoParameters`, `cdkd diff`'s
 * `noEchoFedChildParameters`): a `Parameters` entry whose value reads a
 * `NoEcho` source. A migration reads it with the sources it uses everywhere
 * ({@link migrationNoEchoSources}: either template's `NoEcho` parameters, any
 * attribute a producer could declare `NoEcho`, the parent's own inherited
 * ones), and an entry naming a dynamic reference counts as well, as the
 * migration treats one at the root: a child holds that value only as the
 * deploy's inherited secret, which a migration never resolves.
 *
 * Read off BOTH parent templates, the synthesized row and the one
 * CloudFormation last deployed (either may have passed the secret). An
 * `Fn::If` counts on both branches. A row whose `Parameters` is not a literal
 * map (an intrinsic builds it) names every parameter either child template
 * declares, fail-closed.
 */
export function migrationNoEchoFedChildParameters(args: {
  parentSynthTemplate: CloudFormationTemplate;
  parentDeployedTemplate: CloudFormationTemplate | undefined;
  /** The parent's own parent-fed parameters (`[]` at the root). */
  parentInheritedNoEchoParameters: ReadonlySet<string>;
  childLogicalId: string;
  /** The child's synthesized and deployed templates, for the fail-closed answer. */
  childTemplates: readonly (CloudFormationTemplate | undefined)[];
}): Set<string> {
  const deployed = args.parentDeployedTemplate ?? NO_RESOURCES;
  const sources = migrationNoEchoSources(
    args.parentSynthTemplate,
    deployed,
    args.parentInheritedNoEchoParameters
  );
  const fed = new Set<string>();
  for (const template of [args.parentSynthTemplate, deployed]) {
    const row = ownObject(ownObject(template, 'Resources'), args.childLogicalId);
    const properties = ownObject(row, 'Properties');
    if (properties === undefined || !Object.hasOwn(properties, 'Parameters')) continue;
    const passed = properties['Parameters'];
    if (passed === undefined) continue;
    if (!isParameterMap(passed)) {
      for (const child of args.childTemplates) {
        for (const name of Object.keys(ownObject(child, 'Parameters') ?? {})) fed.add(name);
      }
      continue;
    }
    for (const [name, value] of Object.entries(passed)) {
      if (
        mentionsDynamicReferenceOrUnreadable(value) ||
        readsMigrationNoEchoSource(value, sources)
      ) {
        fed.add(name);
      }
    }
  }
  return fed;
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
