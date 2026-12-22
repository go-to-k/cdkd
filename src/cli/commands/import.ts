import { stackTagsOption } from '../options/stack-tags.js';
import {
  allowUnsupportedPropertiesOption,
  preferSdkRouteOption,
} from '../options/provisioning-route.js';
import { Command } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  stateOptions,
  useCdkBootstrapAssetsOption,
} from '../options.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { importCommand } from './import/command.js';

export type { ImportRow, CfnOverrideMergeStats } from './import/types.js';
export { ObservedBaselineRefusals } from './import/types.js';
export {
  mergeCfnDerivedOverrides,
  formatCfnOverrideMergeDetail,
  substituteOverrideRefs,
} from './import/overrides.js';
export { resolvePseudoParameterIntrinsics } from './import/pseudo-parameters.js';
export {
  rebuiltLogicalIdsFrom,
  reimportedAttributes,
  withDeclaredNoEchoMasked,
  noEchoAttributeNamesCarried,
  READS_EVERY_KEY,
  templateGetAttReads,
  buildStackState,
  claimRegistryMarkerAfterImport,
  importedNameGenerationFields,
} from './import/stack-state.js';
export { resolveImportedProperties } from './import/resolve-properties.js';
export { confirmPrompt } from './import/import-one.js';
export { captureObservedForImportedResources } from './import/observed-capture.js';
export { indexGrandchildTemplatePaths } from './import/nested.js';

export function createImportCommand(): Command {
  const cmd = new Command('import')
    .description(
      'Adopt already-deployed AWS resources into cdkd state. Reads the CDK app to find ' +
        'logical IDs, resource types, and dependencies. With no flags, imports every ' +
        "resource, resolving each physical id from the template's physical-name property " +
        "and then from a same-named CloudFormation stack's DescribeStackResources. " +
        'With --resource / --resource-mapping, only the listed resources are imported ' +
        '(CDK CLI parity); pass --auto to auto-resolve the rest.'
    )
    .argument(
      '[stack]',
      'Stack to import. Optional when the synthesized app contains exactly one stack.'
    )
    .option(
      '--resource <id=physical>',
      'Explicit physical-id override for one logical ID. Repeatable. ' +
        'When at least one --resource is given, only listed resources are imported ' +
        '(CDK CLI parity). Pass --auto to also auto-resolve everything else.',
      collectMultiple,
      [] as string[]
    )
    .option(
      '--resource-mapping <file>',
      'Path to a JSON file of {logicalId: physicalId} overrides ' +
        '(CDK CLI `cdk import --resource-mapping` compatible). ' +
        'Implies selective mode unless --auto is set. ' +
        'Mutually exclusive with --resource-mapping-inline.'
    )
    .option(
      '--resource-mapping-inline <json>',
      'Inline JSON object of {logicalId: physicalId} overrides ' +
        '(CDK CLI `cdk import --resource-mapping-inline` compatible). ' +
        'Same shape as --resource-mapping but supplied as a string — useful ' +
        'for non-TTY CI scripts that do not want a separate file. ' +
        'Implies selective mode unless --auto is set. ' +
        'Mutually exclusive with --resource-mapping.'
    )
    .option(
      '--record-resource-mapping <file>',
      'After cdkd resolves every logical ID (via --resource / --resource-mapping / ' +
        'auto-resolution), write the resulting {logicalId: physicalId} map ' +
        'to <file> as JSON. Useful in auto / hybrid mode for capturing the ' +
        'auto-resolved mapping and feeding it back as --resource-mapping in ' +
        'non-interactive CI re-runs. Written before the confirmation prompt ' +
        '(so the user can review the file before saying "yes") and even when the ' +
        'user says "no". Mirrors `cdk import --record-resource-mapping`.'
    )
    .option(
      '--auto',
      'Hybrid mode: when explicit overrides are supplied, ALSO auto-resolve ' +
        'every other resource in the template. Without this flag, --resource / ' +
        '--resource-mapping behave as a whitelist (CDK CLI parity).',
      false
    )
    .option('--dry-run', 'Show planned imports without writing state', false)
    .option(
      '--force',
      'Confirm a destructive write to existing state. Required for auto / whole-stack ' +
        'import when state already exists (rebuilds the entire resource map). Also required ' +
        'in selective mode if a listed override would overwrite a resource already in state. ' +
        'Not needed for a pure selective merge (adding new resources without touching unlisted entries).',
      false
    )
    .option(
      '--migrate-from-cloudformation [cfn-stack-name]',
      'Retire the named CloudFormation stack (deletes the CFn stack record; ' +
        'AWS resources are NOT deleted): inject DeletionPolicy=Retain and ' +
        'UpdateReplacePolicy=Retain on every ' +
        'resource via UpdateStack, write cdkd state from the physical IDs the stack ' +
        'holds after that update, then DeleteStack. cdkd takes over management. ' +
        'Pass without a value to use the cdkd stack name as the CFn stack name ' +
        '(the typical case for a CDK app that was previously deployed via ' +
        '`cdk deploy`); pass an explicit value when the CFn stack name differs.'
    )
    .addOption(useCdkBootstrapAssetsOption)
    .addOption(stackTagsOption)
    .addOption(preferSdkRouteOption)
    .addOption(allowUnsupportedPropertiesOption)
    .action(withErrorHandling(importCommand));

  [...commonOptions, ...appOptions, ...stateOptions, ...contextOptions].forEach((o) =>
    cmd.addOption(o)
  );
  cmd.addOption(regionOption);

  return cmd;
}

function collectMultiple(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}
