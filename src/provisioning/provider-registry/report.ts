import {
  containsIntrinsic,
  findAcceptedSdkUnwired,
  findActionableSdkUnwired,
  findRoutableUnrecognizedProperties,
  findSdkUnwiredProperties,
  findUnrecognizedProperties,
  findValueRoutedProperties,
  getPropertyCoverage,
  unsupportedPropertyIssueUrl,
} from '../property-coverage.js';
import { findSdkUnmodelledNestedProperties } from '../sdk-unmodelled-nested-paths.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isCfnIgnoredProperty } from '../cfn-ignored-registry.js';
import { CFN_IGNORED_UNDECLARED_TYPES } from '../undeclared-properties-measured.js';
import {
  CC_BROKEN_REASON,
  STICKY_CC_MIGRATION_EXEMPT,
  type AutoRouteHit,
  type ProviderRegistry,
} from '../provider-registry.js';

export function reportSdkUnwiredDecisions(
  this: ProviderRegistry,
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    previousProperties?: Record<string, unknown> | undefined;
  }>
): void {
  for (const {
    logicalId,
    resourceType,
    properties,
    provisionedBy,
    previousProperties,
  } of resources) {
    const drops = findSdkUnwiredProperties(resourceType, properties);
    const unrecognizedRoute = findRoutableUnrecognizedProperties(
      resourceType,
      properties,
      this.allowedUnsupportedProperties,
      previousProperties
    );

    // A sticky cc-api record or any un-allowed unwired property sends the whole bag via CC, so
    // nothing is left unwritten.
    const stickyCc = provisionedBy === 'cc-api' && !STICKY_CC_MIGRATION_EXEMPT.has(resourceType);
    const overridden = stickyCc
      ? []
      : findAcceptedSdkUnwired(
          resourceType,
          properties,
          this.allowedUnsupportedProperties,
          previousProperties
        );
    const autoRoutedDrops = drops
      .map(({ property }) => property)
      .filter((property) => !this.allowedUnsupportedProperties.has(`${resourceType}:${property}`));
    const valueRoutes = findValueRoutedProperties(resourceType, properties, previousProperties).map(
      (v) => ({
        ...v,
        allowed: this.allowedUnsupportedProperties.has(`${resourceType}:${v.property}`),
      })
    );
    const valueRouted = valueRoutes.filter((v) => !v.allowed);
    const autoRouted = [
      ...new Set([...autoRoutedDrops, ...unrecognizedRoute, ...valueRouted.map((v) => v.property)]),
    ].sort((a, b) => a.localeCompare(b));

    const heldOnCc =
      provisionedBy === 'cc-api' &&
      findSdkUnmodelledNestedProperties(resourceType, previousProperties).length > 0;
    if (autoRouted.length > 0) {
      const unroutable = this.ccRouteUnavailableReason(resourceType);
      if (unroutable !== undefined) {
        throw new Error(
          safeMsg`${logicalId}: ` +
            this.buildUnroutableSdkUnwiredMessage(
              resourceType,
              [...drops, ...valueRouted].filter((d) => autoRouted.includes(d.property)),
              unroutable
            )
        );
      }
      const unwiredList = [...autoRoutedDrops, ...unrecognizedRoute]
        .sort((a, b) => a.localeCompare(b))
        .join(', ');
      const reasons = [
        ...(unwiredList === ''
          ? []
          : [safeMsg`cdkd's SDK Provider does not yet wire ${unwiredList}`]),
        ...valueRouted.map((v) => safeMsg`${v.property}: ${v.rationale}`),
      ].join('; ');
      const overrideHint = autoRouted.map((p) => `${resourceType}:${p}`).join(',');
      const unrecognizedNote =
        unrecognizedRoute.length === 0
          ? ''
          : ` ${unrecognizedRoute.join(', ')} ${unrecognizedRoute.length === 1 ? 'is' : 'are'} ` +
            `not in cdkd's CFn schema snapshot: Cloud Control applies a property AWS ` +
            `published since, and rejects a misspelled one as CloudFormation does.`;
      const message =
        `${logicalId} (${resourceType}): routing via Cloud Control API ` +
        `(${reasons} — CC API will ` +
        `forward the full property map.${unrecognizedNote}` +
        (heldOnCc ? ')' : ` Override via --prefer-sdk-route ${overrideHint}.)`);
      if (provisionedBy === 'cc-api') {
        this.logger.debug(message);
      } else {
        this.logger.info(message);
      }
    }

    const keptOnSdk = stickyCc || autoRouted.length > 0 ? [] : valueRoutes.filter((v) => v.allowed);
    if (keptOnSdk.length > 0 && heldOnCc) {
      const list = keptOnSdk.map((v) => v.property).join(', ');
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): --prefer-sdk-route had no effect for ${list} on an in-place update — ` +
          `Cloud Control already sent a part of this resource that cdkd's SDK provider cannot send, ` +
          `so Cloud Control keeps updating it. A replacement in this deploy goes to the SDK ` +
          `provider, without that part. To return the resource in place, first deploy a template ` +
          `that no longer declares that part.`
      );
    } else if (keptOnSdk.length > 0) {
      const reasonList = keptOnSdk.map((v) => safeMsg`${v.property}: ${v.rationale}`).join('; ');
      const keys = keptOnSdk.map((v) => safeMsg`${resourceType}:${v.property}`).join(',');
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): --prefer-sdk-route keeps this resource on its SDK ` +
          `provider, which cannot send part of it as declared. ` +
          safeMsg`${reasonList}. Drop ${keys} from --prefer-sdk-route to route it via Cloud Control ` +
          `API, which sends it.`
      );
    }

    const named = drops
      .map(({ property }) => property)
      .filter((property) => this.allowedUnsupportedProperties.has(`${resourceType}:${property}`));
    if (named.length > 0 && (stickyCc || autoRouted.length > 0)) {
      const list = named.join(', ');
      const isAre = named.length === 1 ? 'is' : 'are';
      const [cause, remedy] = stickyCc
        ? [
            `this resource's state record already routes it to Cloud Control ` +
              `(provisionedBy: cc-api), which is decided before any property is consulted`,
            // Prescribe no recreate command here: it is refused or needs extra flags in many
            // cases, and it is destructive.
            `Returning this resource to the SDK provider is a destroy-and-recreate, not a ` +
              `flag change — see https://cdkd.dev/cli-deploy-safety/. Widening ` +
              `--prefer-sdk-route alone cannot do it.`,
          ]
        : [
            `${autoRouted.join(', ')} ${autoRouted.length === 1 ? 'is' : 'are'} not covered ` +
              `by it, and one uncovered property routes the whole RESOURCE to Cloud Control`,
            `To keep the resource on its SDK provider, add ` +
              `${autoRouted.map((p) => `${resourceType}:${p}`).join(',')} to --prefer-sdk-route as well.`,
          ];
      this.logger.warn(
        `${logicalId} (${resourceType}): --prefer-sdk-route had no effect for ${list} — ` +
          `${cause}. Cloud Control forwards the full property map, so ${list} ${isAre} ` +
          `written to AWS after all. ${remedy}`
      );
    }
    if (overridden.length > 0) {
      // Prescribe no command for create-only drops: --recreate-via-cc-api is refused while the
      // override is set.
      const createOnly = getPropertyCoverage(resourceType)?.createOnlyDrops;
      const unroutable = this.ccRouteUnavailableReason(resourceType);
      const reroutable =
        unroutable === undefined ? overridden.filter((p) => createOnly?.has(p) !== true) : [];
      const needsRecreate =
        unroutable === undefined ? overridden.filter((p) => createOnly?.has(p) === true) : [];
      const remedies: string[] = [];
      if (unroutable !== undefined) {
        remedies.push(
          `This type cannot be routed via Cloud Control API (${unroutable}), so ` +
            `removing the override makes the deploy refuse at pre-flight instead of ` +
            `rerouting; cdkd has no route that applies ` +
            `${overridden.length === 1 ? 'it' : 'them'} to this type.`
        );
      }
      if (reroutable.length > 0) {
        remedies.push(
          `Remove the override for ${reroutable.join(', ')} to route this ` +
            `resource via Cloud Control API instead.`
        );
      }
      if (needsRecreate.length > 0) {
        const one = needsRecreate.length === 1;
        remedies.push(
          `${needsRecreate.join(', ')} ${one ? 'is' : 'are'} create-only, so ` +
            `removing the override does not apply ${one ? 'it' : 'them'} in place ` +
            `-- a create-only property can only be applied by recreating the ` +
            `resource. Where cdkd created the resource without ${one ? 'it' : 'them'}, ` +
            `a deploy without the override refuses unless something else already ` +
            `forces a replacement or the recreate is opted into.`
        );
      }
      this.logger.warn(
        `${logicalId} (${resourceType}): ${overridden.join(', ')} will be ` +
          `left unwritten (--prefer-sdk-route override ` +
          `accepted). ${remedies.join(' ')}`
      );
    }

    this.reportUnrecognizedProperties(logicalId, resourceType, properties, {
      provisionedBy,
      autoRouted: autoRouted.length > 0,
      previousProperties,
    });
  }
}

/**
 * Runs on RAW pre-flight properties while routing sees resolved ones, so intrinsic values are
 * undecided.
 */
export function reportUnrecognizedProperties(
  this: ProviderRegistry,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  route: {
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    autoRouted: boolean;
    previousProperties?: Record<string, unknown> | undefined;
  }
): void {
  const stickyCc =
    route.provisionedBy === 'cc-api' && !STICKY_CC_MIGRATION_EXEMPT.has(resourceType);
  if (stickyCc || route.autoRouted) return;

  const unrecognized = findUnrecognizedProperties(resourceType, properties).filter(
    (property) => !this.allowedUnsupportedProperties.has(`${resourceType}:${property}`)
  );
  if (unrecognized.length === 0) return;

  const coverage = getPropertyCoverage(resourceType);
  const unroutable =
    this.ccRouteUnavailableReason(resourceType) ??
    (STICKY_CC_MIGRATION_EXEMPT.get(resourceType)?.mode === 'cc-broken'
      ? CC_BROKEN_REASON
      : coverage?.ccRouteUnavailable === true
        ? "the type's SDK provider opts out of the Cloud Control fallback (disableCcApiFallback)"
        : undefined);
  const readOnly = unrecognized.filter((p) => coverage?.readOnly.has(p) === true);
  const ignored = unrecognized.filter(
    (p) => coverage?.readOnly.has(p) !== true && isCfnIgnoredProperty(resourceType, p)
  );
  const notReadOnly = unrecognized.filter(
    (p) => coverage?.readOnly.has(p) !== true && !ignored.includes(p)
  );
  const undecided =
    unroutable === undefined
      ? notReadOnly.filter(
          (p) =>
            containsIntrinsic(properties?.[p]) &&
            route.previousProperties != null &&
            typeof route.previousProperties === 'object' &&
            Object.hasOwn(route.previousProperties, p)
        )
      : [];
  const rest = notReadOnly.filter((p) => !undecided.includes(p));
  const sentences: string[] = [];
  const isAre = (names: string[]) => (names.length === 1 ? 'is' : 'are');
  if (readOnly.length > 0) {
    sentences.push(
      `${readOnly.join(', ')} ${isAre(readOnly)} read-only — an attribute AWS computes, ` +
        `which no engine sets (CloudFormation ignores it too); remove it.`
    );
  }
  if (ignored.length > 0) {
    sentences.push(
      `${ignored.join(', ')} ${isAre(ignored)} in neither cdkd's CFn schema snapshot nor ` +
        `this type's live CloudFormation registry schema. CloudFormation ignores such a key on ` +
        `this type (Cloud Control would refuse it), so this resource stays on its SDK provider, ` +
        `which does not send ${ignored.length === 1 ? 'it' : 'them'}; remove ` +
        `${ignored.length === 1 ? 'it' : 'them'}.`
    );
  }
  if (rest.length > 0 && unroutable !== undefined) {
    sentences.push(
      `${rest.join(', ')} ${isAre(rest)} not in cdkd's CFn schema snapshot, and this type ` +
        `cannot be routed via Cloud Control API (${unroutable}), so cdkd has no route that ` +
        `applies ${rest.length === 1 ? 'it' : 'them'}. If it is a property AWS published ` +
        `since the snapshot, please report it: ` +
        `${unsupportedPropertyIssueUrl(resourceType, rest[0]!)}.`
    );
  } else if (rest.length > 0) {
    sentences.push(
      `${rest.join(', ')} ${isAre(rest)} not in cdkd's CFn schema snapshot and unchanged ` +
        `since this resource was deployed on the SDK route, so it stays there and cdkd ` +
        `does not send ${rest.length === 1 ? 'it' : 'them'}. ` +
        (CFN_IGNORED_UNDECLARED_TYPES.has(resourceType)
          ? `Changing ${rest.length === 1 ? 'it' : 'one'} re-checks the type's live ` +
            `CloudFormation registry schema: a property AWS published since the snapshot ` +
            `routes the resource via Cloud Control API, and any other key stays here, as ` +
            `CloudFormation ignores it on this type.`
          : `Changing ${rest.length === 1 ? 'it' : 'one'} routes the resource via Cloud Control ` +
            `API, which applies a property AWS published since the snapshot and rejects a ` +
            `misspelled one, as CloudFormation does.`)
    );
  }
  if (undecided.length > 0) {
    sentences.push(
      `${undecided.join(', ')} ${isAre(undecided)} not in cdkd's CFn schema snapshot and ` +
        `${undecided.length === 1 ? 'its value holds' : 'their values hold'} an intrinsic, ` +
        `so the route is decided once it resolves: a value unchanged since the SDK-route ` +
        `deploy stays there and is not sent, and a changed one routes via Cloud Control API.`
    );
  }
  if (sentences.length === 0) return;
  const overrideHint = unrecognized.map((p) => `${resourceType}:${p}`).join(',');
  this.logger.warn(
    `${logicalId} (${resourceType}): ${unrecognized.length === 1 ? 'a property' : 'properties'} ` +
      `${readOnly.length + ignored.length + rest.length > 0 ? 'will NOT' : 'may not'} reach AWS — the deploy ` +
      `will still report success. ${sentences.join(' ')} ` +
      `If the drop is intended — an addPropertyOverride escape hatch — silence this via ` +
      `--prefer-sdk-route ${overrideHint}.`
  );
}

export function findAutoRouteHits(
  this: ProviderRegistry,
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
    previousProperties?: Record<string, unknown> | undefined;
  }>
): AutoRouteHit[] {
  const hits: AutoRouteHit[] = [];
  for (const { logicalId, resourceType, properties, previousProperties } of resources) {
    const actionable = findActionableSdkUnwired(
      resourceType,
      properties,
      this.allowedUnsupportedProperties,
      previousProperties
    );
    if (actionable.length === 0) continue;
    hits.push({
      logicalId,
      resourceType,
      properties: actionable.map((d) => d.property),
    });
  }
  return hits;
}
