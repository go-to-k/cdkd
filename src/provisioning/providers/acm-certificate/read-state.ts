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

/**
 * Read the AWS-current certificate properties in CFn-property shape.
 *
 * Coverage:
 *  - `DomainName`, `SubjectAlternativeNames`, `KeyAlgorithm` straight from
 *    `DescribeCertificate.Certificate.*`.
 *  - `RootHierarchyType` / `CertificateUsage` straight from the certificate,
 *    present for an Amazon N2 certificate only.
 *  - `CertificateTransparencyLoggingPreference` extracted from the nested
 *    `Options` field and flattened to match CFn shape.
 *  - `Tags` via `ListTagsForCertificate`, with the `aws:cdk:path` etc.
 *    auto-tags filtered out by `normalizeAwsTagsToCfn`.
 *  - `ValidationMethod` / `DomainValidationOptions` from
 *    `DescribeCertificate.Certificate.DomainValidationOptions`, compared only
 *    where the template declares them (go-to-k/cdkd#8510); see
 *    {@link declaredValidation}.
 *
 * Returns `RESOURCE_NOT_FOUND` when the cert is gone (`ResourceNotFoundException`).
 */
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
  // Amazon N2 certificates only (go-to-k/cdkd#6799): ACM omits both for any
  // other certificate, and reports CertificateUsage CLIENT_AND_SERVER_AUTH for
  // an N2 one requested without it.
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

/** A declared `ValidationMethod` the comparison can use: a plain string. */
function declaredMethod(properties: Bag | undefined): string | undefined {
  const value = properties?.['ValidationMethod'];
  return typeof value === 'string' && !carriesDynamicReference(value) ? value : undefined;
}

/**
 * A declared `DomainValidationOptions` the comparison can use: a non-empty
 * list of objects, each naming its `DomainName` as a string, with no dynamic
 * reference anywhere in it.
 */
function declaredOptions(properties: Bag | undefined): Bag[] | undefined {
  const value = properties?.['DomainValidationOptions'];
  if (!Array.isArray(value) || value.length === 0 || carriesDynamicReference(value)) {
    return undefined;
  }
  return value.every((o) => isBag(o) && typeof o['DomainName'] === 'string')
    ? (value as Bag[])
    : undefined;
}

/**
 * go-to-k/cdkd#8510: the certificate's `ValidationMethod` and
 * `DomainValidationOptions` in CloudFormation shape, each only where the
 * template (`properties`) declares it. `DescribeCertificate` returns one
 * `DomainValidationOptions` entry per name on the certificate, each with its
 * `ValidationMethod` and `ValidationDomain` (measured, us-east-1: a
 * DNS-validated request with a declared `ValidationDomain` reads back with it,
 * an undeclared one with the domain name AWS fills in), plus status and
 * record members CloudFormation has no property for. Its `HostedZoneId` is
 * never returned: that member stays drift-unknown
 * (`ACMCertificateProvider.getDriftUnknownPaths`).
 *
 * - `ValidationMethod`: the method every entry names, when they agree.
 * - `DomainValidationOptions`: the declared entries in declared order, each
 *   matched to AWS's entry for its `DomainName` (DNS names compare without
 *   case) and carrying that entry's `ValidationDomain` only where declared.
 *   ACM refuses a request naming a domain the certificate does not hold, so
 *   a declared entry AWS does not list means the list is not populated yet
 *   (it fills in after `RequestCertificate` returns): the key is left out.
 */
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
      // A declared ValidationDomain the entry does not carry yet is not
      // comparable, like a domain not listed yet: the key is left out.
      if (hasOwnKey(want, 'ValidationDomain') && typeof found.ValidationDomain !== 'string') {
        return out;
      }
      if (hasOwnKey(want, 'ValidationDomain') && typeof found.ValidationDomain === 'string') {
        // Compared without case, as DomainName is: the declared spelling of
        // the same name is kept.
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
 * go-to-k/cdkd#8510: `baseline` completed at `ValidationMethod` /
 * `DomainValidationOptions` with the template's value where the baseline
 * lacks the key, the template declares a usable value, and the readback
 * (`aws`) holds one. A baseline captured before the read returned them lacks
 * both, and so does one captured while AWS had not yet listed the
 * certificate's validation entries; drift compares no top-level key the
 * baseline lacks. Both are fixed at request time (no ACM call changes either),
 * so the declared value is what the certificate was requested with.
 *
 * The other way round, a key the readback lacks leaves the baseline too: the
 * read leaves one out only where it cannot compare it (the template does not
 * declare it usably, or ACM has not listed every declared domain yet), so a
 * baseline holding it (the template itself, on a record with no capture) is
 * not reported as a removal.
 *
 * Each `DomainValidationOptions` entry's `HostedZoneId` leaves the baseline:
 * `DescribeCertificate` never returns it, so the read cannot compare it. It is
 * stripped here rather than declared drift-unknown, because a declared
 * unknown nested write-only member is what `drift --revert` fills in from the
 * template and announces, and ACM's update never sends the list. Returns
 * `baseline` by identity when nothing applies; never mutates it.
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

/** `bag` with no `HostedZoneId` in its `DomainValidationOptions` entries; identity when none holds one. */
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

/** `ACMCertificateProvider.canonicalizeDriftPair`: the baseline completed and stripped, the readback as read. */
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

/**
 * Adopt an existing certificate into cdkd state.
 *
 * Lookup order:
 *  1. `--resource` override (must be an ARN — ACM has no other unique id).
 */
export async function importImpl(
  this: ACMCertificateProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    const arn = input.knownPhysicalId;
    if (!arn.startsWith('arn:')) {
      // Names the `--resource` flag, so the logical id and the supplied id
      // are shown only when plain (go-to-k/cdkd#4273): inside cdkd's own
      // `'...'`, a `'` in the id closed the quote and the rest ran when pasted.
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

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so
  // that tag never exists on a real resource and the walk could not match
  // (issue #1134). Auto-mode import resolves ids from CloudFormation's
  // DescribeStackResources or the template's physical-name property; a
  // certificate reaching here needs an explicit `--resource` override.
  return null;
}
