import type { ACMCertificateProvider } from '../acm-certificate-provider.js';
import {
  DescribeCertificateCommand,
  ListTagsForCertificateCommand,
  ResourceNotFoundException,
  type DomainValidation,
} from '@aws-sdk/client-acm';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import {
  isPlainImportValue,
  normalizeAwsTagsToCfn,
  VALUE_NOT_SHOWN,
} from '../../import-helpers.js';
import { logicalIdShown } from '../../composite-id.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';

export async function readCurrentState(
  this: ACMCertificateProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let cert;
  try {
    const resp = await this.acmClient.send(
      new DescribeCertificateCommand({ CertificateArn: physicalId })
    );
    cert = resp.Certificate;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!cert) return undefined;

  const result: Record<string, unknown> = {};
  if (cert.DomainName !== undefined) result['DomainName'] = cert.DomainName;
  if (Array.isArray(cert.SubjectAlternativeNames)) {
    result['SubjectAlternativeNames'] = cert.SubjectAlternativeNames;
  }
  if (cert.KeyAlgorithm !== undefined) result['KeyAlgorithm'] = cert.KeyAlgorithm;
  if (cert.CertificateAuthorityArn !== undefined) {
    result['CertificateAuthorityArn'] = cert.CertificateAuthorityArn;
  }
  if (cert.Options?.CertificateTransparencyLoggingPreference !== undefined) {
    result['CertificateTransparencyLoggingPreference'] =
      cert.Options.CertificateTransparencyLoggingPreference;
  }
  if (cert.Options?.Export !== undefined) {
    result['CertificateExport'] = cert.Options.Export;
  }
  // ACM reports CertificateUsage CLIENT_AND_SERVER_AUTH for an N2 certificate requested without
  // it.
  if (cert.RootHierarchyType !== undefined) result['RootHierarchyType'] = cert.RootHierarchyType;
  if (cert.CertificateUsage !== undefined) result['CertificateUsage'] = cert.CertificateUsage;
  Object.assign(result, declaredValidation(cert.DomainValidationOptions, properties));

  try {
    const tagsResp = await this.acmClient.send(
      new ListTagsForCertificateCommand({ CertificateArn: physicalId })
    );
    result['Tags'] = normalizeAwsTagsToCfn(tagsResp.Tags);
  } catch (err) {
    if (!(err instanceof ResourceNotFoundException)) throw err;
  }

  return result;
}

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function declaredMethod(properties: Bag | undefined): string | undefined {
  const value = properties?.['ValidationMethod'];
  return typeof value === 'string' && !carriesDynamicReference(value) ? value : undefined;
}

function declaredOptions(properties: Bag | undefined): Bag[] | undefined {
  const value = properties?.['DomainValidationOptions'];
  if (!Array.isArray(value) || value.length === 0 || carriesDynamicReference(value)) {
    return undefined;
  }
  return value.every((o) => isBag(o) && typeof o['DomainName'] === 'string')
    ? (value as Bag[])
    : undefined;
}

function declaredValidation(
  options: readonly DomainValidation[] | undefined,
  properties: Bag | undefined
): Bag {
  const out: Bag = {};
  const live = Array.isArray(options) ? options : [];
  if (live.length === 0) return out;
  if (declaredMethod(properties) !== undefined) {
    const methods = new Set(live.map((o) => o.ValidationMethod));
    const [method] = methods;
    if (methods.size === 1 && typeof method === 'string') out['ValidationMethod'] = method;
  }
  const declared = declaredOptions(properties);
  if (declared !== undefined) {
    const entries: Bag[] = [];
    for (const want of declared) {
      const name = want['DomainName'] as string;
      const found = live.find(
        (o) => typeof o.DomainName === 'string' && o.DomainName.toLowerCase() === name.toLowerCase()
      );
      if (found === undefined) return out;
      const entry: Bag = { DomainName: name };
      if (hasOwnKey(want, 'ValidationDomain') && typeof found.ValidationDomain !== 'string') {
        return out;
      }
      if (hasOwnKey(want, 'ValidationDomain') && typeof found.ValidationDomain === 'string') {
        const declared = want['ValidationDomain'];
        entry['ValidationDomain'] =
          typeof declared === 'string' &&
          declared.toLowerCase() === found.ValidationDomain.toLowerCase()
            ? declared
            : found.ValidationDomain;
      }
      entries.push(entry);
    }
    out['DomainValidationOptions'] = entries;
  }
  return out;
}

/**
 * HostedZoneId is never returned; strip it here, not as drift-unknown, or `drift --revert` would
 * fill it from the template.
 */
function withValidationBaseline(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): Bag {
  if (resourceType !== 'AWS::CertificateManager::Certificate') return baseline;
  let out = baseline;
  const complete = (key: string, declared: unknown): void => {
    if (declared === undefined) return;
    if (out[key] !== undefined && out[key] !== null) return;
    if (aws[key] === undefined || aws[key] === null) return;
    out = { ...out, [key]: structuredClone(declared) };
  };
  const unread = (key: string): void => {
    if (!hasOwnKey(out, key) || (aws[key] !== undefined && aws[key] !== null)) return;
    const rest: Bag = { ...out };
    delete rest[key];
    out = rest;
  };
  complete('ValidationMethod', declaredMethod(properties));
  complete('DomainValidationOptions', declaredOptions(properties));
  unread('ValidationMethod');
  unread('DomainValidationOptions');
  return withoutHostedZoneIds(out);
}

function withoutHostedZoneIds(bag: Bag): Bag {
  const options = bag['DomainValidationOptions'];
  if (!Array.isArray(options) || !options.some((o) => isBag(o) && hasOwnKey(o, 'HostedZoneId'))) {
    return bag;
  }
  const stripped = options.map((o) => {
    if (!isBag(o) || !hasOwnKey(o, 'HostedZoneId')) return o;
    const rest: Bag = { ...o };
    delete rest['HostedZoneId'];
    return rest;
  });
  return { ...bag, DomainValidationOptions: stripped };
}

export function canonicalizeDriftPair(
  this: ACMCertificateProvider,
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties?: Bag
): Promise<{ baseline: Bag; aws: Bag }> {
  return Promise.resolve({
    baseline: withValidationBaseline(resourceType, baseline, aws, properties),
    aws,
  });
}

export async function importImpl(
  this: ACMCertificateProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    const arn = input.knownPhysicalId;
    if (!arn.startsWith('arn:')) {
      throw new Error(
        `--resource override for ${logicalIdShown(input.logicalId)} must be an ARN (got ${isPlainImportValue(arn) ? `'${arn}'` : VALUE_NOT_SHOWN}). ACM certificates have no human-readable physical id.`
      );
    }
    try {
      await this.acmClient.send(new DescribeCertificateCommand({ CertificateArn: arn }));
      return { physicalId: arn, attributes: { Arn: arn, CertificateArn: arn } };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  // No aws:cdk:path tag lookup: AWS rejects aws:-prefixed tag writes, so the tag never exists.
  return null;
}
