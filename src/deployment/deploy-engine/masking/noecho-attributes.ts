import { isNestedNameAttribute } from '../../secret-redaction/physical-name-copies.js';
import { DeployEngine } from '../../deploy-engine.js';
import { isCreateOnlyCredentialAttribute } from '../../../provisioning/create-only-credential-attributes.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import {
  SECRET_MASK,
  freshNoEchoValuesOf,
  isMaskOnlyPlaintext as isMaskOnlyPlaintextOf,
  noEchoCoordinatesOf,
  valueAtCoordinate,
  type RecordedSecretValues,
  recordNoEchoAttributeValues,
  wholeNoEchoEchoTest,
} from '../../secret-redaction.js';
import { noEchoPositionSources } from '../noecho.js';
import { eachAttributeRead, recordedAttribute } from '../../nested-output-reads.js';
import { takenFnIfArms } from '../../recreate-target-readers.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { isCustomResourceType } from '../../secret-redaction/secret-attribute-keys.js';
import type { MaskingDeps, SecretsRunState } from '../masking.js';

/**
 * Exclude `ownProperties` from needles: masking an echoed `ServiceToken` makes the resource
 * undeletable.
 */
export function registerNoEchoAttributes(
  run: SecretsRunState,
  deps: MaskingDeps,
  logicalId: string,
  result: {
    attributes?: Record<string, unknown>;
    noEchoAttributes?: boolean;
    noEchoAttributeNames?: readonly string[];
    nestedNameAttributes?: string[] | undefined;
  },
  secrets: RecordedSecretValues,
  ownProperties?: Record<string, unknown>,
  stackName?: string
): void {
  const declared = recordNoEchoAttributeValues(result, secrets, ownProperties);
  const echoed = echoedNoEchoAttributes(
    run,
    deps,
    logicalId,
    result.attributes,
    result,
    secrets,
    ownProperties,
    (result as { physicalId?: unknown }).physicalId,
    stackName
  );
  if (declared === true) {
    deps.noEchoRun().noEchoAttributeResources.set(logicalId, true);
  } else if (declared !== undefined || echoed.size > 0) {
    deps
      .noEchoRun()
      .noEchoAttributeResources.set(logicalId, new Set([...(declared ?? []), ...echoed]));
  }
}

function echoedNoEchoAttributes(
  run: SecretsRunState,
  deps: MaskingDeps,
  logicalId: string,
  attributes: Record<string, unknown> | undefined,
  row: Parameters<typeof isNestedNameAttribute>[3],
  secrets: RecordedSecretValues,
  ownProperties: Record<string, unknown> | undefined,
  physicalId?: unknown,
  stackName?: string
): Set<string> {
  const echoed = new Set<string>();
  if (attributes === undefined) return echoed;
  const fresh = [...(freshNoEchoValuesOf.get(secrets) ?? [])].filter((value) =>
    isMaskOnlyPlaintextOf(secrets, value)
  );
  const templateProps = run.perResourceTemplateProps.get(logicalId);
  const sources = noEchoPositionSources(deps.noEchoRun());
  // Positioned values count only for the same-named attribute: short values equal unrelated ones
  // too often.
  const positioned = new Map<string, Set<string>>();
  const wholeInputs: unknown[] = [];
  if (templateProps !== undefined && ownProperties !== undefined && sources !== undefined) {
    for (const coordinate of noEchoCoordinatesOf(templateProps, ownProperties, {
      parameters: sources.parameters,
      ...(sources.conditions !== undefined && { conditions: sources.conditions }),
      ...(sources.subFloorReads !== undefined && { subFloorReads: sources.subFloorReads }),
    })) {
      const name = coordinate[0];
      if (typeof name !== 'string') continue;
      const value = valueAtCoordinate(ownProperties, coordinate);
      wholeInputs.push(value);
      const spellings = positioned.get(name) ?? new Set<string>();
      spellings.add(keyOrderFreeJson(value));
      if (typeof value === 'number' || typeof value === 'boolean') {
        spellings.add(keyOrderFreeJson(String(value)));
      }
      positioned.set(name, spellings);
    }
  }
  const holds = (name: string, value: unknown): boolean => {
    if (value === undefined || value === null) return false;
    if (typeof value === 'string') {
      if (value === SECRET_MASK) return false;
      // The physical id, and ARNs that merely contain a value, stay in the clear.
      if (value === physicalId) return false;
      if (fresh.includes(value)) return true;
      if (!value.startsWith('arn:') && fresh.some((needle) => value.includes(needle))) return true;
    }
    if (positioned.get(name)?.has(keyOrderFreeJson(value)) === true) return true;
    return wholeEcho?.(name, value) === true;
  };
  const wholeEcho = wholeNoEchoEchoTest(
    run.perResourceResolvedType.get(logicalId),
    deps.noEchoRun().constructPathTemplate,
    logicalId,
    wholeInputs,
    stackName,
    physicalId
  );
  for (const [name, value] of Object.entries(attributes)) {
    if (!isNestedNameAttribute(name, value, secrets, row) && holds(name, value)) echoed.add(name);
  }
  return echoed;
}

/**
 * The resources that supply what `producers` hold: a change of one that only reads the value from
 * another would be refused in turn.
 */
export function suppliersOf(
  producers: readonly string[],
  context: Pick<
    import('../../intrinsic-function-resolver.js').ResolverContext,
    'template' | 'resources' | 'conditions'
  >
): string[] {
  const typeOf = (id: string): string | undefined =>
    Object.hasOwn(context.template.Resources ?? {}, id)
      ? context.template.Resources[id]?.Type
      : undefined;
  const maskedReadsOf = (id: string): string[] => {
    const targets = new Set<string>();
    eachAttributeRead(
      takenFnIfArms(context.template.Resources[id]?.Properties, context.conditions ?? {}),
      (target, attribute) => {
        const record = Object.hasOwn(context.resources, target)
          ? context.resources[target]
          : undefined;
        if (record === undefined) return;
        const read =
          attribute === undefined ? record.attributes : recordedAttribute(record, attribute);
        if (holdsMaskLeaf(read)) targets.add(target);
      }
    );
    return [...targets];
  };
  const from = (id: string, chain: readonly string[]): string[] => {
    const type = typeOf(id);
    if (type === undefined || chain.includes(id)) return [id];
    const read = maskedReadsOf(id).flatMap((target) => from(target, [...chain, id]));
    // A run of a custom resource gives the value, unless its own input is one no record gives.
    if (isCustomResourceType(type)) {
      const once = read.filter((target) => isCustomResourceType(typeOf(target) ?? ''));
      return once.length > 0 ? once : [id];
    }
    // The producer inside may have to run again too, and nothing here can name it.
    if (type === 'AWS::CloudFormation::Stack') return [id, ...read];
    return read.length > 0 ? read : [id];
  };
  return [...new Set(producers.flatMap((id) => from(id, [])))];
}

/** Refuse: otherwise providers would write the literal `***` to the live resource. */
export function refuseRedactedAttributeReads(
  logicalId: string,
  resourceType: string,
  context: import('../../intrinsic-function-resolver.js').ResolverContext,
  unsentCredential?: {
    keys: ReadonlySet<string>;
    leavesUnsent: (key: string) => boolean;
  }
): void {
  const reads = context.redactedAttributeReads;
  if (reads === undefined || reads.length === 0) return;
  const isCredentialRead = (read: (typeof reads)[number]): boolean =>
    read.kind === 'attribute' &&
    read.logicalId !== undefined &&
    read.key !== undefined &&
    isCreateOnlyCredentialAttribute(
      Object.hasOwn(context.resources, read.logicalId)
        ? context.resources[read.logicalId]?.resourceType
        : undefined,
      read.key
    );
  if (
    unsentCredential !== undefined &&
    unsentCredential.keys.size > 0 &&
    reads.every(isCredentialRead) &&
    [...unsentCredential.keys].every((key) => unsentCredential.leavesUnsent(key))
  ) {
    return;
  }
  // The record does not say where a mask came from, so the message must cover every possible
  // origin, not only custom resources.
  if (reads.every(isCredentialRead)) {
    throw new ProvisioningError(
      safeMsg`Cannot resolve ${reads.map((read) => read.display).join(', ')} for ${logicalId}: ` +
        `AWS returns this credential only when it is created, and cdkd keeps it out of state, ` +
        `so it cannot supply it after the deploy that created it. Create a new credential in ` +
        `the same deploy instead: for an AWS::IAM::AccessKey, change its Serial property (for ` +
        `example, increment it). The old key is then deleted, so everything that uses it must ` +
        `switch to the new one.`,
      resourceType,
      logicalId
    );
  }
  if (reads.every((read) => read.unresolvedReferences !== undefined)) {
    const producers = [
      ...new Set(reads.map((read) => read.logicalId).filter((id): id is string => !!id)),
    ];
    throw new ProvisioningError(
      safeMsg`Cannot resolve ${reads.map((read) => read.display).join(', ')} for ${logicalId}: ` +
        safeMsg`cdkd's recorded state holds a {{resolve:...}} reference there, and cdkd cannot confirm that ${producers.map((id) => displayIdent(id)).join(', ')} still ` +
        `holds the value the reference gives now, for example because the secret was rotated after ` +
        `that resource was created. cdkd does not send the text of the reference to AWS. Remedy: ` +
        safeMsg`deploy a change to ${producers.map((id) => displayIdent(id)).join(', ')} in the same run as ${logicalId}, so that it takes the value of ` +
        `today, or use the {{resolve:...}} reference in this resource directly.`,
      resourceType,
      logicalId
    );
  }
  if (reads.every((read) => read.versionUnread === true)) {
    throw new ProvisioningError(
      safeMsg`Cannot resolve ${reads.map((read) => read.display).join(', ')} for ${logicalId}: ` +
        `the other stack's state holds only the redaction mask there, and cdkd could not read ` +
        `the secret version the value was made from. A warning above gives the reason. If the ` +
        `version still exists, allow these credentials to read it. If it is gone, deploy a ` +
        `change to the resource in the other stack that takes the secret, so that it holds the ` +
        `value of today, and then deploy this stack. Or use the {{resolve:...}} reference in ` +
        `this resource directly.`,
      resourceType,
      logicalId
    );
  }
  const isNestedOutputRead = (read: (typeof reads)[number]): boolean =>
    read.kind === 'attribute' &&
    read.logicalId !== undefined &&
    read.key?.startsWith('Outputs.') === true &&
    (Object.hasOwn(context.resources, read.logicalId)
      ? context.resources[read.logicalId]?.resourceType
      : undefined) === 'AWS::CloudFormation::Stack';
  if (reads.every(isNestedOutputRead)) {
    const rows = new Set(reads.flatMap((read) => read.logicalId ?? []));
    const beside = suppliersOf([...rows], context).filter((id) => !rows.has(id));
    throw new ProvisioningError(
      safeMsg`Cannot resolve ${reads.map((read) => read.display).join(', ')} for ${logicalId}: ` +
        `the nested stack's row holds only the redaction mask for this output, and this deploy ` +
        `does not run the nested stack again, so nothing supplies the value. If it is a ` +
        `credential AWS returns only when it is created (an AWS::IAM::AccessKey's ` +
        `SecretAccessKey): change the key's Serial property inside the nested stack, so this ` +
        `deploy creates a new key and passes it on; the old key is then deleted, so everything ` +
        `that uses it must switch to the new one. Otherwise change a property of the nested ` +
        `stack's producer so it supplies the value again in this deploy` +
        (beside.length === 0
          ? '.'
          : safeMsg`, and in the same deploy a property of ${beside.map((id) => displayIdent(id)).join(', ')}, which the nested stack's Parameters read.`),
      resourceType,
      logicalId
    );
  }
  const crossStackLead = reads.every((read) => read.kind === 'cross-stack')
    ? `The producing stack keeps the value out of state and this run did not produce it ` +
      `again. If it is a credential AWS returns only when it is created (an ` +
      `AWS::IAM::AccessKey's SecretAccessKey): change the key's Serial property and deploy ` +
      `the producing stack and its consumers in one run ` +
      `(${cdkdRemedy('cdkd deploy', '--all')}); the old key is then deleted, so everything ` +
      `that uses it must switch to the new one. Otherwise: `
    : '';
  if (reads.every((read) => read.kind === 'attribute' && read.declaredNoEcho === true)) {
    const producers = [
      ...new Set(reads.map((read) => read.logicalId).filter((id): id is string => !!id)),
    ];
    throw new ProvisioningError(
      safeMsg`Cannot resolve ${reads.map((read) => read.display).join(', ')} for ${logicalId}: ` +
        safeMsg`${producers.map((id) => displayIdent(id)).join(', ')} declared ${reads.length === 1 ? 'that attribute' : 'those attributes'} NoEcho, ` +
        safeMsg`so cdkd's recorded state holds only the redaction mask for ${reads.length === 1 ? 'it' : 'them'}, ` +
        `and cdkd does not re-run a producer to recover a value. Remedy: deploy a change to ` +
        safeMsg`${suppliersOf(producers, context)
          .map((id) => displayIdent(id))
          .join(', ')} in the SAME run as ${logicalId} (for a custom resource, change one of its ` +
        `properties, e.g. a nonce / version property, so its handler runs again and supplies the ` +
        `value), or stop declaring the value NoEcho.`,
      resourceType,
      logicalId
    );
  }
  const holders = reads.flatMap((read) =>
    read.kind === 'attribute' && read.logicalId !== undefined ? [read.logicalId] : []
  );
  const firstStep =
    holders.length === reads.length
      ? safeMsg`Where the value comes from a secret or a custom resource, change a property of ${suppliersOf(
          holders,
          context
        )
          .map((id) => displayIdent(id))
          .join(', ')} in the same deploy as ${logicalId}, so that it is supplied again. `
      : '';
  throw new ProvisioningError(
    safeMsg`Cannot resolve ${reads.map((read) => read.display).join(', ')} for ${logicalId}: cdkd's recorded state holds only the ` +
      `redaction mask there, and the value is not recoverable from state. ${crossStackLead}${firstStep}There are four ways a ` +
      `record comes to hold the mask. (1) A custom resource handler declared its response ` +
      `NoEcho: true — the value is generated by the handler, so cdkd has nothing to re-derive ` +
      `it from and must not write the literal mask to AWS. Remedies: force that custom resource ` +
      `to update (change one of its properties, e.g. a nonce / version property) so its handler ` +
      `runs again and supplies the value in this same run; or stop setting NoEcho on that ` +
      `response. If the value comes from ANOTHER stack, the producer and this stack must deploy ` +
      `in ONE run (${cdkdRemedy('cdkd deploy', '--all')}, or ${cdkdRemedy('cdkd deploy', "'**'")} when either is inside a CDK Stage) ` +
      `with the producer's custom resource actually running — ` +
      `re-deploying the producer by itself does not help, because it re-masks the value on the ` +
      `way into its own state. (2) The value holds the Fn::Base64 encoding of a secret value ` +
      `(a {{resolve:...}} dynamic reference under Fn::Base64, such as EC2 UserData), which cdkd ` +
      `never records — so a deploy that leaves the resource or output holding it unchanged ` +
      `reads the mask again, and a re-import does not recover it. Remedy: have this resource ` +
      `build the value itself from the SECRET's own reference (the ` +
      `{{resolve:secretsmanager:...}} or {{resolve:ssm-secure:...}} reference, or a ` +
      `{{resolve:ssm:...}} of a SecureString parameter, that the encoding was made from) under ` +
      `its own Fn::Base64, instead of reading it from another resource's attribute or another ` +
      `stack's output — not by a {{resolve:ssm:...}} read of a String parameter holding the ` +
      `encoding, which cdkd treats as public and would record in state in the clear. ` +
      `(3) The resource is recorded through the Cloud Control fallback (by a deploy or by ` +
      `'cdkd import'), which keeps in the clear only the Fn::GetAtt attributes it can vouch ` +
      `for and masks the rest. If the name above is not an Fn::GetAtt attribute CloudFormation ` +
      `accepts for that resource type, no record will ever hold it: stop reading it. If it ` +
      `is one, 'cdkd import' masked it because it could not vouch for the value, or could not ` +
      `read the schema and warned about it when it happened (if that warning named a missing ` +
      `cloudformation:DescribeType permission, grant it first); a deploy that creates or ` +
      `updates the resource records it, unless its value came from a secret. ` +
      `(4) Two secret values cdkd resolved overlap inside the value, so no single ` +
      `{{resolve:...}} reference renders it and cdkd stored the mask rather than part of a ` +
      `secret: change the producer's value (or rotate one of the secrets) so that they no ` +
      `longer overlap, and deploy the producer in the same run as this resource. ` +
      `See https://github.com/go-to-k/cdkd/issues/2449. ` +
      // Keep the remedy last: it ends in command lines, and trailing prose would join the last
      // command.
      `${DeployEngine.maskedRecordRemedyFor(reads, context.resources, true)}`,
    resourceType,
    logicalId
  );
}
