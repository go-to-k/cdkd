import type {
  CloudFormationTemplate,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  CreateContext,
  DeleteContext,
  UpdateContext,
} from '../../types/resource.js';
import type { NestedStackProviderContext } from '../nested-stack-context.js';
import type { AssetRedirectMap } from '../../assets/asset-redirect.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import {
  requireContext,
  requireDeployContext,
  deriveChildStackName,
  synthesizeArn,
} from './nested-stack/shared.js';
import {
  create,
  createPreflight,
  planOutputs,
  update,
  revertFromChildJournal,
} from './nested-stack/create-update.js';
import { deleteImpl } from './nested-stack/delete.js';
import { runChildDeploy } from './nested-stack/child-deploy.js';
import {
  getAttribute,
  readChildOutputsAsAttributes,
  outputAttributeName,
  buildOutputsAttributes,
} from './nested-stack/outputs.js';
import {
  refuseMalformedNestedTemplateTree,
  extractParameters,
  refuseNonScalarParameter,
  readChildTemplate,
  indexGrandchildTemplates,
} from './nested-stack/template.js';

export { isAbsoluteCrossPlatform } from './nested-stack/template.js';
export { PENDING_CHILD_DELETES_KEY } from './nested-stack/shared.js';

export class NestedStackProvider implements ResourceProvider {
  logger: ConsoleLogger = getLogger().child('NestedStackProvider');

  /** No outer retry: re-entering create would redeploy the whole child and duplicate resources. */
  readonly disableOuterRetry = true;

  /** The CC API fallback would call CloudFormation's CreateStack for the nested stack. */
  readonly disableCcApiFallback = true;

  handledProperties: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['AWS::CloudFormation::Stack', new Set<string>(['TemplateURL', 'Parameters', 'Tags'])],
  ]);

  unhandledByDesign: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
    [
      'AWS::CloudFormation::Stack',
      new Map<string, string>([
        [
          'TemplateBody',
          "CFn-only inline template — cdkd reads the child template from the synth output via Metadata['aws:asset:path'] instead of accepting it inline",
        ],
        [
          'Capabilities',
          'CFn-only IAM capability declaration — cdkd does not go through CloudFormation so capabilities have no equivalent',
        ],
        ['Description', 'CFn-only informational — no semantic effect on the recursive deploy'],
        [
          'DisableRollback',
          'CFn-only — cdkd controls rollback via the top-level deploy-engine --no-rollback flag, not per nested stack',
        ],
        [
          'EnableTerminationProtection',
          'CFn-only per-nested-stack flag — cdkd records stack-level terminationProtection at CDK synth time (parent only) and `cdkd destroy` consults that for refusal',
        ],
        ['NotificationARNs', 'CFn-only SNS-on-stack-event surface — cdkd has no equivalent'],
        [
          'RoleARN',
          'CFn-only role-assumption — cdkd uses the caller credentials directly, no per-resource role assumption',
        ],
        [
          'StackName',
          'cdkd derives the child stack name as `<parent>~<logicalId>` per design §3 (state-key uniqueness); a user-provided StackName has no effect',
        ],
        [
          'StackPolicyBody',
          'CFn-only stack-update policy — cdkd has no equivalent (per-resource diff replaces stack-level policy)',
        ],
        ['StackPolicyURL', 'CFn-only stack-update policy URL — cdkd has no equivalent'],
        ['StackStatusReason', 'CFn-only read-only output — never a real input property'],
        [
          'TimeoutInMinutes',
          'CFn-only stack-create deadline — cdkd uses per-resource --resource-timeout instead',
        ],
      ]),
    ],
  ]);

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  update(
    logicalId: string,
    physicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      _resourceType,
      properties,
      _previousProperties,
      context
    );
  }

  revertFromChildJournal(
    ctx: NestedStackProviderContext,
    logicalId: string,
    physicalId: string
  ): Promise<ResourceUpdateResult> {
    return revertFromChildJournal.call(this, ctx, logicalId, physicalId);
  }

  delete(
    logicalId: string,
    _physicalId: string,
    _resourceType: string,
    _properties?: Record<string, unknown>,
    deleteContext?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    return deleteImpl.call(this, logicalId, _physicalId, _resourceType, _properties, deleteContext);
  }

  getAttribute(
    _physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    return getAttribute.call(this, _physicalId, _resourceType, attributeName);
  }

  runChildDeploy(
    parentCtx: NestedStackProviderContext,
    logicalId: string,
    childStackName: string,
    childRegion: string,
    childTemplate: CloudFormationTemplate,
    childParameters: Record<string, string>,
    grandchildTemplates: Record<string, string>,
    rowTags?: unknown,
    onOutputsPlanned?: (staying: ReadonlyMap<string, unknown>) => void
  ): Promise<number> {
    return runChildDeploy.call(
      this,
      parentCtx,
      logicalId,
      childStackName,
      childRegion,
      childTemplate,
      childParameters,
      grandchildTemplates,
      rowTags,
      onOutputsPlanned
    );
  }

  planOutputs(
    logicalId: string,
    properties: Record<string, unknown>,
    changesAlongside: boolean
  ): Promise<ReadonlyMap<string, unknown> | undefined> {
    return planOutputs.call(this, logicalId, properties, changesAlongside);
  }

  readChildOutputsAsAttributes(
    ctx: NestedStackProviderContext,
    childStackName: string,
    childRegion: string
  ): Promise<{
    attributes: Record<string, unknown>;
    noEchoAttributeNames: string[];
    secretNamedAttributeNames: string[];
    holdsUnsentWork: boolean;
  }> {
    return readChildOutputsAsAttributes.call(this, ctx, childStackName, childRegion);
  }

  requireContext(): NestedStackProviderContext {
    return requireContext.call(this);
  }

  requireDeployContext(ctx: NestedStackProviderContext, op: 'create' | 'update'): void {
    return requireDeployContext.call(this, ctx, op);
  }

  refuseMalformedNestedTemplateTree(
    ctx: NestedStackProviderContext,
    logicalId: string,
    childTemplatePath: string
  ): void {
    return refuseMalformedNestedTemplateTree.call(this, ctx, logicalId, childTemplatePath);
  }

  deriveChildStackName(parentStackName: string, nestedLogicalId: string): string {
    return deriveChildStackName.call(this, parentStackName, nestedLogicalId);
  }

  synthesizeArn(
    accountId: string,
    childRegion: string,
    parentStackName: string,
    logicalId: string
  ): string {
    return synthesizeArn.call(this, accountId, childRegion, parentStackName, logicalId);
  }

  extractParameters(properties: Record<string, unknown>): Record<string, string> {
    return extractParameters.call(this, properties);
  }

  refuseNonScalarParameter(k: string, offender: unknown, where: string): never {
    return refuseNonScalarParameter.call(this, k, offender, where);
  }

  readChildTemplate(
    templatePath: string,
    assetRedirect?: AssetRedirectMap
  ): { template: CloudFormationTemplate; grandchildTemplates: Record<string, string> } {
    return readChildTemplate.call(this, templatePath, assetRedirect);
  }

  indexGrandchildTemplates(
    childTemplate: CloudFormationTemplate,
    childTemplatePath: string
  ): Record<string, string> {
    return indexGrandchildTemplates.call(this, childTemplate, childTemplatePath);
  }

  outputAttributeName(outputKey: string): string {
    return outputAttributeName.call(this, outputKey);
  }

  buildOutputsAttributes(outputs: Record<string, unknown>): Record<string, unknown> {
    return buildOutputsAttributes.call(this, outputs);
  }
}
