import type { Route53Provider } from '../route53-provider.js';
import { GetHostedZoneCommand } from '@aws-sdk/client-route-53';
import { isPlainImportValue, remedyLogicalId, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import {
  COMPOSITE_ID_SEPARATOR,
  canonicalizeRoute53QueryName as canonicalizeQueryName,
} from '../../composite-id.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { isPasteableIdent } from '../../../utils/display-safe.js';
import {
  HostedZoneNameNotFoundError,
  isMatchableSetIdentifier,
  parseRecordSetCompositeId,
  recordSetCompositeId,
  templateZoneVisibility,
} from './shared.js';

export async function importImpl(
  this: Route53Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::Route53::HostedZone':
      return this.importHostedZone(input);
    case 'AWS::Route53::RecordSet':
      return this.importRecordSet(input);
    case 'AWS::Route53::RecordSetGroup':
      return this.importRecordSetGroup(input);
    default:
      return null;
  }
}

/**
 * Guards against a record name with pipes parsing as a composite. A name carrying `|` is accepted
 * only when both Name and Type are usable and agree.
 */
export function compositeAgreesWithTemplate(
  this: Route53Provider,
  parsed: { hostedZoneId: string; name: string; type: string; nameCarriesSeparator: boolean },
  properties: Record<string, unknown>
): boolean {
  const usable = (value: unknown): boolean => typeof value === 'string' && value !== '';
  if (parsed.nameCarriesSeparator && !(usable(properties['Type']) && usable(properties['Name']))) {
    return false;
  }
  const templateType = properties['Type'];
  if (typeof templateType === 'string' && templateType && parsed.type !== templateType) {
    return false;
  }
  const templateName = properties['Name'];
  if (
    typeof templateName === 'string' &&
    templateName &&
    canonicalizeQueryName(parsed.name) !== canonicalizeQueryName(templateName)
  ) {
    return false;
  }
  return true;
}

/**
 * Never drop the row when unverifiable: adopt the id verbatim, else the record ends up in neither
 * CloudFormation nor cdkd state.
 */
export async function importRecordSet(
  this: Route53Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const known = input.knownPhysicalId;
  if (!known) return importRecordSetFromTemplate.call(this, input);
  // A raw record name with pipes parses as a composite, so cross-check it against the template
  // before accepting.
  const parsedKnown = parseRecordSetCompositeId(known);
  if (parsedKnown && this.compositeAgreesWithTemplate(parsedKnown, input.properties)) {
    return { physicalId: known, attributes: {} };
  }

  const adoptVerbatim = (reason: string): ResourceImportResult => {
    this.logger.warn(
      `Record set ${input.logicalId}: could not canonicalize physical id '${known}' (${reason}). ` +
        `Adopting it as-is — delete and drift both accept this form, but a later deploy that ` +
        `UPDATEs the record will rewrite it to cdkd's '<zoneId>|<name>|<type>' composite.`
    );
    return { physicalId: known, attributes: {} };
  };

  // A wrong split-horizon zone would be frozen into state and verification cannot catch it, so
  // require an unambiguous zone name.
  const identity = await this.resolveRecordSetIdentity(known, input.properties, {
    requireUnambiguousZoneName: true,
  });
  if (!identity) {
    return adoptVerbatim(
      'the template does not unambiguously resolve to a hosted zone + Name + Type'
    );
  }

  const templateName = input.properties['Name'];
  if (
    identity.name.includes(COMPOSITE_ID_SEPARATOR) &&
    !(typeof templateName === 'string' && templateName !== '')
  ) {
    return adoptVerbatim(
      `the record name contains '${COMPOSITE_ID_SEPARATOR}' and the template Name is not a ` +
        `plain string to anchor it on`
    );
  }

  const compositeId = recordSetCompositeId(identity.hostedZoneId, identity.name, identity.type);
  let observed: Record<string, unknown> | ResourceNotFound | undefined;
  try {
    observed = await this.readRecordSetAt(identity, input.properties);
  } catch (err) {
    const head = `Record set ${input.logicalId}: verification of '${known}' failed: `;
    return adoptVerbatim(
      `verification failed: ${this.warnFailureText(head, err, undefined).replace(/\.$/, '')}`
    );
  }
  if (!observed || observed === RESOURCE_NOT_FOUND) {
    return adoptVerbatim('the record was not found under the resolved hosted zone');
  }

  return { physicalId: compositeId, attributes: {} };
}

async function importRecordSetFromTemplate(
  this: Route53Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const { Name: name, Type: type, SetIdentifier: setIdentifier } = input.properties;
  if (typeof name !== 'string' || !name || typeof type !== 'string' || !type) return null;
  if (setIdentifier !== undefined && !isMatchableSetIdentifier(setIdentifier)) return null;
  const identity = await this.resolveRecordSetIdentity(name, input.properties, {
    requireUnambiguousZoneName: true,
  });
  if (!identity) return null;
  const observed = await this.readRecordSetAt(identity, input.properties);
  if (!observed || observed === RESOURCE_NOT_FOUND) return null;
  return {
    physicalId: recordSetCompositeId(identity.hostedZoneId, identity.name, identity.type),
    attributes: {},
  };
}

/**
 * Degrade to {} and never a partial map: import keeps the stored attributes only when the returned
 * map is empty.
 */
export async function hostedZoneImportAttributes(
  this: Route53Provider,
  zoneId: string,
  logicalId: string
): Promise<Record<string, unknown> | null> {
  try {
    const response = await this.getClient().send(new GetHostedZoneCommand({ Id: zoneId }));
    return { Id: zoneId, NameServers: response.DelegationSet?.NameServers ?? [] };
  } catch (error) {
    if (error instanceof Error && error.name === 'NoSuchHostedZone') return null;
    const zoneShown = isPlainImportValue(zoneId) ? zoneId : VALUE_NOT_SHOWN;
    const zoneArg = isPasteableIdent(zoneId) ? zoneId : commandHole('hostedZoneId');
    const importCommand = pasteableCommand('cdkd import', [
      { literal: '--resource' },
      { literal: `${remedyLogicalId(logicalId)}=${zoneArg}` },
      { literal: '--force' },
    ]).command;
    const head = `Imported hosted zone ${zoneShown} but could not read its NameServers: `;
    this.logger.warn(
      head +
        `${this.warnFailureText(head, error, undefined)}\n` +
        `The zone is adopted without them (any attributes already in state for this ` +
        `zone are kept). Re-run ` +
        `${proseQuoted(importCommand, '`')} once the permission ` +
        `is granted, or make a template change that forces an UPDATE — a plain ` +
        `${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} does NOT heal the record, because an unchanged zone is ` +
        `NO_CHANGE and never calls update().`
    );
    return {};
  }
}

export async function importHostedZone(
  this: Route53Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const response = await this.getClient().send(
        new GetHostedZoneCommand({ Id: input.knownPhysicalId })
      );
      return {
        physicalId: input.knownPhysicalId,
        attributes: {
          // The override may carry /hostedzone/: strip it from Id to match create; physicalId
          // stays as supplied.
          Id: input.knownPhysicalId.replace('/hostedzone/', ''),
          NameServers: response.DelegationSet?.NameServers ?? [],
        },
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'NoSuchHostedZone') return null;
      throw err;
    }
  }

  const zoneName = input.properties['Name'];
  if (typeof zoneName !== 'string' || !zoneName) return null;

  try {
    const zoneId = await this.resolveHostedZoneId(
      { HostedZoneName: zoneName },
      input.logicalId,
      input.resourceType,
      undefined,
      {
        requireUnambiguousZoneName: true,
        requirePrivateZone: templateZoneVisibility(input.properties),
        subject: {
          noun: 'hosted zone',
          remedy: `pass --resource ${remedyLogicalId(input.logicalId)}=${commandHole('hostedZoneId')} to adopt it explicitly`,
        },
      }
    );
    const attributes = await this.hostedZoneImportAttributes(zoneId, input.logicalId);
    if (attributes === null) return null;
    return { physicalId: zoneId, attributes };
  } catch (error) {
    if (error instanceof HostedZoneNameNotFoundError) return null;

    throw error;
  }
}
