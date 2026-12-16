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
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';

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
 * as empty as no secret at all), or an `authenticate-oidc` action with no
 * readable `AuthenticateOidcConfig` at all.
 */
export function oidcWithoutSecret(action: unknown): boolean {
  if (!isBag(action)) return false;
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc)) {
    const type = action['Type'];
    return typeof type === 'string' && type.toLowerCase() === 'authenticate-oidc';
  }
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
      safeMsg`${logicalId}: an authenticate-oidc action would be sent without its client secret, and cdkd cannot prove AWS Emulator still holds it (cdkd records no read of it, and the emulator accepts such a write and leaves the secret empty), so nothing was changed. Deploy the stack from a template whose action declares the ClientSecret and differs from the recorded one, so the deploy sends it; or run ${cdkdRemedy('cdkd drift', '--accept')} to keep the ${noun} as it is.`,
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

/** The bag with its actions' OIDC secret taken out under `key`; identity when none. */
function withoutBagOidcSecret(bag: unknown, key: string): unknown {
  if (!isBag(bag)) return bag;
  const actions = bag[key];
  if (!Array.isArray(actions)) return bag;
  const stripped = actions.map((a) => withoutOidcClientSecret(a));
  return stripped.every((a, i) => a === actions[i]) ? bag : { ...bag, [key]: stripped };
}

/**
 * The record with its recorded actions' OIDC secret taken out; identity when
 * none. `observedProperties` always: no AWS read holds it. `properties` only
 * for a DISPLAY (`forDisplay`) on AWS Emulator, where an older `cdkd import`
 * may have recorded the emulator's read-back there. It cannot be told from
 * the template's declared secret, which state keeps as the previous side of
 * the next diff and which a revert or a rollback sends, so it is never
 * stripped from state that is written back or sent.
 */
function withoutRecordOidcSecret(record: unknown, forDisplay: boolean): unknown {
  if (!isBag(record) || typeof record['resourceType'] !== 'string') return record;
  const key = RECORDED_ACTION_KEYS[record['resourceType']];
  if (key === undefined) return record;
  const observed = withoutBagOidcSecret(record['observedProperties'], key);
  const properties =
    forDisplay && awsEndpointOverrideActive()
      ? withoutBagOidcSecret(record['properties'], key)
      : record['properties'];
  if (observed === record['observedProperties'] && properties === record['properties'])
    return record;
  return {
    ...record,
    ...(observed !== record['observedProperties'] && { observedProperties: observed }),
    ...(properties !== record['properties'] && { properties }),
  };
}

/** A list of `{ state: <record> }` entries (orphans, superseded records) with each record stripped. */
function withoutListedOidcSecrets(list: unknown, forDisplay: boolean): unknown {
  if (!Array.isArray(list)) return list;
  const out = list.map((entry) => {
    if (!isBag(entry)) return entry;
    const record = withoutRecordOidcSecret(entry['state'], forDisplay);
    return record === entry['state'] ? entry : { ...entry, state: record };
  });
  return out.every((e, i) => e === list[i]) ? list : out;
}

/**
 * go-to-k/cdkd#8399: a stack state with the OIDC `ClientSecret` taken out of
 * the `observedProperties` an older cdkd captured on AWS Emulator, whose read
 * returned it: in `resources`, and in the records `orphans` and
 * `supersededResources` keep. A reader that may write the state back
 * (`drift --accept`, `drift --revert`) applies this on load, so the old
 * plaintext is neither carried forward nor resent as a revert's desired
 * value. `forDisplay` (`state show`) also takes it out of `properties` on
 * AWS Emulator (see {@link withoutRecordOidcSecret}). Identity when nothing
 * applies; a malformed record is left for the caller's own repair or refusal.
 */
export function withoutRecordedOidcSecrets<S extends object>(
  state: S,
  options: { forDisplay?: boolean } = {}
): S {
  const forDisplay = options.forDisplay === true;
  const bag = state as Bag;
  let out: Bag | undefined;
  const resources = bag['resources'];
  if (isBag(resources)) {
    let stripped: Bag | undefined;
    for (const [logicalId, record] of Object.entries(resources)) {
      const next = withoutRecordOidcSecret(record, forDisplay);
      if (next === record) continue;
      stripped ??= { ...resources };
      stripped[logicalId] = next;
    }
    if (stripped !== undefined) out = { ...bag, resources: stripped };
  }
  for (const listKey of ['orphans', 'supersededResources']) {
    const next = withoutListedOidcSecrets(bag[listKey], forDisplay);
    if (next !== bag[listKey]) out = { ...(out ?? bag), [listKey]: next };
  }
  return (out ?? state) as S;
}
