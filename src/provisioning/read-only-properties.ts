/**
 * Read-only property resolution for `CloudControlProvider.import()` (issue
 * [#2847](https://github.com/go-to-k/cdkd/issues/2847)), and the exact
 * read-only paths `cdkd drift` skips ({@link getReadOnlyPropertyPaths}) — the read-side sibling
 * of {@link file://./write-only-properties.ts}, sharing its `DescribeType` +
 * per-type cache + top-level reduction, and differing from it in exactly one
 * way that is the point of the module: it distinguishes "this type declares no
 * read-only properties" from "cdkd could not find out".
 *
 * WHY THE DISTINCTION IS LOAD-BEARING. The write-only caller degrades SAFELY to
 * the empty set (a smaller UPDATE patch). This caller does not: its empty set
 * would mean "surface no attributes", while its `undefined` means "cdkd cannot
 * tell an attribute from a property for this type". Collapsing the two into one
 * `Set` — which is what the write-only sibling's signature does — makes a
 * missing `cloudformation:DescribeType` permission indistinguishable from a
 * type with no attributes, and the CALLER's fail-closed arm then cannot be
 * written at all. So the return type is `ReadonlySet<string> | undefined` and
 * the failure is the `undefined`.
 *
 * WHAT `readOnlyProperties` IS NOT. It is NOT the set of names `Fn::GetAtt`
 * may read. CloudFormation validates `Fn::GetAtt` against the resource
 * specification's `Attributes`, which also names some WRITABLE properties
 * (`AWS::EC2::Subnet` `VpcId`, `AWS::SQS::Queue` `QueueName`, ...) — and the
 * registry schema `DescribeType` returns carries no marker for those (issue
 * #3735). So a caller deciding "is this model key an attribute" must use
 * {@link getTopLevelAttributeNames}, which unions `readOnlyProperties` with the
 * generated {@link WRITABLE_GETATT_ATTRIBUTES} table; certifying
 * `readOnlyProperties` alone masks a value a valid template reads.
 *
 * TOP-LEVEL REDUCTION, deliberately the same convention as the write-only
 * sibling: a nested pointer `/properties/Endpoint/Address` reduces to
 * `Endpoint`, so the whole containing property is kept. Keeping the container is
 * what makes the resolver's nested-path walk (`Endpoint.Address`, issue #381)
 * keep working; reducing to the leaf instead would drop the object the walk
 * descends into.
 *
 * WHAT THAT COSTS, stated because the caller is a redaction and the reduction
 * WIDENS what survives it: certifying `Endpoint` certifies the WHOLE container,
 * including sibling leaves the schema does not declare read-only. A type whose
 * schema marks `/properties/Endpoint/Address` read-only while `Endpoint` also
 * carries, say, a credential member would keep that member in the clear. The
 * alternative — reduce to the leaf and mask the rest of the container — was
 * rejected because it breaks `Fn::GetAtt Endpoint.Port` for every ordinary
 * type, which is a certain regression against a hypothetical exposure; a
 * PATH-precise certification is the real fix and is not what this module does.
 * The residual sits inside the wider one `import()`'s doc already states (a
 * read-only attribute that IS a credential is persisted in the clear), so it
 * adds a shape rather than a new class.
 *
 * CACHING matches the sibling exactly, including the part that is easy to get
 * wrong: the promise stored in the cache is the ALREADY-RECOVERED one, and what
 * keeps a failure from being cached is the handler DELETING its own entry, not
 * the cache holding a raw promise. An earlier revision of this module cached
 * the raw promise and recovered only the calling side — which meant a second
 * caller arriving inside the failure window received a REJECTION out of a
 * function whose contract says it never throws. Unreachable at the time (both
 * `importOne` loops are sequential `for…await`), but the contract is what the
 * caller's fail-closed arm is written against, so it is honoured here rather
 * than left to the call graph.
 *
 * A failure is cached for the run ONLY when AWS answered it definitively — a
 * 4xx that is not a throttle, a missing `cloudformation:DescribeType` grant
 * above all (issue #2925): the deploy path resolves this for every Cloud
 * Control create / update, and without the negative entry a user lacking the
 * permission would pay one more failing call per resource rather than per
 * type. Anything that may pass — a throttle whose retries ran out, a 5xx, a
 * network error with no HTTP status — is never cached, so it cannot poison
 * every later resource of the type. A schema-less response is a SUCCESSFUL lookup
 * of an empty set, not a failure — a type AWS publishes with no
 * `readOnlyProperties` genuinely has no attributes, and answering `undefined`
 * there would make the caller emit a missing-permission warning for a healthy
 * type.
 *
 * A FAILED lookup of the exact paths ({@link getReadOnlyPropertyPaths}) answers
 * from the committed every-type `read-only-snapshot.generated.ts`
 * (go-to-k/cdkd#8009); the top-level certifications keep `undefined`. An AWS
 * Emulator registry miss (a type it lacks, or its stub schema) answers every
 * reader from that snapshot, cached for the run (go-to-k/cdkd#8366).
 */

import {
  describeTypeWithThrottleRetry,
  hasNoRegistrySchema,
  isAwsEmulatorRegistryMiss,
} from './describe-type.js';
import {
  SHAPE_MISMATCHED_GETATT_ATTRIBUTES,
  WRITABLE_GETATT_ATTRIBUTES,
} from './getatt-attributes.generated.js';
import { parseReadOnlyPropertyPointers, readOnlyPathsFromSegments } from './read-only-paths.js';
import { isThrottlingError } from '../deployment/retryable-errors.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../deployment/retryable-errors/marks.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import { displaySafe } from '../utils/display-safe.js';

/**
 * A failure AWS answered definitively: an HTTP 4xx on the error or its cause
 * chain that is not a throttle. Only these are worth remembering for the run.
 */
function isDefinitiveRefusal(error: unknown): boolean {
  if (isThrottlingError(error)) return false;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const status = (current as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode;
    if (status !== undefined) return status >= 400 && status < 500;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Per-type cache holding the in-flight promise so concurrent lookups of the
 * same type share one `DescribeType` call. A definitive refusal (a non-throttle
 * 4xx) stays cached as `undefined` for the run; any other failure removes its
 * own entry so a later call retries.
 */
const readOnlyPropertiesCache = new Map<string, Promise<ReadOnlySchemaPaths | undefined>>();

/**
 * One parse of a type's `readOnlyProperties`, read two ways:
 * `topLevel` is the containing-property reduction the attribute callers use,
 * `paths` the exact positions `cdkd drift` skips (go-to-k/cdkd#6485).
 */
interface ReadOnlySchemaPaths {
  readonly topLevel: ReadonlySet<string>;
  readonly paths: readonly string[];
}

/**
 * Per-type union built by {@link getTopLevelAttributeNames}. Only built from a
 * SUCCESSFUL read-only lookup, which that cache never evicts, and cleared with
 * it, so it cannot outlive the set it was built from.
 */
const attributeNamesCache = new Map<string, ReadonlySet<string>>();

/**
 * Types whose lookup failed because the AWS Emulator's registry lacks them
 * ({@link isAwsEmulatorRegistryMiss}, go-to-k/cdkd#6249). An `undefined`
 * answer carries no error, so a caller that would advise granting
 * `cloudformation:DescribeType` asks {@link isAwsEmulatorRegistryMissType}
 * first. Never set against real AWS.
 */
const emulatorRegistryMissTypes = new Set<string>();

/** Whether the last failed lookup of `resourceType` was an emulator registry miss. */
export function isAwsEmulatorRegistryMissType(resourceType: string): boolean {
  return emulatorRegistryMissTypes.has(resourceType);
}

/** Clear the per-type caches. Test-only helper. */
export function clearReadOnlyPropertiesCache(): void {
  emulatorRegistryMissTypes.clear();
  readOnlyPropertiesCache.clear();
  attributeNamesCache.clear();
  deployAttributeNamesCache.clear();
}

/**
 * Resolve the TOP-LEVEL names `Fn::GetAtt` may read for a resource type: its
 * registry `readOnlyProperties` UNION the writable properties the resource
 * specification also lists as attributes ({@link WRITABLE_GETATT_ATTRIBUTES},
 * issue #3735).
 *
 * Same `undefined` contract as {@link getTopLevelReadOnlyProperties}: when the
 * schema cannot be resolved the answer stays `undefined` ("cannot certify"),
 * NOT the table's names alone — the caller's fail-closed arm masks the whole
 * model there, and certifying a partial set would make that arm's warning
 * ("every imported attribute ... is recorded as masked") untrue.
 *
 * Never throws. The table lookup is one own-property read per call; a type with
 * no table entry gets the cached read-only set itself, and the union is built
 * once per type.
 */
export async function getTopLevelAttributeNames(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  const readOnly = await getTopLevelReadOnlyProperties(resourceType);
  if (readOnly === undefined) return undefined;
  const writable = Object.hasOwn(WRITABLE_GETATT_ATTRIBUTES, resourceType)
    ? WRITABLE_GETATT_ATTRIBUTES[resourceType]
    : undefined;
  if (!writable || writable.length === 0) return readOnly;
  const cached = attributeNamesCache.get(resourceType);
  if (cached) return cached;
  const names: ReadonlySet<string> = new Set([...readOnly, ...writable]);
  attributeNamesCache.set(resourceType, names);
  return names;
}

/**
 * Per-type union built by {@link getTopLevelDeployAttributeNames}, built once
 * per type and cleared with the other caches.
 */
const deployAttributeNamesCache = new Map<string, ReadonlySet<string>>();

/**
 * The names a Cloud Control DEPLOY records in the clear (issue #2925):
 * {@link getTopLevelAttributeNames} plus the writable `Fn::GetAtt` attributes
 * whose attribute and property shapes differ
 * ({@link SHAPE_MISMATCHED_GETATT_ATTRIBUTES}). The import masks those (it
 * cannot vouch the model value is what `Fn::GetAtt` returns); the deploy keeps
 * them, as it did before the narrowing, because a template CloudFormation
 * accepts reads them — `AWS::DocDB::DBCluster` `Port` from CDK's
 * `allowDefaultPortFrom` — and masking would refuse it. Same `undefined`
 * contract.
 */
export async function getTopLevelDeployAttributeNames(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  const certified = await getTopLevelAttributeNames(resourceType);
  if (certified === undefined) return undefined;
  const mismatched = Object.hasOwn(SHAPE_MISMATCHED_GETATT_ATTRIBUTES, resourceType)
    ? SHAPE_MISMATCHED_GETATT_ATTRIBUTES[resourceType]
    : undefined;
  if (!mismatched || mismatched.length === 0) return certified;
  const cached = deployAttributeNamesCache.get(resourceType);
  if (cached) return cached;
  const names: ReadonlySet<string> = new Set([...certified, ...mismatched]);
  deployAttributeNamesCache.set(resourceType, names);
  return names;
}

/**
 * Resolve the TOP-LEVEL `readOnlyProperties` names for a resource type. NOT
 * the full `Fn::GetAtt` set — see {@link getTopLevelAttributeNames}.
 *
 * Returns `undefined` when the schema could not be resolved — a missing
 * `cloudformation:DescribeType` permission, an exhausted throttle retry, or a
 * type with no registry entry at all (under `--aws-emulator`, one the committed
 * snapshot lacks too). Callers MUST treat `undefined` as "cannot
 * certify" rather than as "none": the two are different answers and this
 * function is the only place that can still tell them apart.
 *
 * Never throws.
 */
export function getTopLevelReadOnlyProperties(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  // A type with no registry entry (`Custom::*`, the `AWS::CDK::Metadata`
  // sentinel) can only produce a failed DescribeType plus a misleading "grant
  // cloudformation:DescribeType" warning, so it short-circuits — but to
  // `undefined`, NOT to the empty set the write-only sibling returns here. The
  // sibling's answer is "this type has no write-only properties", which is true
  // for a schema-less type. The answer THIS function would be giving is "this
  // type has no attributes", which is not: cdkd simply has no schema to read.
  if (hasNoRegistrySchema(resourceType)) {
    return Promise.resolve(undefined);
  }
  return readOnlySchemaPaths(resourceType).then((schema) => schema?.topLevel);
}

/**
 * The EXACT read-only positions of a resource type, as dotted drift paths
 * (`UpdateTime`, `Endpoint.Address`), for `cdkd drift` (go-to-k/cdkd#6485).
 * A Cloud Control model carries them, so a deploy's observed baseline records
 * them, and a timestamp among them changes on every update: comparing it read
 * the change as drift, and `--revert` sent it back in a patch Cloud Control
 * refuses (`readOnlyProperties ... cannot be updated`). CloudFormation drift
 * compares only what a template can declare, which a read-only position is not.
 *
 * Unlike {@link getTopLevelReadOnlyProperties} there is no reduction: skipping
 * `Endpoint` for a read-only `Endpoint/Address` would hide a writable sibling.
 * A pointer through an array (`*`) or naming a key that holds a `.` is left
 * out, since a dotted path cannot spell it; the drift comparator strips an
 * array one from each list element instead (go-to-k/cdkd#8077). Same
 * `undefined` contract and cache; never throws.
 */
export function getReadOnlyPropertyPaths(
  resourceType: string
): Promise<readonly string[] | undefined> {
  if (hasNoRegistrySchema(resourceType)) {
    return Promise.resolve(undefined);
  }
  // go-to-k/cdkd#8009: a FAILED lookup answers from the committed every-type
  // snapshot, never "no read-only path". Read as none, the Cloud Control
  // update carry dropped a nested read-only member (#6553) and AWS refused
  // the update, and drift compared read-only positions. The snapshot answer
  // is not cached, so a later live lookup still wins. Only this exact-paths
  // reader takes it: the top-level certifications above feed redaction and
  // uniqueness decisions whose `undefined` arm is their documented answer.
  // An AWS Emulator registry miss is the exception (go-to-k/cdkd#8366): no
  // live schema will ever answer, so every reader takes the snapshot.
  return readOnlySchemaPaths(resourceType).then(
    (schema) => schema?.paths ?? getSnapshotReadOnlyPropertyPaths(resourceType)
  );
}

/**
 * {@link getReadOnlyPropertyPaths} without a `DescribeType` call
 * (go-to-k/cdkd#8661): a lookup this run already made or started answers,
 * else the committed snapshot. For a comparison on a path that must not add an
 * AWS call (`deployment/expected-baseline.ts`). Never throws.
 */
export async function getReadOnlyPropertyPathsWithoutLookup(
  resourceType: string
): Promise<readonly string[] | undefined> {
  if (hasNoRegistrySchema(resourceType)) return undefined;
  const cached = readOnlyPropertiesCache.get(resourceType);
  const live = cached === undefined ? undefined : await cached.catch(() => undefined);
  return live?.paths ?? getSnapshotReadOnlyPropertyPaths(resourceType);
}

/**
 * The exact read-only drift paths cdkd's committed registry snapshot holds
 * for `resourceType` (go-to-k/cdkd#8009), or `undefined` when it does not
 * carry the type. The answer for a FAILED live lookup only. Read through the
 * same {@link readOnlyPathsFromSegments} as the live schema, so the two
 * cannot spell one schema differently.
 *
 * The snapshot module is loaded on first use, never at startup: only a
 * failed lookup reads it, so an ordinary run never evaluates it. Never throws.
 */
async function getSnapshotReadOnlyPropertyPaths(
  resourceType: string
): Promise<readonly string[] | undefined> {
  return (await getSnapshotReadOnlySchemaPaths(resourceType))?.paths;
}

/** {@link getSnapshotReadOnlyPropertyPaths} with the top-level names too. Never throws. */
async function getSnapshotReadOnlySchemaPaths(
  resourceType: string
): Promise<ReadOnlySchemaPaths | undefined> {
  let snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>;
  try {
    snapshot = (await import('./read-only-snapshot.generated.js')).READ_ONLY_PATHS_SNAPSHOT;
  } catch {
    return undefined;
  }
  const segments = snapshot.get(resourceType);
  if (segments === undefined) return undefined;
  getLogger()
    .child('ReadOnlyProperties')
    .debug(
      `Using cdkd's bundled read-only snapshot for ${displaySafe(resourceType, { asciiOnly: true })}: ` +
        `the cloudformation:DescribeType lookup failed.`
    );
  return readOnlyPathsFromSegments(segments);
}

function readOnlySchemaPaths(resourceType: string): Promise<ReadOnlySchemaPaths | undefined> {
  const cached = readOnlyPropertiesCache.get(resourceType);
  if (cached) {
    return cached;
  }
  // The RECOVERED promise is what goes in the cache, and the handler deletes
  // its own entry — that deletion, not the shape of what is stored, is what
  // keeps a failure from being cached. Storing the raw promise instead would
  // hand a REJECTION to any second caller that arrived inside the failure
  // window, out of a function documented never to throw (see the header).
  const entry = fetchTopLevelReadOnlyProperties(resourceType).catch(async (error) => {
    if (isAwsEmulatorRegistryMiss(error)) {
      // go-to-k/cdkd#8366: the emulator's registry lacks the type or answers a
      // stub, the same for the whole run, so the committed snapshot (AWS's
      // registry) answers every reader and stays cached. `undefined` only for
      // a type the snapshot does not carry. Never set against real AWS.
      emulatorRegistryMissTypes.add(resourceType);
      return getSnapshotReadOnlySchemaPaths(resourceType);
    }
    if (!isDefinitiveRefusal(error)) readOnlyPropertiesCache.delete(resourceType);
    const message = describeAwsFailure(error).detail;
    getLogger()
      .child('ReadOnlyProperties')
      .debug(
        // SANITISED for the reason `cloud-control-provider.ts` states at its
        // own promoted lines: `resourceType` is the template's `Type`, which
        // cdkd never validates, and a `--verbose` run renders this to a
        // terminal. Found by that file's sanitisation fence, which asserts
        // over every debug call and so reached one module further than the
        // finding that prompted it.
        `Failed to resolve read-only properties for ${displaySafe(resourceType, { asciiOnly: true })} via ` +
          `cloudformation:DescribeType (${message}).`
      );
    return undefined;
  });
  readOnlyPropertiesCache.set(resourceType, entry);
  return entry;
}

/**
 * Fetch + parse the type's read-only properties. THROWS on a DescribeType
 * failure — the caller catches, reports `undefined`, and declines to cache.
 */
async function fetchTopLevelReadOnlyProperties(resourceType: string): Promise<ReadOnlySchemaPaths> {
  const logger = getLogger().child('ReadOnlyProperties');
  const response = await describeTypeWithThrottleRetry(resourceType);

  // A response carrying no Schema is a SUCCESSFUL lookup of "no attributes" —
  // the same reading the write-only sibling applies to the same shape. Schema
  // entries are JSON pointers ("/properties/Foo", nested "/properties/Foo/Bar");
  // the parse is the one the committed snapshot is captured with
  // (go-to-k/cdkd#8009).
  const parsed = readOnlyPathsFromSegments(
    response.Schema
      ? parseReadOnlyPropertyPointers(
          (JSON.parse(response.Schema) as { readOnlyProperties?: unknown }).readOnlyProperties
        )
      : []
  );

  logger.debug(
    `Resolved ${parsed.topLevel.size} top-level read-only properties for ${displaySafe(resourceType, { asciiOnly: true })}` +
      (parsed.topLevel.size > 0 ? `: ${[...parsed.topLevel].join(', ')}` : '')
  );
  return parsed;
}
