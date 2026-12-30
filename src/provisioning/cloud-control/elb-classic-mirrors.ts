/**
 * A Classic ELB names every attached policy in `Listeners[].PolicyNames`, lists a cookie policy of
 * `Policies` under its own key, and adds its default SSL policy for a listener with TLS.
 */
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { observedMaskedLeavesOf } from '../../deployment/secret-redaction/off-template-echo.js';
import { hasOwnKey } from '../../utils/own-keys.js';
import {
  arrayOf,
  CLASSIC_ELB_RESOURCE_TYPE,
  definedPolicyNames,
  isObject,
  policyName,
} from './elb-classic-held-before.js';
import {
  desiredAttachments,
  isDefaultSslPolicy,
  portKey,
  spellingOf,
  STICKINESS_ATTRIBUTE,
} from './elb-classic-policy-detach.js';

type Bag = Record<string, unknown>;
type Coordinate = (string | number)[];

const SSL_TYPE = 'SSLNegotiationPolicyType';
const COOKIE_TYPES = new Set(Object.values(STICKINESS_ATTRIBUTE).map(([, type]) => type));

/** Other predefined policies are named like their reference too, but only a user attaches them. */
const isElbDefault = (entry: unknown): boolean =>
  isDefaultSslPolicy(entry) && policyName(entry) === 'ELBSecurityPolicy-2016-08';

export const CLASSIC_ELB_MIRROR_KEYS: readonly string[] = [
  'Listeners',
  'Policies',
  ...Object.keys(STICKINESS_ATTRIBUTE),
];

export interface MirrorSides {
  declared: Bag;
  /** The properties each write started from; none for a comparison without a write. */
  sentFrom: readonly Bag[];
  /** The baseline to bring up to date with what the writes did. */
  earlier: Bag;
  read: Bag;
}

const namesOf = (list: unknown): string[] =>
  arrayOf(list).filter((name): name is string => typeof name === 'string' && name !== '');

const listenerAt = (bag: Bag, port: string): Bag | undefined => {
  const found = arrayOf(bag['Listeners'])
    .filter(isObject)
    .filter((entry) => portKey(entry['LoadBalancerPort']) === port);
  return found.length === 1 ? found[0] : undefined;
};

const isSecure = (listener: Bag | undefined): boolean =>
  ['HTTPS', 'SSL'].includes(String(listener?.['Protocol']).toUpperCase());

function typesIn(bags: readonly Bag[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const bag of bags) {
    for (const [key, [, type]] of Object.entries(STICKINESS_ATTRIBUTE)) {
      for (const entry of arrayOf(bag[key])) {
        const name = policyName(entry);
        if (name !== undefined) out.set(name, type);
      }
    }
    for (const entry of arrayOf(bag['Policies'])) {
      const name = policyName(entry);
      if (name !== undefined) out.set(name, String((entry as Bag)['PolicyType']));
    }
  }
  return out;
}

const isSecretText = (value: unknown): boolean =>
  mentionsMask(value) || valueMentionsDynamicReference(value);

/** Cloud Control reads both port lists of a policy as `[]`, and no cookie policy here. */
const isOfTemplate = (entry: unknown): boolean =>
  isObject(entry) &&
  (COOKIE_TYPES.has(String(entry['PolicyType'])) ||
    ['InstancePorts', 'LoadBalancerPorts'].some(
      (key) => !Array.isArray(entry[key]) || (entry[key] as unknown[]).length > 0
    ));

function settledListeners({ declared, sentFrom, earlier, read }: MirrorSides): unknown[] {
  const wantedBy = desiredAttachments(declared).listener;
  const before = sentFrom.map((bag) => desiredAttachments(bag).listener);
  const types = typesIn([read, earlier, ...sentFrom, declared]);
  const isSsl = (name: string): boolean => types.get(name) === SSL_TYPE;
  const inBaseline = definedPolicyNames([earlier]);
  const inAws = definedPolicyNames([read]);
  const inTemplate = definedPolicyNames([declared]);
  // A masked name can be any of them.
  const isRead = Array.isArray(read['Policies']) && ![...inBaseline].some(mentionsMask);
  const defaults = new Set(
    arrayOf(read['Policies'])
      .filter(isElbDefault)
      .map(policyName)
      .filter((name) => name !== undefined && !inTemplate.has(name))
  );
  const isTemplate = arrayOf(earlier['Policies']).some(isOfTemplate);
  return arrayOf(earlier['Listeners']).map((entry) => {
    const port = isObject(entry) ? portKey(entry['LoadBalancerPort']) : undefined;
    const live = port === undefined ? undefined : listenerAt(read, port);
    if (!isObject(entry) || port === undefined || live === undefined) return entry;
    const wanted = wantedBy.get(port) ?? new Set<string>();
    const held = namesOf(live['PolicyNames']);
    // `--revert` sends this bag, so an unresolved reference must not become a name there.
    const isCompared = sentFrom.length === 0 && entry['PolicyNames'] !== undefined;
    if (isCompared && [...wanted].some(isSecretText)) return entry;
    const fromTemplate = isTemplate || entry['PolicyNames'] === undefined;
    const was = namesOf(entry['PolicyNames']);
    if (was.some(mentionsMask)) return entry;
    let isStale = false;
    const out = was.filter((name) => {
      if (wanted.has(name)) return true;
      if (before.some((ports) => ports.get(port)?.has(name) === true)) return false;
      // Where the template defines the policy, AWS holds what it says.
      if (inTemplate.has(name) && !held.includes(name)) return false;
      // ELB attaches no policy it does not have: an earlier cdkd left the name of one removed.
      const exists = fromTemplate || !isRead || inBaseline.has(name) || inAws.has(name);
      isStale ||= !exists;
      return exists;
    });
    for (const name of wanted) {
      if (out.includes(name)) continue;
      const isSent = before.some((ports) => ports.get(port)?.has(name) !== true);
      if (!isSent && !held.includes(name) && !fromTemplate && !isStale) continue;
      // ELB takes one policy of each type per listener.
      const replaced = out.findIndex(
        (other) => !wanted.has(other) && types.has(name) && types.get(other) === types.get(name)
      );
      if (replaced >= 0) out.splice(replaced, 1);
      out.push(name);
    }
    // A listener with TLS always has one, so ELB attaches its default where cdkd attaches none.
    if (isSecure(live) && !out.some(isSsl)) {
      out.push(...held.filter((name) => defaults.has(name)));
    }
    const isSame = (list: readonly string[]): boolean =>
      list.length === out.length && out.every((name) => list.includes(name));
    if (isSame(was)) {
      return entry['PolicyNames'] === undefined && Array.isArray(live['PolicyNames'])
        ? { ...entry, PolicyNames: [] }
        : entry;
    }
    return { ...entry, PolicyNames: isSame(held) ? live['PolicyNames'] : out };
  });
}

/** The cookie policies `Policies` declares of one type, as ELB lists them under their own key. */
function cookiePolicies(bag: Bag, key: string): Map<string, Bag> {
  const [attribute, type] = STICKINESS_ATTRIBUTE[key]!;
  const own = new Set(arrayOf(bag[key]).map(policyName));
  const out = new Map<string, Bag>();
  for (const entry of arrayOf(bag['Policies'])) {
    const name = policyName(entry);
    if (name === undefined || own.has(name) || (entry as Bag)['PolicyType'] !== type) continue;
    const value = (
      arrayOf((entry as Bag)['Attributes'])
        .filter(isObject)
        .find((one) => one['Name'] === attribute) as Bag | undefined
    )?.['Value'];
    out.set(name, {
      PolicyName: name,
      ...(value !== undefined && {
        [attribute]: isObject(value) ? value : String(value as string),
      }),
    });
  }
  return out;
}

/** Whether AWS lists a policy of the template's `Policies` under `key`. */
export const listsDeclaredPolicy = (resourceType: string, declared: Bag, key: string): boolean =>
  resourceType === CLASSIC_ELB_RESOURCE_TYPE &&
  hasOwnKey(STICKINESS_ATTRIBUTE, key) &&
  cookiePolicies(declared, key).size > 0;

function settledCookies(
  key: string,
  { declared, sentFrom, earlier, read }: MirrorSides
): unknown[] {
  const [attribute] = STICKINESS_ATTRIBUTE[key]!;
  const own = new Set(arrayOf(declared[key]).map(policyName));
  const wanted = cookiePolicies(declared, key);
  const isTemplate = arrayOf(earlier['Policies']).some(isOfTemplate);
  // Listed here, a policy with a hidden name would show AWS's names.
  if (!hasOwnKey(earlier, key) && [...wanted.keys()].some(isSecretText)) return [];
  const before = sentFrom.map((bag) => cookiePolicies(bag, key));
  const isSame = (a: unknown, b: unknown): boolean =>
    isObject(a) && isObject(b) && String(a[attribute]) === String(b[attribute]);
  const liveOf = (name: string): unknown =>
    arrayOf(read[key]).find((entry) => policyName(entry) === name);
  const out = arrayOf(earlier[key]).filter((entry) => {
    const name = policyName(entry);
    return (
      name === undefined ||
      own.has(name) ||
      wanted.has(name) ||
      !before.some((policies) => policies.has(name))
    );
  });
  for (const [name, entry] of wanted) {
    const live = liveOf(name);
    const isHeld = isSame(live, entry);
    const isSent = before.some((policies) => !isSame(policies.get(name), entry));
    if (!isHeld && !isSent && !isTemplate) continue;
    const at = out.findIndex((one) => policyName(one) === name);
    if (at >= 0 && isSame(out[at], entry)) continue;
    out.splice(at < 0 ? out.length : at, at < 0 ? 0 : 1, isHeld ? live : entry);
  }
  return out;
}

/** With the default SSL policy ELB adds for the first listener with TLS, and as AWS spells them. */
function settledPolicies({ declared, sentFrom, earlier, read }: MirrorSides): unknown[] {
  const live = new Map(arrayOf(read['Policies']).map((entry) => [policyName(entry), entry]));
  const before = arrayOf(earlier['Policies']);
  const isTemplate = before.some(isOfTemplate);
  const list = before.flatMap((entry) => {
    if (!isOfTemplate(entry)) return [entry];
    if (COOKIE_TYPES.has(String((entry as Bag)['PolicyType']))) return [];
    const now = live.get(policyName(entry));
    return [isObject(now) && spellingOf(now) === spellingOf(entry as Bag) ? now : entry];
  });
  const known = definedPolicyNames([{ Policies: list }, declared]);
  const secureIn = (bag: Bag): string =>
    JSON.stringify(
      arrayOf(bag['Listeners'])
        .filter(isObject)
        .filter(isSecure)
        .map((entry) => portKey(entry['LoadBalancerPort']))
        .sort()
    );
  const isMoved = isTemplate || sentFrom.some((bag) => secureIn(bag) !== secureIn(declared));
  // A baseline whose listener names it holds the read of a write that added it.
  const attached = new Set(
    arrayOf(earlier['Listeners']).flatMap((entry) =>
      isObject(entry) ? namesOf(entry['PolicyNames']) : []
    )
  );
  const added = [...live].filter(
    ([name, entry]) =>
      name !== undefined &&
      isElbDefault(entry) &&
      !known.has(name) &&
      (isMoved || attached.has(name))
  );
  return [...list, ...added.map(([, entry]) => entry)];
}

/** The record keeps a reference where a baseline made from its template has the value. */
function withResolved({ declared, sentFrom, earlier }: MirrorSides): Bag {
  const isTemplate = arrayOf(earlier['Policies']).some(isOfTemplate);
  return sentFrom.length === 0 && isTemplate && isSecretText(declared['Policies'])
    ? { ...declared, Policies: earlier['Policies'] }
    : declared;
}

/** A policy attached or detached outside cdkd stays a difference. By identity if nothing moves. */
export function withClassicElbMirrors(resourceType: string, given: MirrorSides): Bag {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return given.earlier;
  const { earlier } = given;
  const sides = { ...given, declared: withResolved(given) };
  let out = earlier;
  const put = (key: string, next: unknown[]): void => {
    const was = arrayOf(earlier[key]);
    if (next.length === was.length && next.every((entry, i) => entry === was[i])) return;
    out = { ...out, [key]: next };
  };
  for (const key of CLASSIC_ELB_MIRROR_KEYS) {
    const isList = Array.isArray(earlier[key]);
    // Without a baseline, only the template's `Policies` lists its cookie policies.
    if (!isList && (hasOwnKey(earlier, key) || !(key in STICKINESS_ATTRIBUTE))) continue;
    if (key === 'Listeners') put(key, settledListeners(sides));
    else if (key === 'Policies') put(key, settledPolicies(sides));
    else put(key, settledCookies(key, sides));
  }
  return out;
}

/** `list` with the entries of `hidden` in place of those named alike. */
function withEntriesOf(list: unknown, hidden: ReadonlyMap<string, unknown>): unknown[] {
  return arrayOf(list).map((entry) => hidden.get(policyName(entry) ?? '') ?? entry);
}

const POLICY_KEYS = CLASSIC_ELB_MIRROR_KEYS.filter((key) => key !== 'Listeners');

/** The entries of `key` with a hidden setting that the template does not declare at `key` itself. */
function hiddenEntries(declared: Bag, bag: Bag, key: string): Map<string, unknown> {
  const own = new Set(arrayOf(declared[key]).map(policyName));
  return new Map(
    arrayOf(bag[key]).flatMap((entry) => {
      const name = policyName(entry);
      return name === undefined || own.has(name) || !isSecretText(entry) ? [] : [[name, entry]];
    })
  );
}

/** AWS shows the value of a hidden setting, and a run that wrote nothing cannot redact it. */
export function withDeclaredSecrets(
  record: { resourceType: string; properties?: Bag },
  baseline: Bag,
  /** Keeps what `recordAttachedPolicies` masked. */
  earlier: Bag = {}
): Bag {
  if (record.resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return baseline;
  const declared = record.properties ?? {};
  const inTemplate = definedPolicyNames([declared]);
  const out = { ...baseline };
  for (const key of POLICY_KEYS.filter((one) => Array.isArray(baseline[one]))) {
    const hidden = hiddenEntries(declared, earlier, key);
    for (const name of inTemplate) hidden.delete(name);
    for (const [name, entry] of key in STICKINESS_ATTRIBUTE ? cookiePolicies(declared, key) : []) {
      if (isSecretText(entry)) hidden.set(name, entry);
    }
    out[key] = withEntriesOf(baseline[key], hidden);
  }
  return out;
}

/** `aws` with a setting the baseline hides as the baseline has it: not compared and not shown. */
export function withHiddenSettings(
  resourceType: string,
  declared: Bag,
  baseline: Bag,
  aws: Bag,
  /** Drift itself hides `observedMaskedLeaves` and names them as not compared. */
  record: { observedMaskedLeaves?: unknown } = {}
): Bag {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return aws;
  const out = { ...aws };
  for (const key of POLICY_KEYS.filter((one) => Array.isArray(aws[one]))) {
    const hidden = hiddenEntries(declared, baseline, key);
    for (const [top, at] of observedMaskedLeavesOf(record) ?? []) {
      if (top === key) hidden.delete(policyName(arrayOf(baseline[key])[Number(at)]) ?? '');
    }
    out[key] = withEntriesOf(aws[key], hidden);
  }
  return out;
}

const withMaskedSetting = (entry: unknown): unknown =>
  Object.fromEntries(
    Object.entries(entry as Bag).map(([key, value]) => {
      if (key === 'Attributes') {
        return [key, arrayOf(value).map((one) => ({ ...(one as Bag), Value: '***' }))];
      }
      return [
        key,
        Object.values(STICKINESS_ATTRIBUTE).some(([one]) => one === key) ? '***' : value,
      ];
    })
  );

/** Where `recordAttachedPolicies` masked a setting: unmarked, a mask is taken for a public text. */
export function maskedCopiesIn(resourceType: string, saved: Bag, before: Bag): Coordinate[] {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return [];
  return POLICY_KEYS.flatMap((key) => {
    const known = new Set(arrayOf(before[key]).map(policyName));
    return arrayOf(saved[key]).flatMap((entry, i): Coordinate[] => {
      if (!isObject(entry) || known.has(policyName(entry))) return [];
      return Object.entries(entry).flatMap(([member, value]): Coordinate[] => {
        if (value === '***') return [[key, i, member]];
        if (member !== 'Attributes') return [];
        return arrayOf(value).flatMap((one, j): Coordinate[] =>
          isObject(one) && one['Value'] === '***' ? [[key, i, member, j, 'Value']] : []
        );
      });
    });
  });
}

/** A name in `Listeners` whose policy `baseline` lists nowhere reads as stale, so it is added. */
export function recordAttachedPolicies(
  resourceType: string,
  baseline: Bag,
  from: Bag,
  record?: Bag,
  isListenerKept = true
): void {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return;
  // Without the key an entry reads as the template's, which attaches its policies again.
  const listeners = arrayOf(baseline['Listeners']).map((entry) => {
    const port = isObject(entry) ? portKey(entry['LoadBalancerPort']) : undefined;
    const names = port === undefined ? undefined : listenerAt(from, port)?.['PolicyNames'];
    const isEmpty = Array.isArray(names) && names.length === 0;
    return isListenerKept && isEmpty && (entry as Bag)['PolicyNames'] === undefined
      ? { ...(entry as Bag), PolicyNames: [] }
      : entry;
  });
  if (listeners.length > 0) baseline['Listeners'] = listeners;
  if (record !== undefined) {
    Object.assign(baseline, withDeclaredSecrets({ resourceType, properties: record }, baseline));
  }
  const known = definedPolicyNames([baseline]);
  const lost = new Set(
    arrayOf(baseline['Listeners'])
      .flatMap((entry) => (isObject(entry) ? namesOf(entry['PolicyNames']) : []))
      .filter((name) => !known.has(name))
  );
  if (lost.size === 0) return;
  // Copied from AWS, another policy's setting can be a secret of the record.
  const isHidden = record !== undefined && [record, baseline].some(isSecretText);
  for (const key of POLICY_KEYS) {
    const entries = arrayOf(from[key])
      .filter((entry) => lost.has(policyName(entry) ?? ''))
      .map((entry) => (isHidden ? withMaskedSetting(entry) : entry));
    if (entries.length > 0) {
      baseline[key] = [...arrayOf(baseline[key]), ...(structuredClone(entries) as unknown[])];
    }
  }
}
