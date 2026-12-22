type RedactedAttributeRead = import('../../intrinsic-function-resolver.js').RedactedAttributeRead;
import { displayIdent, isPasteableIdent } from '../../../utils/display-safe.js';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  proseQuoted,
  shellQuote,
} from '../../../utils/pasteable-command.js';

/**
 * Route on the read's fields, never by parsing display; a re-import in this stack cannot clear a
 * nested-stack or cross-stack mask.
 */
export function maskedRecordRemedyFor(
  reads: readonly RedactedAttributeRead[],
  resources: Record<string, { readonly resourceType?: string }>,
  causeScoped = false
): string {
  const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';
  /**
   * Custom resource import() returns no attributes, so a re-import carries the masked bag forward
   * forever.
   */
  const importCannotClearMask = (type: string | undefined): boolean =>
    type === 'AWS::CloudFormation::CustomResource' || (type?.startsWith('Custom::') ?? false);

  const typeOf = (read: RedactedAttributeRead): string | undefined =>
    read.logicalId !== undefined && Object.hasOwn(resources, read.logicalId)
      ? resources[read.logicalId]?.resourceType
      : undefined;
  const isLocal = (read: RedactedAttributeRead): boolean => {
    if (read.logicalId === undefined) return false;
    return typeOf(read) !== NESTED_STACK_RESOURCE_TYPE;
  };
  const isUnclearableLocal = (read: RedactedAttributeRead): boolean =>
    isLocal(read) && importCannotClearMask(typeOf(read));
  const targetOf = (read: RedactedAttributeRead): string | undefined => read.logicalId;

  const localTargets = [
    ...new Set(
      reads
        .filter((read) => isLocal(read) && !isUnclearableLocal(read))
        .map(targetOf)
        .filter((id): id is string => id !== undefined)
    ),
  ];
  const unclearableTargets = [
    ...new Set(
      reads
        .filter(isUnclearableLocal)
        .map(targetOf)
        .filter((id): id is string => id !== undefined)
    ),
  ];
  const foreignReads = reads.filter((read) => !isLocal(read));
  const hasRefStateRead = reads.some((read) => read.kind === 'ref-state-key' && isLocal(read));

  const shown = (id: string): string => displayIdent(id);

  const CFN_LOGICAL_ID_MAX_LENGTH = 255;

  const parts: string[] = [];
  const commandLines: string[] = [];
  if (localTargets.length > 0) {
    // Never sanitize an id into a command: a stripped id can name another row. Logical ids may
    // contain hyphens.
    const pasteableHere = (id: string): boolean =>
      isPasteableIdent(id) && id.length <= CFN_LOGICAL_ID_MAX_LENGTH;
    const pasteable = localTargets.filter(pasteableHere);
    const withheld = localTargets.filter((id) => !pasteableHere(id));
    if (pasteable.length > 0) {
      parts.push(
        causeScoped
          ? `If cause (3) applies, re-import the record that HOLDS the mask (command(s) below); ` +
              `a re-import does not clear a cause (1) or (2) mask.`
          : `Re-import the record that HOLDS the mask (command(s) below).`
      );
      for (const id of pasteable) {
        // Not gated as a whole: the gate would withhold the <physicalId> hole; id is already
        // checked by pasteableHere.
        commandLines.push(
          `Re-import with: ${
            pasteableCommand('cdkd import', [
              { hole: 'stack' },
              { literal: `--resource ${shellQuote(`${id}=<physicalId>`)}` },
              { literal: '--force' },
            ]).command
          }`
        );
      }
    }
    if (withheld.length > 0) {
      parts.push(
        `${causeScoped ? 'If cause (3) applies, re-import' : 'Re-import'} the record that ` +
          `HOLDS the mask for ${withheld.map(shown).join(', ')}, but ` +
          `the command is withheld: that is not a plain CloudFormation logical id, so a ` +
          `pasted cdkd import line could be reshaped by the shell or name a different ` +
          `resource. Read the id from ${proseQuoted(cdkdRemedy('cdkd state show'))} and quote it yourself, in ` +
          `${
            pasteableCommand('cdkd import', [
              { hole: 'stack' },
              { literal: `--resource ${commandHole('id')}=${commandHole('physicalId')}` },
              { literal: '--force' },
            ]).command
          }.`
      );
    }
  }
  if (unclearableTargets.length > 0) {
    parts.push(
      `Do NOT re-import ${unclearableTargets.map(shown).join(', ')}: a custom resource's ` +
        `import records no attributes, so the masked bag is carried forward unchanged and the ` +
        `refusal repeats.` +
        (causeScoped ? ` Cause (1) above is the one that applies to it.` : '')
    );
  }
  if (foreignReads.length > 0) {
    const subject =
      reads.length === 1
        ? 'The read above resolves'
        : foreignReads.length === 1
          ? 'One of the reads above resolves'
          : 'Some of the reads above resolve';
    parts.push(
      `${subject} through ` +
        `ANOTHER stack (an Fn::ImportValue, an Fn::GetStackOutput, or a nested stack's ` +
        `Outputs), whose masked record lives in that stack's state — re-importing anything in ` +
        `this stack cannot clear it; act on the producer stack instead.`
    );
  }
  if (hasRefStateRead) {
    parts.push(
      `A 'Ref <LogicalId> (state key <Key>)' entry above is CDKD's own read, not one the ` +
        `template can stop making: CloudFormation defines that resource type's Ref value as ` +
        `that state key rather than the physical id, so the record must be repaired (re-import ` +
        `it, or let a deploy create or update the resource) — the "stop reading it" remedy does ` +
        `not apply to such an entry.`
    );
  }
  return [parts.join(' '), ...commandLines].join('\n');
}
