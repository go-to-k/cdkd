/**
 * AWS never returns the OIDC ClientSecret; AWS Emulator does, and accepts an action without it,
 * leaving it empty.
 */
import { markNonRetryable } from '../../../deployment/retryable-errors/marks.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';

type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => v !== null && typeof v === 'object' && !Array.isArray(v);

export function withoutOidcClientSecret<T>(action: T): T {
  if (!isBag(action)) return action;
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc) || !('ClientSecret' in oidc)) return action;
  const { ClientSecret: _secret, ...rest } = oidc;
  return { ...action, AuthenticateOidcConfig: rest };
}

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
 * AWS refuses an update whose OIDC action names neither secret member. CloudFormation keeps the
 * stored secret there, and AWS refuses the flag where it stores none.
 */
export function keepingStoredOidcSecret<T>(action: T): T {
  if (!isBag(action)) return action;
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc)) return action;
  if (oidc['ClientSecret'] !== undefined || oidc['UseExistingClientSecret'] !== undefined) {
    return action;
  }
  return { ...action, AuthenticateOidcConfig: { ...oidc, UseExistingClientSecret: true } };
}

/**
 * Whether the secret AWS holds now is the one `action` goes with. A rollback or revert that kept
 * another client's would report success and break sign-in; sent as it is, AWS refuses it.
 * An update that changed the client but set no secret left the one from before.
 */
export function storedOidcSecretIsFor(
  action: unknown,
  previousActions: unknown,
  previousIsRead: boolean
): boolean {
  const wanted = isBag(action) ? action['AuthenticateOidcConfig'] : undefined;
  if (!isBag(wanted) || !Array.isArray(previousActions)) return false;
  return previousActions.some((previous) => {
    const held = isBag(previous) ? previous['AuthenticateOidcConfig'] : undefined;
    return (
      isBag(held) &&
      held['ClientSecret'] === undefined &&
      (!previousIsRead ||
        (held['Issuer'] === wanted['Issuer'] && held['ClientId'] === wanted['ClientId']))
    );
  });
}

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

const RECORDED_ACTION_KEYS: Readonly<Record<string, string>> = {
  'AWS::ElasticLoadBalancingV2::Listener': 'DefaultActions',
  'AWS::ElasticLoadBalancingV2::ListenerRule': 'Actions',
};

function withoutBagOidcSecret(bag: unknown, key: string): unknown {
  if (!isBag(bag)) return bag;
  const actions = bag[key];
  if (!Array.isArray(actions)) return bag;
  const stripped = actions.map((a) => withoutOidcClientSecret(a));
  return stripped.every((a, i) => a === actions[i]) ? bag : { ...bag, [key]: stripped };
}

function withoutRecordOidcSecret(record: unknown): unknown {
  if (!isBag(record) || typeof record['resourceType'] !== 'string') return record;
  const key = RECORDED_ACTION_KEYS[record['resourceType']];
  if (key === undefined) return record;
  const observed = withoutBagOidcSecret(record['observedProperties'], key);
  return observed === record['observedProperties']
    ? record
    : { ...record, observedProperties: observed };
}

function withoutListedOidcSecrets(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  const out = list.map((entry) => {
    if (!isBag(entry)) return entry;
    const record = withoutRecordOidcSecret(entry['state']);
    return record === entry['state'] ? entry : { ...entry, state: record };
  });
  return out.every((e, i) => e === list[i]) ? list : out;
}

export function withoutRecordedOidcSecrets<S extends object>(state: S): S {
  const bag = state as Bag;
  let out: Bag | undefined;
  const resources = bag['resources'];
  if (isBag(resources)) {
    let stripped: Bag | undefined;
    for (const [logicalId, record] of Object.entries(resources)) {
      const next = withoutRecordOidcSecret(record);
      if (next === record) continue;
      stripped ??= { ...resources };
      stripped[logicalId] = next;
    }
    if (stripped !== undefined) out = { ...bag, resources: stripped };
  }
  for (const listKey of ['orphans', 'supersededResources']) {
    const next = withoutListedOidcSecrets(bag[listKey]);
    if (next !== bag[listKey]) out = { ...(out ?? bag), [listKey]: next };
  }
  return (out ?? state) as S;
}
