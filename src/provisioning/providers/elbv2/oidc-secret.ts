/**
 * The write-only OIDC client secret of an ELBv2 `authenticate-oidc` action,
 * for both types that hold one (go-to-k/cdkd#8391, go-to-k/cdkd#8399): an
 * `AWS::ElasticLoadBalancingV2::Listener`'s `DefaultActions` and an
 * `AWS::ElasticLoadBalancingV2::ListenerRule`'s `Actions`. The schema
 * declares each `AuthenticateOidcConfig.ClientSecret` write-only and AWS
 * never returns it, but AWS Emulator's `DescribeListeners` and
 * `DescribeRules` do (1.0.1237), and the emulator accepts an action without
 * one, with `UseExistingClientSecret` or not, leaving the secret EMPTY.
 */
import { markNonRetryable } from '../../../deployment/retryable-errors/marks.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';

type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The action without its OIDC `ClientSecret`, for a read-back: it keeps the
 * secret out of state and out of a revert's desired bag, as on AWS. Any other
 * action is returned as it is.
 */
export function withoutOidcClientSecret<T>(action: T): T {
  if (!isBag(action)) return action;
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc) || !('ClientSecret' in oidc)) return action;
  const { ClientSecret: _secret, ...rest } = oidc;
  return { ...action, AuthenticateOidcConfig: rest };
}

/**
 * The action as a comparison side holds it: the OIDC `ClientSecret` and the
 * send-only `UseExistingClientSecret` left out, so a baseline that recorded
 * either (a template, or a read-back captured before the strip) compares
 * equal to a read-back. Any other action is returned as it is.
 */
export function withoutOidcSecretMembers<T>(action: T): T {
  if (!isBag(action)) return action;
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc) || !('ClientSecret' in oidc || 'UseExistingClientSecret' in oidc)) {
    return action;
  }
  const { ClientSecret: _secret, UseExistingClientSecret: _existing, ...rest } = oidc;
  return { ...action, AuthenticateOidcConfig: rest };
}

/**
 * Whether the action is `authenticate-oidc` without a `ClientSecret` to send:
 * absent, not a string, or empty / whitespace only (which leaves the secret
 * as empty as no secret at all).
 */
export function oidcWithoutSecret(action: unknown): boolean {
  if (!isBag(action)) return false;
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc)) return false;
  const secret = oidc['ClientSecret'];
  return typeof secret !== 'string' || secret.trim() === '';
}

/**
 * Refuses (non-retryable), before any write, a state-borne create or update
 * (a rollback replay, `drift --revert`) on AWS Emulator that would send an
 * `authenticate-oidc` action without its `ClientSecret`: no read returns the
 * secret, and the emulator accepts the call while leaving the secret empty,
 * so cdkd cannot prove the write keeps it (`specs/tla/rule-revert`). `noun`
 * names the resource in the advice (`rule`, `listener`); a non-list
 * `actions` sends nothing to refuse.
 */
export function refuseSecretlessOidc(
  resourceType: string,
  noun: string,
  logicalId: string,
  physicalId: string,
  actions: unknown
): void {
  if (!Array.isArray(actions) || !actions.some(oidcWithoutSecret)) return;
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${logicalId}: an authenticate-oidc action would be sent without its client secret, and cdkd cannot prove AWS Emulator still holds it (no read returns it, and the emulator accepts the update and leaves the secret empty), so nothing was changed. Deploy the stack from a template whose action declares the ClientSecret and differs from the recorded one, so the deploy sends it; or run ${cdkdRemedy('cdkd drift', '--accept')} to keep the ${noun} as it is.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

/** Where each type's recorded actions live. */
const RECORDED_ACTION_KEYS: Readonly<Record<string, string>> = {
  'AWS::ElasticLoadBalancingV2::Listener': 'DefaultActions',
  'AWS::ElasticLoadBalancingV2::ListenerRule': 'Actions',
};

/**
 * go-to-k/cdkd#8399: a state record with the OIDC `ClientSecret` taken out of
 * the `observedProperties` an older cdkd captured on AWS Emulator, whose read
 * returned it. `properties` (the template intent) is left as it is. A reader
 * that may write the record back (`drift --accept`, `drift --revert`) or show
 * it applies this on load, so the old plaintext is neither carried forward
 * nor resent as a revert's desired value. Identity when nothing applies.
 */
export function withoutRecordedOidcSecrets<
  S extends { resources: Record<string, { resourceType: string; observedProperties?: Bag }> },
>(state: S): S {
  // A malformed record (no resources map, a null entry or bag) is left for
  // the caller's own repair or refusal.
  if (!isBag(state.resources)) return state;
  let resources: Record<string, S['resources'][string]> | undefined;
  for (const [logicalId, record] of Object.entries(state.resources)) {
    if (!isBag(record) || !isBag(record.observedProperties)) continue;
    const key = RECORDED_ACTION_KEYS[record.resourceType];
    const actions = key === undefined ? undefined : record.observedProperties[key];
    if (!Array.isArray(actions)) continue;
    const stripped = actions.map((a) => withoutOidcClientSecret(a));
    if (stripped.every((a, i) => a === actions[i])) continue;
    resources ??= { ...state.resources } as Record<string, S['resources'][string]>;
    resources[logicalId] = {
      ...record,
      observedProperties: { ...record.observedProperties, [key!]: stripped },
    } as S['resources'][string];
  }
  return resources === undefined ? state : { ...state, resources };
}
