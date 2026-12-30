import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { NestedStackProvider } from '../nested-stack-provider.js';
import { getCurrentResourceSecrets } from '../../../deployment/resource-secrets-scope.js';
import { secretNamedAttributeNamesOf } from '../../../deployment/secret-name-needles.js';
import { recordReferenceProvenanceEntry } from '../../../deployment/secret-redaction/reference-provenance.js';
import { outputReferenceProvenanceOf } from '../../../deployment/reference-provenance-record.js';
import { pointerTo, recordRowTrim } from '../../../deployment/trimmed-references.js';
import { refuseMalformedNestedChildOutputs } from '../../../state/malformed-resources-bag.js';
import { recordHoldsUnsentWork } from '../../../state/nested-child-record.js';
import type { NestedStackProviderContext } from '../../nested-stack-context.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  recordAttributeIdCopy,
  heldMaskedOutput,
  recoverMaskedOutput,
} from '../../../deployment/secret-redaction.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../../utils/ambient-client-defaults.js';
import { displayIdent, displayStackName } from '../../../utils/display-safe.js';
import { credentialOutputAttributeNamesOf } from '../../nested-output-credentials.js';
import { runAccountOf } from './shared.js';

export async function getAttribute(
  this: NestedStackProvider,
  _physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  throw markNonRetryable(
    new Error(
      `AWS::CloudFormation::Stack: attribute ${displayIdent(attributeName)} is not in the recorded Outputs map. ` +
        `Only 'Outputs.<Key>' references to declared Output names on the child template are supported.`
    )
  );
}

export async function readChildOutputsAsAttributes(
  this: NestedStackProvider,
  ctx: NestedStackProviderContext,
  childStackName: string,
  childRegion: string
): Promise<{
  attributes: Record<string, unknown>;
  noEchoAttributeNames: string[];
  secretNamedAttributeNames: string[];
  holdsUnsentWork: boolean;
}> {
  const childStateData = await ctx.stateBackend.getState(childStackName, childRegion, {
    readOnly: true,
  });
  if (!childStateData) {
    throw markNonRetryable(
      new Error(
        `Child stack state ${displayStackName(childStackName)} not found after deploy — NestedStackProvider invariant violated.`
      )
    );
  }
  // Refuse malformed child outputs rather than repair: the caller persists what this returns.
  refuseMalformedNestedChildOutputs(
    childStateData.state,
    childStackName,
    childRegion,
    runAccountOf(ctx)
  );
  const attributes = this.buildOutputsAttributes(childStateData.state.outputs ?? {});
  const rowSecrets = getCurrentResourceSecrets();
  if (rowSecrets !== undefined) {
    for (const outputKey of Object.keys(childStateData.state.outputs ?? {})) {
      const entries = outputReferenceProvenanceOf(childStateData.state, outputKey);
      if (entries === undefined) continue;
      for (const [token, entry] of Object.entries(entries)) {
        const { trimmedAt, ...resolution } = entry;
        if (trimmedAt !== undefined) {
          const pointer = pointerTo('/attributes', this.outputAttributeName(outputKey));
          recordRowTrim(rowSecrets, token, pointer, trimmedAt);
          if (Object.keys(resolution).length === 0) continue;
        }
        recordReferenceProvenanceEntry(rowSecrets, token, resolution, 'read');
      }
    }
  }
  if (rowSecrets !== undefined) {
    const childResources = childStateData.state.resources;
    const ids =
      childResources !== null && typeof childResources === 'object'
        ? Object.values(childResources as Record<string, { physicalId?: unknown } | null>)
            .map((record) => record?.physicalId)
            .filter((id): id is string => typeof id === 'string' && id !== '')
        : [];
    for (const value of Object.values(attributes)) {
      if (typeof value !== 'string') continue;
      for (const id of ids) if (value.includes(id)) recordAttributeIdCopy(rowSecrets, id);
    }
  }
  const noEchoAttributeNames: string[] = [];
  const identity = credentialFingerprint(ambientCredentialConfig());
  for (const [outputKey, persisted] of Object.entries(childStateData.state.outputs ?? {})) {
    if (!holdsMaskLeaf(persisted)) continue;
    const at = [identity, childStackName, childRegion, outputKey] as const;
    const recovered = recoverMaskedOutput(...at) ?? heldMaskedOutput(...at);
    if (recovered === undefined) continue;
    const attributeName = this.outputAttributeName(outputKey);
    attributes[attributeName] = recovered;
    noEchoAttributeNames.push(attributeName);
  }
  const childResources = childStateData.state.resources;
  const secretNamedAttributeNames =
    childResources !== null && typeof childResources === 'object'
      ? secretNamedAttributeNamesOf(attributes, childResources, rowSecrets)
      : [];
  for (const name of credentialOutputAttributeNamesOf(attributes, childStateData.state)) {
    if (!secretNamedAttributeNames.includes(name)) secretNamedAttributeNames.push(name);
  }
  secretNamedAttributeNames.sort();
  return {
    attributes,
    noEchoAttributeNames,
    secretNamedAttributeNames,
    holdsUnsentWork: recordHoldsUnsentWork(childStateData.state),
  };
}

export function outputAttributeName(this: NestedStackProvider, outputKey: string): string {
  return `Outputs.${outputKey}`;
}

// Keep secret outputs as {{resolve:...}} here; re-resolving would make consumers persist
// plaintext. resolveGetAtt resolves them.
export function buildOutputsAttributes(
  this: NestedStackProvider,
  outputs: Record<string, unknown>
): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) {
    attributes[this.outputAttributeName(key)] = value;
  }
  return attributes;
}
