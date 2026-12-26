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

export interface NestedImportCheck {
  readonly stackName: string;
  readonly definitions: readonly { logicalId: string; resource: TemplateResource }[];
  readonly stateTemplate: CloudFormationTemplate;
}

const SILENT = { info: (): void => {}, warn: (): void => {} };

/** Read child templates before the Retain update, which changes their policies. */
export async function planNestedImportChecks(args: {
  rootStackName: string;
  rootNestedTemplates: Record<string, string>;
  tree: CfnStackResourceTree;
  rootSynthTemplate: CloudFormationTemplate;
  rootDeployedTemplate: CloudFormationTemplate | undefined;
  rootInheritedNoEchoParameters: ParentFedParameters;
  cfnClient: CloudFormationClient;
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
      evaluateRefusedConditionSection: true,
    });
    return Object.fromEntries(kept.map((name) => [name, evaluated[name]!]));
  } catch {
    return undefined;
  }
}
