/**
 * go-to-k/cdkd#7592: `cdkd import`'s property pre-flight
 * (`required-properties.ts`, #7580 / #7590) over every nested child of a
 * `--migrate-from-cloudformation` import, BEFORE the root's state write.
 *
 * The child walk (`nested.ts`) writes each child after the root, so a refusal
 * there leaves the root and the earlier children written. The two passes run
 * here instead, beside the root's own, so the import stays all-or-nothing:
 *
 * - pass 1, before the root's dispatch reads AWS, with no conditions;
 * - pass 2, before the root's state write, with each child's own condition
 *   verdicts minus every one reading a declared parameter: the import binds a
 *   child's parameters to their `Default`, the next deploy to what the parent
 *   passes ({@link verdictsIndependentOfParameters}, #7449). What is left
 *   reads no parameter, so it is evaluated here from the template alone, with
 *   no child dispatched first.
 *
 * Each child is checked by the definitions its walk dispatches and records
 * ({@link planNestedChildDefinitions}), every one of its rows (a row whose
 * import later fails is checked too, as the root's pass 1 does). A row the walk
 * moves back to its synthesized properties (a removed resource it references
 * failed to import, #7402) is checked only by the walk, before that child's
 * own write: the one refusal that can still follow the root's write.
 */
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { IntrinsicFunctionResolver } from '../../../deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import { displaySafe } from '../../../utils/display-safe.js';
import type { CfnStackResourceTree } from '../retire-cfn-stack.js';
import { withDeployedDefinitions } from './deployed-properties.js';
import {
  indexGrandchildTemplatePaths,
  planNestedChildDefinitions,
  readNestedChildTemplate,
  readNestedDeployedTemplates,
} from './nested.js';
import { verdictsIndependentOfParameters, type ParentFedParameters } from './nested-noecho.js';
import { collectImportableResources } from './overrides.js';
import { refuseImportPropertyViolations } from './required-properties.js';

/** One nested child's definitions, as its walk will dispatch and record them. */
export interface NestedImportCheck {
  /** The child's cdkd stack name (`<parent>~<childLogicalId>`). */
  readonly stackName: string;
  readonly definitions: readonly { logicalId: string; resource: TemplateResource }[];
  /** The child's synthesized template, whose `Conditions` pass 2 evaluates. */
  readonly stateTemplate: CloudFormationTemplate;
}

/** The overlay's notes are the child walk's to print; the plan prints none. */
const SILENT = { info: (): void => {}, warn: (): void => {} };

/**
 * Plan every nested child of `tree`, grandchildren included, and read each
 * child's template as CloudFormation holds it now (by child stack ARN): the
 * walk records those and takes the map as its `preRetainTemplates`, so read
 * before the Retain update, whose policies it would otherwise see.
 */
export async function planNestedImportChecks(args: {
  rootStackName: string;
  rootNestedTemplates: Record<string, string>;
  tree: CfnStackResourceTree;
  rootSynthTemplate: CloudFormationTemplate;
  rootDeployedTemplate: CloudFormationTemplate | undefined;
  rootInheritedNoEchoParameters: ParentFedParameters;
  cfnClient: CloudFormationClient;
  /** What a failed read left undone. */
  consequence: string;
}): Promise<{
  checks: NestedImportCheck[];
  deployedTemplates: Map<string, CloudFormationTemplate>;
}> {
  const deployedTemplates = await readNestedDeployedTemplates(
    args.cfnClient,
    args.tree,
    args.consequence
  );
  const checks: NestedImportCheck[] = [];
  const walk = (
    node: CfnStackResourceTree,
    parent: {
      stackName: string;
      nestedTemplates: Record<string, string>;
      synthTemplate: CloudFormationTemplate;
      deployedTemplate: CloudFormationTemplate | undefined;
      inherited: ParentFedParameters;
    }
  ): void => {
    for (const [childLogicalId, childTreeNode] of node.nested) {
      const childTemplatePath = parent.nestedTemplates[childLogicalId];
      // The walk refuses a child with no template path; nothing to check.
      if (!childTemplatePath) continue;
      const childStackName = `${parent.stackName}~${childLogicalId}`;
      const childStateTemplate = readNestedChildTemplate(childTemplatePath, childLogicalId);
      const childDeployedTemplate = deployedTemplates.get(childTreeNode.stackName)!;
      const { parentFed, deployedOnly, overlay } = planNestedChildDefinitions({
        childLogicalId,
        childStackName,
        childStateTemplate,
        childDeployedTemplate,
        childTreeNode,
        parentSynthTemplate: parent.synthTemplate,
        parentDeployedTemplate: parent.deployedTemplate,
        parentInheritedNoEchoParameters: parent.inherited,
        // Read by `parentFed.positioned` only, which no definition reads.
        parentConditions: undefined,
        logger: SILENT,
      });
      checks.push({
        stackName: childStackName,
        definitions: [
          ...withDeployedDefinitions(collectImportableResources(childStateTemplate), overlay),
          ...deployedOnly.adoptable.map(({ logicalId, resource }) => ({ logicalId, resource })),
        ],
        stateTemplate: childStateTemplate,
      });
      if (childTreeNode.nested.size > 0) {
        walk(childTreeNode, {
          stackName: childStackName,
          nestedTemplates: indexGrandchildTemplatePaths(childStateTemplate, childTemplatePath),
          synthTemplate: childStateTemplate,
          deployedTemplate: childDeployedTemplate,
          inherited: parentFed,
        });
      }
    }
  };
  walk(args.tree, {
    stackName: args.rootStackName,
    nestedTemplates: args.rootNestedTemplates,
    synthTemplate: args.rootSynthTemplate,
    deployedTemplate: args.rootDeployedTemplate,
    inherited: args.rootInheritedNoEchoParameters,
  });
  return { checks, deployedTemplates };
}

/**
 * Refuse, naming the child, the first nested child whose definitions lack a
 * property their type requires or declare one it does not have. `pass` 1 reads
 * no conditions; pass 2 evaluates each child's parameter-independent ones.
 */
export async function refuseNestedImportPropertyViolations(
  checks: readonly NestedImportCheck[],
  pass: 1 | 2,
  region: string,
  outcome: string
): Promise<void> {
  for (const check of checks) {
    await refuseImportPropertyViolations(
      check.definitions,
      pass === 1 ? undefined : await parameterIndependentVerdicts(check.stateTemplate, region),
      outcome,
      displaySafe(check.stackName)
    );
  }
}

/**
 * The verdicts the child walk hands its checks and grandchildren
 * (`verdictsIndependentOfParameters` over the import's evaluation), evaluated
 * from the template alone: a kept condition reads no parameter, directly or
 * through another condition, so the parameters it is evaluated with do not
 * matter. `undefined` when the evaluation fails, as the import records none.
 */
export async function parameterIndependentVerdicts(
  template: CloudFormationTemplate,
  region: string
): Promise<Record<string, boolean> | undefined> {
  const declared = template.Conditions;
  if (declared === null || typeof declared !== 'object') return {};
  const kept = Object.keys(
    verdictsIndependentOfParameters(
      template,
      Object.fromEntries(Object.keys(declared).map((name) => [name, true]))
    ) ?? {}
  );
  if (kept.length === 0) return {};
  try {
    const evaluated = await new IntrinsicFunctionResolver(region).evaluateConditions({
      template: {
        ...template,
        Conditions: Object.fromEntries(kept.map((name) => [name, declared[name]])),
      },
      resources: {},
      parameters: {},
    });
    return Object.fromEntries(kept.map((name) => [name, evaluated[name]!]));
  } catch {
    return undefined;
  }
}
