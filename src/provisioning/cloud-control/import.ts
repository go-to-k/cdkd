import type { CloudControlProvider } from '../cloud-control-provider.js';
import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { displaySafe } from '../../utils/display-safe.js';
import {
  getTopLevelAttributeNames,
  isAwsEmulatorRegistryMissType,
} from '../read-only-properties.js';
import { getPrimaryIdentifierFields, toCloudControlIdentifier } from '../cc-import-identifier.js';
import { SECRET_MASK } from '../../deployment/secret-redaction.js';
import type { ResourceImportInput, ResourceImportResult } from '../../types/resource.js';
import { IMPORT_YIELDED_NO_ATTRIBUTES_CONSEQUENCE, maskLeavesDeep } from './id-log.js';

/**
 * Non-attribute model keys are MASKED, never dropped: a missing key makes GetAtt silently return
 * the physical id. Unknown schema masks all.
 */
export async function importImpl(
  this: CloudControlProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (!input.knownPhysicalId) {
    return null;
  }

  // Composite ids are completed from the template; kept outside the try so a refusal is not read
  // as not-found.
  const identifier = toCloudControlIdentifier({
    resourceType: input.resourceType,
    logicalId: input.logicalId,
    physicalId: input.knownPhysicalId,
    properties: input.properties,
    fields: await getPrimaryIdentifierFields(input.resourceType),
    fromCloudFormation: input.knownPhysicalIdFromCloudFormation,
  });

  try {
    const resp = await this.cloudControlClient.send(
      new GetResourceCommand({
        TypeName: input.resourceType,
        Identifier: identifier,
      })
    );

    // Keep the try around JSON.parse only: a masking failure must fail the import, not yield empty
    // attributes.
    const safeType = displaySafe(input.resourceType, { asciiOnly: true });
    const safeId = displaySafe(identifier, { asciiOnly: true });
    let parsedModel: Record<string, unknown> | undefined;
    const raw = resp.ResourceDescription?.Properties;
    if (typeof raw === 'string' && raw.length > 0) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedModel = parsed as Record<string, unknown>;
        } else {
          const shape =
            parsed === null ? 'null' : Array.isArray(parsed) ? 'an array' : typeof parsed;
          this.logger.warn(
            `CC API ResourceModel for ${safeType}/${safeId} parsed to ` +
              `${shape}, not an object — this import yields no attributes for it. ` +
              IMPORT_YIELDED_NO_ATTRIBUTES_CONSEQUENCE
          );
        }
      } catch (parseErr) {
        // Log the error name only: V8 SyntaxError messages quote the input, which may hold
        // credentials.
        this.logger.warn(
          `Failed to parse CC API ResourceModel for ${safeType}/${safeId}: ${
            parseErr instanceof Error ? parseErr.name : typeof parseErr
          }. This import yields no attributes for it. ` + IMPORT_YIELDED_NO_ATTRIBUTES_CONSEQUENCE
        );
      }
    }

    const attributes =
      parsedModel === undefined
        ? {}
        : await this.maskUncertifiedModelValues(parsedModel, input.resourceType, identifier);

    return { physicalId: identifier, attributes };
  } catch (error) {
    const err = error as { name?: string };
    if (err.name === 'ResourceNotFoundException') {
      return null;
    }
    throw error;
  }
}

/**
 * Mask LEAVES, not whole values, so dotted GetAtt walks hit the mask. Null-prototype bag keeps a
 * `__proto__` key.
 */
export async function maskUncertifiedModelValues(
  this: CloudControlProvider,
  model: Record<string, unknown>,
  resourceType: string,
  physicalId: string
): Promise<Record<string, unknown>> {
  const safeType = displaySafe(resourceType, { asciiOnly: true });
  const safeId = displaySafe(physicalId, { asciiOnly: true });
  const attributeNames = await getTopLevelAttributeNames(resourceType);
  if (attributeNames === undefined) {
    if (!this.warnedUnresolvableSchemaTypes.has(resourceType)) {
      this.warnedUnresolvableSchemaTypes.add(resourceType);
      this.logger.warn(
        `Could not resolve the CloudFormation schema for ${safeType}, so ` +
          `cdkd cannot tell which of its Cloud Control model keys are ` +
          `Fn::GetAtt attributes. Every imported attribute for this type is ` +
          `recorded as "${SECRET_MASK}" rather than risking a credential in ` +
          `state.json; an Fn::GetAtt against such a resource fails with a ` +
          `named refusal until that resource is next created or updated by a ` +
          (isAwsEmulatorRegistryMissType(resourceType)
            ? `deploy. The AWS Emulator's CloudFormation registry has no schema ` +
              `for this type, so no permission change helps here.`
            : `deploy. Grant cloudformation:DescribeType and re-import to record ` +
              `its attributes.`)
      );
    }
  }
  const masked: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let maskedCount = 0;
  for (const [key, value] of Object.entries(model)) {
    if (attributeNames?.has(key)) {
      masked[key] = value;
    } else {
      masked[key] = maskLeavesDeep(value);
      maskedCount++;
    }
  }
  if (maskedCount > 0 && attributeNames !== undefined) {
    this.logger.debug(
      `Masked ${maskedCount} non-attribute key(s) out of the ${safeType} ` +
        `Cloud Control model for ${safeId}: they are not Fn::GetAtt ` +
        `attributes of the type, so CloudFormation would reject an ` +
        `Fn::GetAtt naming them and cdkd has no evidence they are safe to persist.`
    );
  }
  return masked;
}
