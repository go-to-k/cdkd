/**
 * The derived-name judge (go-to-k/cdkd#3869): is a resource NAMED from a
 * secret, and which spellings does its id print as. ONE implementation for
 * every reader that resolves against a resource record: the deploy engine's
 * registry (`deploy-engine/masking.ts`), and the commands that resolve against
 * STATE (`cdkd diff`, `import`, `scrub`, `export`) or delete from it
 * (`cdkd destroy`).
 *
 * Every needle it yields is LOG-ONLY: it masks what PRINTS, never what is
 * persisted, diffed or sent, since a physical id is the record's identity.
 */
import type { ResourceState } from '../types/state.js';
import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  finalSnapshotNameCut,
  PRE_DELETE_SNAPSHOT_TYPES,
} from '../provisioning/final-snapshot.js';
import { isSecretDerivedValue } from '../provisioning/masked-retry-logger.js';
import { secretPhysicalIdSegment } from '../provisioning/secret-physical-id.js';
import { secretDerivedNamePairs } from './rollback-executor/names.js';
import { currentLogLineMasker } from '../utils/log-line-masker.js';
import {
  type RecordedSecretValues,
  carryLogOnlyValues,
  createUnionSecretMasker,
  hasMaskableValues,
  maskSecretsInText,
  MIN_NEEDLE_LENGTH,
  printingCorpusOf,
  recordLogOnlyValue,
  SECRET_MASK,
  unionOfSecretBags,
  wholeStringLeavesOf,
} from './secret-redaction.js';

/**
 * The needles of a resource NAMED from a secret (go-to-k/cdkd#3869), or
 * `undefined` when nothing says it is.
 *
 * A physical name a provider DERIVES from a secret (`generateResourceNameWithFallback`
 * prefixes, folds and truncates it), or one minted from a value since rotated,
 * no longer occurs as any recorded plaintext, so no masker recognises it. The
 * name keys and spellings are the rollback's (`secretDerivedNamePairs`,
 * go-to-k/cdkd#4037), judged with `secrets` (the resource's own bag) by
 * `isSecretDerivedValue`, so a deploy and its rollback withhold the same
 * names. Per name value:
 *
 *  - one this deploy RESOLVED (in memory): the value, its lower-cased
 *    spelling (a service that folds case) and the names a rewriting provider
 *    derives from it. Those are what the id spells, so the rest of the id
 *    (an ARN's account, a hash) stays readable;
 *  - one still spelling a `{{resolve:` reference or the mask (a record read
 *    from state, where a secret leaf persists as its reference and a public
 *    ssm value is stored resolved): its plaintext is not in hand, so the id's
 *    own spellings stand in, the whole id and its name segments.
 *
 * Three more arms: an IAM `Path` (the ARN carries it, and the rollback's keys
 * omit it) adds the whole id, a type whose id IS a bearer credential adds that
 * segment ({@link secretPhysicalIdSegment}, go-to-k/cdkd#5868), and a needle of `secrets` the id embeds as it
 * is (a queue URL ending in the resolved name) is added for a READER's bag,
 * which does not hold the resource's plaintext. Last, the spellings a
 * final-snapshot name of the id needs ({@link finalSnapshotSpellingsOf}), and
 * a nested-stack row's outputs holding a child's secret-derived name
 * ({@link secretNamedAttributeLeavesOf}), which the row's own id and
 * properties do not show.
 *
 * LOG-ONLY wherever they are recorded: they mask what PRINTS and never what
 * is persisted, diffed or sent, since a physical id is the record's identity.
 */
export function secretNameNeedlesOf(
  logicalId: string,
  record:
    | {
        resourceType?: unknown;
        physicalId?: unknown;
        properties?: unknown;
        attributes?: unknown;
        secretNamedAttributes?: unknown;
      }
    | undefined,
  secrets: RecordedSecretValues | undefined,
  /**
   * `embedded`: the bag the EMBEDDED arm reads, when it must be narrower than
   * the one a name is judged with: a stack-wide `NoEcho` value embedded by
   * chance in an id (`prod`) is no evidence the id came from it. The KEY's
   * presence decides (an explicit `undefined` reads no bag); absent means
   * `secrets`.
   */
  options?: { readonly embedded: RecordedSecretValues | undefined }
): Set<string> | undefined {
  // No id yet (a CREATE judged right after it resolved): the NAME spellings
  // only, which the provider is about to print as it creates.
  const physicalId =
    typeof record?.physicalId === 'string' && record.physicalId !== ''
      ? record.physicalId
      : undefined;
  const bag = secrets !== undefined && hasMaskableValues(secrets) ? secrets : undefined;
  const mask = (text: string): string => (bag === undefined ? text : maskSecretsInText(text, bag));
  const unresolved = (value: string): boolean =>
    value.includes('{{resolve:') || value === SECRET_MASK;
  const named = {
    resourceType: record?.resourceType,
    properties: record?.properties,
    logicalId,
  };
  const needles = new Set<string>();
  const add = (needle: unknown): void => {
    if (typeof needle === 'string' && needle !== '') needles.add(needle);
  };
  // The names a rewriting provider derives from a resolved value: the pairs
  // with no id to spell carry only those.
  for (const [raw, derived] of secretDerivedNamePairs({ ...named, physicalIds: [] })) {
    if (typeof raw === 'string' && !unresolved(raw) && isSecretDerivedValue(raw, mask))
      add(derived);
  }
  for (const [raw, spelling] of secretDerivedNamePairs({
    ...named,
    // A stand-in id so an id-less record still yields a pair per name key;
    // only the RAW name is read off those pairs, never a spelling of it.
    physicalIds: [physicalId ?? 'cdkd-no-physical-id-yet'],
  })) {
    if (!isSecretDerivedValue(raw, mask)) continue;
    if (unresolved(raw)) {
      if (physicalId === undefined) continue;
      add(spelling);
    } else {
      add(raw);
      if (raw.toLowerCase() !== raw && raw.length >= MIN_NEEDLE_LENGTH) add(raw.toLowerCase());
    }
  }
  const properties = record?.properties;
  const path =
    properties !== null && typeof properties === 'object' && Object.hasOwn(properties, 'Path')
      ? (properties as Record<string, unknown>)['Path']
      : undefined;
  if (physicalId !== undefined && isSecretDerivedValue(path, mask)) add(physicalId);
  // go-to-k/cdkd#5868: a type whose id IS a bearer credential (an AppSync
  // ApiKey's key segment). The segment only, never the public rest of the id.
  add(secretPhysicalIdSegment(record?.resourceType, physicalId));
  const embedded = options === undefined ? secrets : options.embedded;
  const embeddedBag = embedded !== undefined && hasMaskableValues(embedded) ? embedded : undefined;
  if (embeddedBag !== undefined && physicalId !== undefined) {
    for (const needle of printingCorpusOf(embeddedBag).keys()) {
      if (
        needle !== '' &&
        (needle === physicalId ||
          (needle.length >= MIN_NEEDLE_LENGTH && physicalId.includes(needle)))
      ) {
        add(needle);
      }
    }
  }
  if (physicalId !== undefined) {
    for (const spelling of finalSnapshotSpellingsOf(physicalId, record?.resourceType, needles)) {
      add(spelling);
    }
  }
  for (const leaf of secretNamedAttributeLeavesOf(record)) add(leaf);
  return needles.size > 0 ? needles : undefined;
}

/**
 * The string leaves of a nested-stack row's attributes its record names in
 * `secretNamedAttributes` (go-to-k/cdkd#3869): each `Outputs.<Key>` that held a
 * child resource's secret-derived name when the row was last provisioned.
 * Whole leaves: the child judged the name, so the output's value is what a
 * parent reader prints. A parent that extracts a FRAGMENT of such an
 * output (`Fn::Select` over `Fn::Split`) prints a value no whole leaf spells,
 * so that fragment is not masked. An `AWS::CloudFormation::Stack` record
 * only, and a malformed field reads as absent.
 */
function secretNamedAttributeLeavesOf(
  record:
    | { resourceType?: unknown; attributes?: unknown; secretNamedAttributes?: unknown }
    | undefined
): string[] {
  if (record?.resourceType !== 'AWS::CloudFormation::Stack') return [];
  const names = record.secretNamedAttributes;
  const attributes = record.attributes;
  if (!Array.isArray(names) || attributes === null || typeof attributes !== 'object') return [];
  const leaves: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !Object.hasOwn(attributes, name)) continue;
    for (const leaf of wholeStringLeavesOf((attributes as Record<string, unknown>)[name])) {
      // The mask is no name, and a reference is masked by its own arm.
      if (leaf !== '' && leaf !== SECRET_MASK && !leaf.includes('{{resolve:')) leaves.push(leaf);
    }
  }
  return leaves;
}

/**
 * Which `Outputs.<Key>` attributes of a nested-stack row hold the name of a
 * child resource NAMED from a secret (go-to-k/cdkd#3869), for the row's
 * `secretNamedAttributes`. The child's records are judged as
 * {@link secretNamedRecordNeedles} judges them, with `secrets` (the row's
 * bag, which holds what the parent passed); an attribute counts when one of
 * its string leaves holds a needle. KEYS only, sorted, never a value.
 */
export function secretNamedAttributeNamesOf(
  attributes: Readonly<Record<string, unknown>>,
  childResources: Readonly<Record<string, ResourceState>>,
  secrets: RecordedSecretValues | undefined
): string[] {
  const needles = [...printingCorpusOf(secretNamedRecordNeedles(childResources, secrets)).keys()];
  if (needles.length === 0) return [];
  const names: string[] = [];
  for (const [name, value] of Object.entries(attributes)) {
    const leaves = [...wholeStringLeavesOf(value)].filter((leaf) => leaf !== '');
    if (leaves.length === 0) continue;
    if (needles.some((needle) => leavesHoldNeedle(leaves, needle))) names.push(name);
  }
  return names.sort();
}

/**
 * The needles a final-snapshot name of this resource needs beyond `needles`
 * (go-to-k/cdkd#3869), for a type that takes one (the atomic and pre-delete
 * sets). The name is `<base>-final-<timestamp>`, where the base
 * is the physical id LOWERCASED and, for ElastiCache, cut to 28 characters
 * (`finalSnapshotNameCut`). Two spellings of a needle can miss it:
 *
 *  - one the cut SPLITS: the name carries only a fragment, which no literal
 *    masker matches. The `<base>-final-` prefix stands in for it;
 *  - one the base FOLDS (mixed case, or a character outside its charset)
 *    wholly inside the kept part: its folded spelling stands in for it.
 *
 * Both reach the printed snapshot id and AWS's `SnapshotAlreadyExistsFault`
 * text quoting it. The `{{resolve:` arm's id spellings already carry the
 * prefix; the plaintext arms (a resolved name, a `NoEcho` value, an embedded
 * needle) did not. A needle wholly past the cut is not in the name, so it adds
 * nothing.
 */
function finalSnapshotSpellingsOf(
  physicalId: string,
  resourceType: unknown,
  needles: ReadonlySet<string>
): string[] {
  // Only a type that takes a final snapshot ever prints such a name.
  if (
    typeof resourceType !== 'string' ||
    !(ATOMIC_FINAL_SNAPSHOT_TYPES.has(resourceType) || PRE_DELETE_SNAPSHOT_TYPES.has(resourceType))
  ) {
    return [];
  }
  const { prefix, sanitized, kept } = finalSnapshotNameCut(physicalId, resourceType);
  const spellings: string[] = [];
  for (const needle of needles) {
    // Folded as the base is: lowercased, and every character outside the
    // snapshot charset mapped to `-` with runs collapsed (`sanitizeSnapshotBase`,
    // minus its edge trim and `r` prefix, which only the whole id takes).
    const folded = needle
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-{2,}/g, '-');
    // A shorter spelling masks only a whole string, which a snapshot name
    // never is; judged on the FOLDED one, the spelling the name carries.
    if (folded.length < MIN_NEEDLE_LENGTH) continue;
    for (let at = sanitized.indexOf(folded); at !== -1; at = sanitized.indexOf(folded, at + 1)) {
      if (at >= kept) break;
      if (at + folded.length > kept) spellings.push(prefix);
      else if (folded !== needle) spellings.push(folded);
    }
  }
  return spellings;
}

/**
 * The bag a STATE record's name is judged with: one for every record, or one
 * per logical id, for a caller that adds what each record itself stores where
 * a `NoEcho` parameter served it ({@link namingSecretsWithRecordedNoEcho}).
 */
export type StateNamingSecrets =
  | RecordedSecretValues
  | undefined
  | ((logicalId: string) => RecordedSecretValues | undefined);

function namingBagOf(
  secrets: StateNamingSecrets,
  logicalId: string
): RecordedSecretValues | undefined {
  const bag = typeof secrets === 'function' ? secrets(logicalId) : secrets;
  return bag !== undefined && hasMaskableValues(bag) ? bag : undefined;
}

/**
 * `base` per record, unioned with what that record stores where a `NoEcho`
 * parameter served it (`recorded`, built on `recordedNoEchoValuesOf`;
 * go-to-k/cdkd#3869): a name taken from a value since CHANGED (a pre-v11
 * record holds the old plaintext), or from a short or `Number` value, which
 * `base` (the values bound now) cannot judge. Memoized per logical id. Judging
 * and printing only.
 */
export function namingSecretsWithRecordedNoEcho(
  base: RecordedSecretValues | undefined,
  recorded: (logicalId: string) => RecordedSecretValues | undefined
): (logicalId: string) => RecordedSecretValues | undefined {
  const memo = new Map<string, RecordedSecretValues | undefined>();
  return (logicalId) => {
    if (memo.has(logicalId)) return memo.get(logicalId);
    const own = recorded(logicalId);
    const bag =
      own === undefined || !hasMaskableValues(own) ? base : unionOfSecretBags([base, own]);
    memo.set(logicalId, bag);
    return bag;
  };
}

/** The bags a resource's name is judged with (see {@link secretNameNeedlesOf}). */
export interface SecretNameJudgingBags {
  readonly secrets: RecordedSecretValues | undefined;
  readonly embedded: RecordedSecretValues | undefined;
}

/**
 * The needles of every OTHER resource named from a secret that `record`
 * embeds in a property leaf: what a reader that resolves nothing (a DELETE)
 * once read from it, an instance profile's `Roles`, an access key's
 * `UserName`. A reader that resolves records the same needles as it reads.
 */
export function secretNamesReadBy(
  logicalId: string,
  record: { properties?: unknown } | undefined,
  resources: Readonly<Record<string, ResourceState>>,
  judge: (logicalId: string) => SecretNameJudgingBags = () => ({
    secrets: undefined,
    embedded: undefined,
  })
): Set<string> {
  const read = new Set<string>();
  const leaves = [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== '');
  if (leaves.length === 0) return read;
  for (const [otherId, other] of Object.entries(resources)) {
    if (otherId === logicalId) continue;
    const bags = judge(otherId);
    const needles = secretNameNeedlesOf(otherId, other, bags.secrets, {
      embedded: bags.embedded,
    });
    if (needles === undefined) continue;
    for (const needle of needles) {
      if (leavesHoldNeedle(leaves, needle)) read.add(needle);
    }
  }
  return read;
}

/**
 * Does one of `leaves` hold `needle`: equal to it, or embedding it once it
 * clears the literal masker's substring floor. The match every "a stored value
 * holds this name" judge takes, so they cannot drift apart.
 */
function leavesHoldNeedle(leaves: readonly string[], needle: string): boolean {
  return leaves.some(
    (leaf) => leaf === needle || (needle.length >= MIN_NEEDLE_LENGTH && leaf.includes(needle))
  );
}

/**
 * The `ResolverContext.secretNameNeedles` callback for a command resolving
 * against STATE records (`cdkd diff`, `import`, `scrub`, `export`). A record
 * read from state spells a secret name as its `{{resolve:` reference (or the
 * mask), which is the evidence it judges; `secrets` adds a bag the command
 * holds for the whole stack (`cdkd diff`'s `NoEcho` values). Resolved per
 * call, so a record the command rewrites mid-pass is judged as it stands.
 */
export function stateSecretNameNeedles(
  resources: Readonly<Record<string, ResourceState>>,
  secrets?: StateNamingSecrets
): (logicalId: string) => ReadonlySet<string> | undefined {
  return (logicalId) =>
    secretNameNeedlesOf(
      logicalId,
      Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined,
      namingBagOf(secrets, logicalId),
      { embedded: undefined }
    );
}

/**
 * {@link secretNameNeedlesOf} of a STATE record, judged as
 * {@link stateSecretNameNeedles} judges it, less every needle one of the
 * record's own PUBLIC string leaves spells (go-to-k/cdkd#3869). A record whose
 * name is still a `{{resolve:` reference yields its id's name segments, and a
 * composite id carries an ordinary scope: a secret-named metric filter's
 * `<log group>|<filter>` yields the log group's name, which the filter's own
 * `LogGroupName` stores in the clear. That segment is public, so it masks
 * nothing. A leaf spelling a reference, the mask or a value `secrets` judges
 * secret-derived is no evidence of that.
 */
function storedRecordNameNeedles(
  logicalId: string,
  record: ResourceState | undefined,
  secrets: RecordedSecretValues | undefined
): Set<string> | undefined {
  const needles = secretNameNeedlesOf(logicalId, record, secrets, { embedded: undefined });
  if (needles === undefined) return undefined;
  const bag = secrets !== undefined && hasMaskableValues(secrets) ? secrets : undefined;
  const mask = (text: string): string => (bag === undefined ? text : maskSecretsInText(text, bag));
  // Case-folded too: a service that folds case (an RDS identifier) stores the
  // lower-cased spelling, which the literal mask does not match.
  const folded: RecordedSecretValues = new Map();
  if (bag !== undefined) {
    for (const needle of printingCorpusOf(bag).keys()) {
      recordLogOnlyValue(folded, needle.toLowerCase());
    }
  }
  const maskFolded = (text: string): string =>
    hasMaskableValues(folded) ? maskSecretsInText(text.toLowerCase(), folded) : text.toLowerCase();
  const publicLeaves = [...wholeStringLeavesOf(record?.properties)].filter(
    (leaf) =>
      leaf !== '' &&
      !leaf.includes('{{resolve:') &&
      leaf !== SECRET_MASK &&
      // The folded test first: `isSecretDerivedValue` narrows its argument.
      !isSecretDerivedValue(leaf.toLowerCase(), maskFolded) &&
      !isSecretDerivedValue(leaf, mask)
  );
  for (const needle of [...needles]) {
    if (leavesHoldNeedle(publicLeaves, needle)) needles.delete(needle);
  }
  return needles.size > 0 ? needles : undefined;
}

/**
 * The needles of every resource named from a secret that a STORED value
 * holds (go-to-k/cdkd#3869), recorded as log-only needles into `bag`: the OLD
 * side a diff prints for a property or output that stopped reading such a
 * resource, which no read of the diff pass names. Each record is judged by
 * {@link storedRecordNameNeedles} (with `secrets`, the stack's `NoEcho`
 * values), and a needle counts only where ANOTHER record's string leaf, or one
 * of `outputs` (the stack's stored outputs bag), holds it.
 */
export function storedSecretNameNeedles(
  resources: Readonly<Record<string, ResourceState>>,
  secrets: StateNamingSecrets,
  bag: RecordedSecretValues = new Map(),
  outputs?: unknown
): RecordedSecretValues {
  const named: Array<[string, ReadonlySet<string>]> = [];
  for (const [logicalId, record] of Object.entries(resources)) {
    const needles = storedRecordNameNeedles(logicalId, record, namingBagOf(secrets, logicalId));
    if (needles !== undefined) named.push([logicalId, needles]);
  }
  if (named.length === 0) return bag;
  const readers: Array<[string | undefined, string[]]> = Object.entries(resources).map(
    ([readerId, record]) => [
      readerId,
      [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== ''),
    ]
  );
  // No record's own: an output names no resource.
  readers.push([undefined, [...wholeStringLeavesOf(outputs)].filter((leaf) => leaf !== '')]);
  for (const [readerId, leaves] of readers) {
    if (leaves.length === 0) continue;
    for (const [namedId, needles] of named) {
      if (namedId === readerId) continue;
      for (const needle of needles) {
        if (leavesHoldNeedle(leaves, needle)) recordLogOnlyValue(bag, needle);
      }
    }
  }
  return bag;
}

/**
 * Which of `needles` (names of records judged secret-named) one of `record`'s
 * string leaves holds (go-to-k/cdkd#3869): what that record READ from them,
 * which its old id or old values can still print.
 */
export function secretNamesStoredIn(
  record: { properties?: unknown } | undefined,
  needles: Iterable<string>
): string[] {
  const leaves = [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== '');
  if (leaves.length === 0) return [];
  return [...needles].filter((needle) => leavesHoldNeedle(leaves, needle));
}

/**
 * The needles of EVERY record in `resources` named from a secret, judged by
 * {@link storedRecordNameNeedles}, recorded into `bag` (go-to-k/cdkd#3869):
 * for stored values the caller cannot see, a nested child's, which can hold a
 * name the parent's row used to pass. Log-only, for printing alone.
 */
export function secretNamedRecordNeedles(
  resources: Readonly<Record<string, ResourceState>>,
  secrets: StateNamingSecrets,
  bag: RecordedSecretValues = new Map()
): RecordedSecretValues {
  for (const [logicalId, record] of Object.entries(resources)) {
    for (const needle of storedRecordNameNeedles(
      logicalId,
      record,
      namingBagOf(secrets, logicalId)
    ) ?? []) {
      recordLogOnlyValue(bag, needle);
    }
  }
  return bag;
}

/**
 * A replay's `maskStackSecretNames` (go-to-k/cdkd#6772): for the `own` bags of a
 * replay delete, a PRINTING masker over them, the `extra` bags (read at each
 * call) and the needles of every record of `resources` named from a secret
 * ({@link secretNamedRecordNeedles}, judged once, on the first refusal, inside
 * the replay's stack scope, from a snapshot of the records taken now). One
 * union, so no needle cuts another (go-to-k/cdkd#4049). For a delete refusal
 * naming a sibling the stack retained; never a judge.
 */
export function stackSecretNamesMasker(
  resources: Readonly<Record<string, ResourceState>>,
  secrets: StateNamingSecrets,
  extra: () => ReadonlyArray<RecordedSecretValues | undefined> = () => []
): StackSecretNameMaskerFor {
  const records = structuredClone(resources);
  let needles: RecordedSecretValues | undefined;
  return (own) => (text) =>
    createUnionSecretMasker([
      ...own,
      ...extra(),
      (needles ??= secretNamedRecordNeedles(records, secrets)),
    ])(text);
}

/** A stack-wide printing masker over a delete's own bags (go-to-k/cdkd#6772). */
export type StackSecretNameMaskerFor = (
  own: ReadonlyArray<RecordedSecretValues | undefined>
) => (text: string) => string;

/**
 * The PRINTING bag one resource's operation runs under when a command
 * provisions from STATE (go-to-k/cdkd#3869): `cdkd destroy`'s delete and
 * `cdkd drift --revert`'s update. An empty map whose LOG-ONLY needles are the
 * resource's own name spellings and those of each secret-named sibling its
 * record holds. Bound by `withPrintingSecrets` around the call, so the
 * provider's lines, a reader's warnings and the final-snapshot lines mask
 * them. Judged from the state records alone; {@link secretNamePrintingBags}
 * also judges with the stack's `NoEcho` values.
 */
export function secretNamePrintingBag(
  logicalId: string,
  resources: Readonly<Record<string, ResourceState>>
): RecordedSecretValues {
  return secretNamePrintingBags(resources, undefined)(logicalId);
}

/**
 * {@link secretNamePrintingBag} for every resource of one stack, judged with
 * `noEchoValues` too (go-to-k/cdkd#3869): the stack's `NoEcho` parameter
 * values, which `cdkd destroy` re-binds from the synthesized template. A
 * record written before schema v11 holds such a value in PLAINTEXT, with no
 * `***` or `{{resolve:` marker for the record-only judge to key on, so a name
 * taken from it (and the id spelling it) is judged only against these values.
 * Each bag also carries the values themselves as log-only needles, as the
 * deploy that bound them masked them. Each record's own needles are judged
 * ONCE per record object, so a destroy pays the judge per resource, not per
 * pair of resources.
 */
export function secretNamePrintingBags(
  resources: Readonly<Record<string, ResourceState>>,
  /**
   * One bag for the stack, or one per record
   * ({@link namingSecretsWithRecordedNoEcho}: what a record stores where a
   * `NoEcho` parameter served it, which a CHANGED value no longer spells).
   */
  noEchoValues: StateNamingSecrets
): (logicalId: string) => RecordedSecretValues {
  const judged = new Map<string, { record: unknown; needles: Set<string> | undefined }>();
  const needlesOf = (logicalId: string, record: ResourceState | undefined) => {
    const hit = judged.get(logicalId);
    if (hit !== undefined && hit.record === record) return hit.needles;
    // `embedded: undefined`: a stack-wide value embedded by chance in an id is
    // no evidence the id came from it (`stateSecretNameNeedles`); the value
    // itself is masked by the carried needles below.
    const needles = secretNameNeedlesOf(logicalId, record, namingBagOf(noEchoValues, logicalId), {
      embedded: undefined,
    });
    judged.set(logicalId, { record, needles });
    return needles;
  };
  return (logicalId) => {
    const bag: RecordedSecretValues = new Map();
    const secrets = namingBagOf(noEchoValues, logicalId);
    if (secrets !== undefined) carryLogOnlyValues(secrets, bag);
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    for (const needle of needlesOf(logicalId, record) ?? []) recordLogOnlyValue(bag, needle);
    // What the record READ from each other secret-named record
    // (`secretNamesReadBy`), over the memoized needles.
    const leaves = [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== '');
    if (leaves.length === 0) return bag;
    for (const [otherId, other] of Object.entries(resources)) {
      if (otherId === logicalId) continue;
      for (const needle of needlesOf(otherId, other) ?? []) {
        if (leavesHoldNeedle(leaves, needle)) recordLogOnlyValue(bag, needle);
      }
    }
    return bag;
  };
}

/**
 * The PRINTING bag a batch of journaled failed-CREATE orphans is deleted under
 * (`deleteJournaledOrphans`, go-to-k/cdkd#3869): no state record holds such a
 * resource, so each is judged from its OWN journal entry, its type, recovered
 * physical id and the properties it attempted (a secret leaf journaled as its
 * `{{resolve:` reference or the mask). Also the names each entry read from a
 * state record, and the state record under the same logical id (the resource
 * a replacement orphan's replacement was replacing). ONE bag per batch, so a
 * name an entry read from a sibling entry is that sibling's own needle, and a
 * sibling's name masked on another's line only over-masks. `noEchoValues`
 * judges as {@link secretNamePrintingBags} does (a pre-v11 plaintext), and is
 * carried into the bag.
 */
export function journaledOrphanPrintingBag(
  ops: readonly {
    logicalId: string;
    resourceType: string;
    physicalId?: string | undefined;
    attemptedProperties?: Record<string, unknown> | undefined;
  }[],
  stateResources: Readonly<Record<string, ResourceState>>,
  noEchoValues?: RecordedSecretValues
): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  const secrets =
    noEchoValues !== undefined && hasMaskableValues(noEchoValues) ? noEchoValues : undefined;
  if (secrets !== undefined) carryLogOnlyValues(secrets, bag);
  const judge = { secrets, embedded: undefined };
  for (const op of ops) {
    const record = {
      resourceType: op.resourceType,
      physicalId: op.physicalId,
      properties: op.attemptedProperties,
    };
    const replaced = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    for (const needle of [
      ...(secretNameNeedlesOf(op.logicalId, record, secrets, judge) ?? []),
      ...(secretNameNeedlesOf(op.logicalId, replaced, secrets, judge) ?? []),
      ...secretNamesReadBy(op.logicalId, record, stateResources, () => judge),
    ]) {
      recordLogOnlyValue(bag, needle);
    }
  }
  return bag;
}

/**
 * The records a completed op's revert names (go-to-k/cdkd#3869), as entries a
 * printing-bag judge reads: the op's own (the resource it made or wrote, its
 * properties) and the one it replaced (`previousState`, which an UPDATE or
 * DELETE revert writes back and whose id it prints), plus the forward
 * template values an UPDATE's revert re-sends (`forwardUnsettledValues`).
 */
export function completedReplayEntries(
  ops: readonly {
    logicalId: string;
    resourceType: string;
    physicalId?: string | undefined;
    properties?: Record<string, unknown> | undefined;
    previousState?: ResourceState | undefined;
    forwardUnsettledValues?: Record<string, unknown> | undefined;
  }[]
): Array<{
  logicalId: string;
  resourceType: string;
  physicalId?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  attemptedProperties?: Record<string, unknown> | undefined;
}> {
  return ops.flatMap((op) => [
    {
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      physicalId: op.physicalId,
      properties: op.properties,
      attemptedProperties: op.properties,
    },
    ...(op.previousState === undefined
      ? []
      : [
          {
            logicalId: op.logicalId,
            resourceType: op.previousState.resourceType,
            physicalId: op.previousState.physicalId,
            properties: op.previousState.properties,
            attemptedProperties: op.previousState.properties,
          },
        ]),
    // go-to-k/cdkd#8726: the forward template's values the revert re-sends.
    ...(op.forwardUnsettledValues === undefined
      ? []
      : [
          {
            logicalId: op.logicalId,
            resourceType: op.resourceType,
            physicalId: op.physicalId,
            properties: op.forwardUnsettledValues,
            attemptedProperties: op.forwardUnsettledValues,
          },
        ]),
  ]);
}

/**
 * The log-only bag over a stack's orphan records (`state.orphans`, what an
 * earlier rollback kept in AWS; go-to-k/cdkd#3869): each record's own name
 * spellings, judged from the record, which still spells a secret-derived name
 * as its `{{resolve:` reference, or, given `noEchoValues` (`cdkd destroy`'s
 * listing), a pre-v11 plaintext judged against them as
 * {@link secretNamePrintingBags} judges it. One bag for every record: a line
 * names one record, and a sibling's needle only over-masks. Malformed entries are
 * skipped (their own refusal reports them). For the adoption pre-pass's lines
 * and refusal, on `cdkd deploy` and `cdkd diff` alike.
 */
export function orphanRecordsPrintingBag(
  records: readonly unknown[],
  noEchoValues?: RecordedSecretValues
): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  const secrets =
    noEchoValues !== undefined && hasMaskableValues(noEchoValues) ? noEchoValues : undefined;
  if (secrets !== undefined) carryLogOnlyValues(secrets, bag);
  for (const entry of records) {
    if (entry === null || typeof entry !== 'object') continue;
    const { logicalId, state } = entry as { logicalId?: unknown; state?: unknown };
    if (typeof logicalId !== 'string' || state === null || typeof state !== 'object') continue;
    for (const needle of secretNameNeedlesOf(logicalId, state, secrets, {
      embedded: undefined,
    }) ?? []) {
      recordLogOnlyValue(bag, needle);
    }
  }
  return bag;
}

/**
 * An event with its human-authored text (`error.message`, `reason`) masked by
 * the printing bags bound where it is recorded (go-to-k/cdkd#3869): the events
 * store is DURABLE, so a name the log lines beside it withhold must not land
 * there one statement later. The `physicalId` FIELD stays exact: it is the
 * identity a cleanup needs, and `state.json` records it too. Identity when
 * nothing is bound.
 *
 * A message marked `ownLines` (a replay refusal from the completed-op arms,
 * masked at construction by the op masker, which holds no name the entry READ
 * from a sibling) is masked run by run (each run of other lines as one text,
 * so a multi-line needle still matches), except its labelled `To orphan it:`
 * command line: that line carries only the vetted logical id and the run's own
 * stack, region and option values, none derived from a secret, and a short
 * needle would cut the pasteable command. The completed-op replay now runs
 * under a bound bag, so these events reach this masker with needles in it.
 * The terminal line of the same refusal is masked WHOLE by the logger's sink,
 * its command line too: an over-mask a needle equal to a stack name, region or
 * vetted logical id can cause there, accepted rather than special-cased in the
 * sink.
 */
/** The label of `orphanRemedy`'s pasteable command line. */
export const ORPHAN_COMMAND_LABEL = 'To orphan it: ';

/**
 * `message` with every run of consecutive lines other than a `To orphan it:`
 * command line masked as ONE text, so a needle spanning lines (a PEM, a
 * multi-line `SecretString`) still matches inside a run; then each line that a
 * per-line pass masks WHOLE.
 */
function maskOutsideCommandLines(message: string, mask: (text: string) => string): string {
  const out: string[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    // The joined run first, so a needle spanning lines masks all of them; then
    // each line that IS a needle, the only arm a needle under the substring
    // floor takes, which the joined run hides.
    const masked = mask(run.join('\n'))
      .split('\n')
      .map((line) => (mask(line) === SECRET_MASK ? SECRET_MASK : line));
    out.push(masked.join('\n'));
    run = [];
  };
  for (const line of message.split('\n')) {
    if (line.startsWith(ORPHAN_COMMAND_LABEL)) {
      flush();
      out.push(line);
    } else {
      run.push(line);
    }
  }
  flush();
  return out.join('\n');
}

export function maskEventTextWithBoundBags<
  T extends { error?: { message?: string; ownLines?: boolean }; reason?: string },
>(event: T): T {
  if (event.reason === undefined && event.error === undefined) return event;
  const mask = currentLogLineMasker();
  if (mask === undefined) return event;
  const masked: T = { ...event };
  if (masked.error?.message) {
    const message =
      masked.error.ownLines === true
        ? maskOutsideCommandLines(masked.error.message, mask)
        : mask(masked.error.message);
    masked.error = { ...masked.error, message };
  }
  if (masked.reason) masked.reason = mask(masked.reason);
  return masked;
}

/**
 * The property bags a journal op carries, for a masker naming its ids: its own
 * (`properties`, `attemptedProperties`), the record it displaced
 * (`previousState`), and the forward template values an UPDATE's revert
 * re-sends (`forwardUnsettledValues`, go-to-k/cdkd#8726). Absent ones skipped.
 */
export function journalOpBags(op: {
  properties?: unknown;
  attemptedProperties?: unknown;
  previousState?: { properties?: unknown } | undefined;
  forwardUnsettledValues?: unknown;
}): unknown[] {
  return [
    op.properties,
    op.attemptedProperties,
    op.previousState?.properties,
    op.forwardUnsettledValues,
  ].filter((bag) => bag !== undefined);
}
