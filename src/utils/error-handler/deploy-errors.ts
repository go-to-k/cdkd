import { markNonRetryable } from '../../deployment/retryable-errors.js';
import {
  cdkdRemedy,
  pasteableCommand,
  plainOrDescribed,
  quotedOrDescribed,
  type CommandArg,
  withheldTargetClause,
} from '../pasteable-command.js';
import { plainIdentOr } from '../display-safe.js';
import { CdkdError } from './base-errors.js';

export class DependencyError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'DEPENDENCY_ERROR', cause);
    this.name = 'DependencyError';
    Object.setPrototypeOf(this, DependencyError.prototype);
  }
}

export class ConfigError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'CONFIG_ERROR', cause);
    this.name = 'ConfigError';
    Object.setPrototypeOf(this, ConfigError.prototype);
  }
}

export class PartialFailureError extends CdkdError {
  readonly exitCode: number = 2;

  constructor(message: string, cause?: Error) {
    super(message, 'PARTIAL_FAILURE', cause);
    this.name = 'PartialFailureError';
    Object.setPrototypeOf(this, PartialFailureError.prototype);
  }
}

export class ResourceUpdateNotSupportedError extends CdkdError {
  readonly exitCode: number = 2;
  public readonly resourceType: string;
  public readonly logicalId: string;
  public readonly suggestion: string | undefined;

  constructor(resourceType: string, logicalId: string, suggestion?: string, cause?: Error) {
    const tail = suggestion
      ? suggestion
      : `use ${cdkdRemedy('cdkd deploy')} with --replace, or change the resource definition to create a new version`;
    super(
      `${resourceType} (${logicalId}) cannot be updated in place: ${tail}.`,
      'RESOURCE_UPDATE_NOT_SUPPORTED',
      cause
    );
    this.resourceType = resourceType;
    this.logicalId = logicalId;
    this.suggestion = suggestion;
    this.name = 'ResourceUpdateNotSupportedError';
    Object.setPrototypeOf(this, ResourceUpdateNotSupportedError.prototype);
    // Never retry: retry classifiers match message substrings, and the logical id in this message
    // can match one.
    markNonRetryable(this);
  }
}

export class StackTerminationProtectionError extends CdkdError {
  public readonly stackName: string;

  constructor(
    stackName: string,
    cause?: Error,
    account?: { args: readonly CommandArg[]; clause: string },
    recorded?: {
      command: 'cdkd destroy' | 'cdkd state destroy';
      root?: string;
      stackRegion?: string;
    }
  ) {
    if (recorded !== undefined) {
      const { command, root, stackRegion } = recorded;
      const bypass = pasteableCommand(command, [
        {
          value: stackName,
          hole: 'stack',
          opts: { plainIdent: true, ...(command === 'cdkd destroy' && { patternMatched: true }) },
        },
        ...(stackRegion !== undefined && command === 'cdkd state destroy'
          ? [
              {
                flag: '--stack-region',
                value: stackRegion,
                hole: 'region',
                opts: { plainIdent: true },
              },
            ]
          : []),
        { literal: '--remove-protection' },
        ...(account?.args ?? []),
      ]);
      super(
        (root === undefined
          ? `Stack ${quotedOrDescribed(stackName, 'stack name')} was last deployed with ` +
            `terminationProtection: true and cannot be destroyed.`
          : `Stack ${quotedOrDescribed(stackName, 'stack name')} is nested under ` +
            `${quotedOrDescribed(root, 'stack name')}, which was last deployed with ` +
            `terminationProtection: true, so it cannot be destroyed.`) +
          (command === 'cdkd destroy'
            ? ` Redeploy it with the protection off, or pass --remove-protection to destroy it anyway;`
            : ` To destroy it anyway, pass --remove-protection;`) +
          ` the flag also turns off the deletion protection of each resource it deletes.` +
          withheldTargetClause(bypass, 'stack', command, "This stack's name") +
          (account?.clause ? ` ${account.clause.trimEnd()}` : '') +
          `\nDestroy it with: ${bypass.command}`,
        'STACK_TERMINATION_PROTECTION',
        cause
      );
      this.stackName = stackName;
      this.name = 'StackTerminationProtectionError';
      Object.setPrototypeOf(this, StackTerminationProtectionError.prototype);
      return;
    }
    // The stack name is untrusted and pasted into a shell: gate it; `patternMatched` because `cdkd
    // destroy` treats `*` as a pattern.
    const retry = pasteableCommand('cdkd destroy', [
      { value: stackName, hole: 'stack', opts: { patternMatched: true, plainIdent: true } },
      ...(account?.args ?? []),
    ]);
    super(
      `Stack ${quotedOrDescribed(stackName, 'stack name')} has terminationProtection: true ` +
        `and cannot be destroyed. Set terminationProtection: false in the CDK code, redeploy, ` +
        `then retry the destroy.` +
        withheldTargetClause(retry, 'stack', 'cdkd destroy', "This stack's name") +
        (account?.clause ? ` ${account.clause.trimEnd()}` : '') +
        `\nRetry with: ${retry.command}`,
      'STACK_TERMINATION_PROTECTION',
      cause
    );
    this.stackName = stackName;
    this.name = 'StackTerminationProtectionError';
    Object.setPrototypeOf(this, StackTerminationProtectionError.prototype);
  }
}

export class NestedStackChildDirectDestroyError extends CdkdError {
  public readonly stackName: string;
  public readonly parentStack: string;
  public readonly parentLogicalId?: string;

  constructor(
    stackName: string,
    parentStack: string,
    parentLogicalId?: string,
    cause?: Error,
    account?: { args: readonly CommandArg[]; clause: string }
  ) {
    const accountArgs = account?.args ?? [];
    const logicalIdSuffix = parentLogicalId
      ? ` (parent's logical id: ${plainOrDescribed(parentLogicalId, 'logical id')})`
      : '';
    const cascade = pasteableCommand('cdkd destroy', [
      { value: parentStack, hole: 'parent', opts: { patternMatched: true, plainIdent: true } },
      ...accountArgs,
    ]);
    const childDestroy = pasteableCommand('cdkd state destroy', [
      { value: stackName, hole: 'stack', opts: { plainIdent: true } },
      ...accountArgs,
    ]);
    // Explain every hole before the labelled lines, which stay last. Keep these hoisted: the
    // docs-parity checker caps the raw template length.
    const withheld =
      withheldTargetClause(cascade, 'parent', 'cdkd destroy', "The parent stack's name") +
      withheldTargetClause(childDestroy, 'stack', 'cdkd state destroy', "The child stack's name") +
      (account?.clause ? ` ${account.clause.trimEnd()}` : '');
    const child = quotedOrDescribed(stackName, 'stack name');
    const parent = quotedOrDescribed(parentStack, 'stack name');
    super(
      `Stack ${child} is a nested child of ${parent}${logicalIdSuffix}; ` +
        `directly destroying a nested stack is not supported. Either cascade-delete this ` +
        `child along with its parent, or destroy the child on its own — which deletes its ` +
        `AWS resources and its record, and leaves the parent's reference dangling (the ` +
        `synth-free escape hatch).${withheld}` +
        `\nCascade-delete with: ${cascade.command}` +
        `\nDestroy the child alone with: ${childDestroy.command}`,
      'NESTED_STACK_CHILD_DIRECT_DESTROY',
      cause
    );
    this.stackName = stackName;
    this.parentStack = parentStack;
    if (parentLogicalId !== undefined) this.parentLogicalId = parentLogicalId;
    this.name = 'NestedStackChildDirectDestroyError';
    Object.setPrototypeOf(this, NestedStackChildDirectDestroyError.prototype);
  }
}

export interface ActiveImportConsumer {
  consumerStack: string;
  consumerRegion: string;
  exportName: string;
}

/** `plainIdentOr`, not `isPasteableIdent`: CDK-generated export names contain `:`. */
function exportNamePhrase(exportName: string): string {
  const shown = plainIdentOr(exportName, '');
  return shown ? `export '${shown}'` : 'an export whose name is not a plain identifier';
}

export interface UnreadableConsumer {
  stackName: string;
  region: string;
}

/** An unreadable record may hold an importer, so both the deploy and the destroy refuse on one. */
function unreadableConsumersBlock(
  unreadable: ReadonlyArray<UnreadableConsumer>,
  imported: string
): string {
  if (unreadable.length === 0) return '';
  return (
    `The state of these stacks could not be read, so cdkd cannot rule out that they import\n` +
    `${imported}:\n` +
    unreadable
      .map(
        (u) =>
          `  - ${plainOrDescribed(u.stackName, 'stack name')} (${plainOrDescribed(u.region, 'region')})`
      )
      .join('\n') +
    `\nCheck that their records can be read (${pasteableCommand('cdkd state show', [{ hole: 'stack' }]).command}), then retry.\n\n`
  );
}

export class StackHasActiveImportsError extends CdkdError {
  readonly exitCode: number = 2;
  public readonly producerStack: string;
  public readonly producerRegion: string;
  public readonly consumers: ActiveImportConsumer[];
  public readonly unreadable: ReadonlyArray<UnreadableConsumer>;

  constructor(
    producerStack: string,
    producerRegion: string,
    consumers: ActiveImportConsumer[],
    opts: { unreadable?: ReadonlyArray<UnreadableConsumer>; cause?: Error } = {}
  ) {
    const unreadable = opts.unreadable ?? [];
    // Values come from the state bucket (untrusted): print them plain or described, never inside
    // raw quotes.
    const lines = consumers.map(
      (c) =>
        `  - ${plainOrDescribed(c.consumerStack, 'stack name')} (${plainOrDescribed(c.consumerRegion, 'region')}): ` +
        `imports ${exportNamePhrase(c.exportName)}`
    );
    super(
      `Cannot destroy stack ${quotedOrDescribed(producerStack, 'stack name')} (${plainOrDescribed(producerRegion, 'region')}): ` +
        (lines.length > 0
          ? `the following stacks still import its outputs via Fn::ImportValue:\n` +
            `${lines.join('\n')}\n\n`
          : `other stacks may still import its outputs via Fn::ImportValue.\n\n`) +
        unreadableConsumersBlock(unreadable, 'its outputs') +
        `This matches CloudFormation's strong-reference semantics — exports are\n` +
        `protected as long as a consumer references them.\n\n` +
        (lines.length > 0
          ? `To proceed:\n` +
            `  1. Destroy the consumer first: ${pasteableCommand('cdkd destroy', [{ hole: 'consumer-stack' }]).command}\n` +
            `  2. Or remove the Fn::ImportValue from the consumer's template\n` +
            `     (e.g. inline the value, or refactor) and re-deploy the consumer,\n` +
            `     then retry this destroy.\n\n`
          : '') +
        `Note: cdkd's Fn::GetStackOutput intrinsic is a weak alternative that\n` +
        `does NOT protect the producer — use it when you intentionally want\n` +
        `the producer to be deletable independently of consumers.`,
      'STACK_HAS_ACTIVE_IMPORTS',
      opts.cause
    );
    this.producerStack = producerStack;
    this.producerRegion = producerRegion;
    this.consumers = consumers;
    this.unreadable = unreadable;
    this.name = 'StackHasActiveImportsError';
    Object.setPrototypeOf(this, StackHasActiveImportsError.prototype);
  }
}

export interface RetiringImport {
  exportName: string;
  producerStack: string;
  producerRegion: string;
  reason: 'destroying' | 'export-retiring' | 'gone' | 'export-removed' | 'unreadable';
  detail?: string;
}

const RETIRING_REASON: Record<RetiringImport['reason'], string> = {
  destroying: 'another cdkd process is destroying that stack',
  'export-retiring':
    'a cdkd deploy of that stack is removing or changing this export (its lock lists it)',
  gone: 'that stack has no cdkd state record any more',
  'export-removed': 'that stack no longer exports it',
  unreadable: "that stack's lock or state could not be read",
};

export class ImportedProducerRetiredError extends CdkdError {
  public readonly consumerStack: string;
  public readonly imports: RetiringImport[];

  constructor(
    consumerStack: string,
    consumerRegion: string,
    imports: RetiringImport[],
    afterFinalSave: boolean
  ) {
    const lines = imports.map(
      (i) =>
        `  - ${exportNamePhrase(i.exportName)} of stack ${plainOrDescribed(i.producerStack, 'stack name')} ` +
        `(${plainOrDescribed(i.producerRegion, 'region')}): ${RETIRING_REASON[i.reason]}` +
        (i.detail === undefined ? '' : ` (${i.detail})`)
    );
    const unreadableOnly = imports.every((i) => i.reason === 'unreadable');
    super(
      `Stack ${quotedOrDescribed(consumerStack, 'stack name')} (${plainOrDescribed(consumerRegion, 'region')}) ` +
        `recorded a Fn::ImportValue its producer may be retiring, so a producer destroy or deploy ` +
        `may not have seen this import:\n${lines.join('\n')}\n\n` +
        (afterFinalSave
          ? `This deploy's changes are in place and its record names the import. `
          : `This deploy stopped there and is handled as any failed deploy (rolled back unless ` +
            `--no-rollback). `) +
        (unreadableOnly
          ? `Re-run the deploy.`
          : `Once the producer's destroy or deploy has finished, re-run this deploy; if the producer's ` +
            `record or export is gone by then, deploy the producer again with the export (or remove ` +
            `the Fn::ImportValue from this stack's template) first.`),
      'IMPORTED_PRODUCER_RETIRED'
    );
    this.consumerStack = consumerStack;
    this.imports = imports;
    this.name = 'ImportedProducerRetiredError';
    Object.setPrototypeOf(this, ImportedProducerRetiredError.prototype);
  }
}

export interface InUseExportChange extends ActiveImportConsumer {
  reason: 'removed' | 'changed';
  /** Deploys in this run, but nothing orders it after the producer. */
  unordered?: true;
}

export class ExportInUseError extends CdkdError {
  public readonly producerStack: string;
  public readonly producerRegion: string;
  public readonly changes: InUseExportChange[];
  public readonly unreadable: ReadonlyArray<UnreadableConsumer>;

  constructor(
    producerStack: string,
    producerRegion: string,
    changes: InUseExportChange[],
    opts: {
      unreadable?: ReadonlyArray<UnreadableConsumer>;
      affectedExportNames?: readonly string[];
      nested?: boolean;
      afterProvisioning?: boolean;
      respelledSsmParameters?: readonly string[];
    } = {}
  ) {
    const unreadable = opts.unreadable ?? [];
    const respelled = opts.respelledSsmParameters ?? [];
    const respelledBlock =
      respelled.length === 0
        ? ''
        : `This deploy re-spells the recorded name of SSM parameter ` +
          `${respelled.map((id) => plainOrDescribed(id, 'logical id')).join(', ')} from /<name> to <name>\n` +
          `(the same parameter in SSM; go-to-k/cdkd#6274), so every export referencing it changes value\n` +
          `even though the template did not. The consumers must take the new spelling: deploy them\n` +
          `together with this stack (step 1 below).\n\n`;
    const lines = changes.map(
      (c) =>
        `  - ${plainOrDescribed(c.consumerStack, 'stack name')} (${plainOrDescribed(c.consumerRegion, 'region')}): ` +
        `imports ${exportNamePhrase(c.exportName)}, which this deploy would ` +
        (c.reason === 'removed' ? 'remove' : 'change') +
        (c.unordered === true
          ? ' (it deploys in this run, but nothing orders it after this stack)'
          : '')
    );
    const unorderedStep = changes.some((c) => c.unordered === true)
      ? `\n  3. For a consumer marked as in this run, order it after this stack: add the\n` +
        `     dependency in the CDK app (addDependency) unless this stack already depends on it,\n` +
        `     or write the export name and the Fn::ImportValue name as a literal, or as Fn::Sub /\n` +
        `     Fn::Join over parameter defaults, AWS::StackName, and AWS::Region of a stack with an\n` +
        `     explicit env.`
      : '';
    const unreadableBlock = unreadableConsumersBlock(
      unreadable,
      (opts.affectedExportNames ?? []).map((n) => exportNamePhrase(n)).join(', ') ||
        'an export this deploy changes'
    );
    super(
      `Cannot deploy stack ${quotedOrDescribed(producerStack, 'stack name')} (${plainOrDescribed(producerRegion, 'region')}): ` +
        `this deploy would change or remove exports that other stacks may still import via Fn::ImportValue.\n` +
        (lines.length > 0 ? `${lines.join('\n')}\n\n` : '\n') +
        unreadableBlock +
        respelledBlock +
        (opts.afterProvisioning === true
          ? `The change was known only while this deploy was updating its resources,\n` +
            `so this deploy fails and is rolled back (with --no-rollback, run ${
              pasteableCommand('cdkd rollback', [
                {
                  value: opts.nested === true ? producerStack.split('~')[0]! : producerStack,
                  hole: 'stack',
                },
              ]).command
            }).\n`
          : opts.nested === true
            ? ''
            : `Nothing was changed. `) +
        `This matches CloudFormation, which refuses to update or\n` +
        `remove an export while another stack imports it.\n\n` +
        `To proceed:\n` +
        `  1. Deploy the consumers in the same run (name them with this stack, or use --all),\n` +
        `     so each one picks up the new value right after this stack.\n` +
        `  2. Or remove the Fn::ImportValue from each consumer's template and re-deploy\n` +
        `     the consumer first, then retry this deploy.` +
        unorderedStep,
      'EXPORT_IN_USE'
    );
    this.unreadable = unreadable;
    this.producerStack = producerStack;
    this.producerRegion = producerRegion;
    this.changes = changes;
    this.name = 'ExportInUseError';
    Object.setPrototypeOf(this, ExportInUseError.prototype);
    markNonRetryable(this);
  }
}
