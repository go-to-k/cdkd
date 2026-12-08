/**
 * go-to-k/cdkd#7885: `readCurrentState` reads two members it used to leave
 * out, `DurableConfig.KMSKeyArn` and `FileSystemConfigs[].S3FilesConfig`. An
 * `observedProperties` baseline captured before that lacks them, so the first
 * `cdkd drift` after upgrading reported each as added out of band, and
 * `drift --revert` sent the baseline's absence as a removal: a reset of the
 * durable-state key to an AWS-owned one.
 *
 * {@link completeLegacyReadbackBaseline} is the provider's
 * `canonicalizeDriftPair`: it completes such a baseline, and only where the
 * baseline's shape proves it legacy (the contract on `canonicalizeDriftPair`):
 *
 * - `DurableConfig.KMSKeyArn`: the template declares a key, which every
 *   capture since the fix holds. It is completed with the DECLARED value, so a
 *   key removed or swapped live stays drift, except where AWS holds a key and
 *   the template names it some other way than its key ARN (an alias ARN reads
 *   back resolved): then with the live key, as the declared spelling can never
 *   equal it. A template-born baseline (no `observedProperties`) holding that
 *   declared alias ARN takes the live key for the same reason.
 * - `FileSystemConfigs[i].S3FilesConfig`: AWS reports it on every S3 Files
 *   mount, declared or not, and never on another mount, so a baseline element
 *   lacking it beside a live element on the same mount holds it in no current
 *   capture. It is completed with the declared `DirectS3Read`, else the live
 *   one.
 *
 * Nothing is dropped from the readback, and both inputs come back by identity
 * when nothing applies.
 */
export function completeLegacyReadbackBaseline(
  _resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  let completed = baseline;

  const durable = completedDurableConfig(
    baseline['DurableConfig'],
    aws['DurableConfig'],
    properties['DurableConfig']
  );
  if (durable !== undefined) completed = { ...completed, DurableConfig: durable };

  const mounts = completedFileSystemConfigs(
    baseline['FileSystemConfigs'],
    aws['FileSystemConfigs'],
    properties['FileSystemConfigs']
  );
  if (mounts !== undefined) completed = { ...completed, FileSystemConfigs: mounts };

  return Promise.resolve({ baseline: completed, aws });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A KMS key ARN (not an alias ARN): the spelling `DurableConfig` reads back. */
const KMS_KEY_ARN = /^arn:[^:]+:kms:[^:]*:[^:]*:key\/./;

function completedDurableConfig(
  baseline: unknown,
  aws: unknown,
  declared: unknown
): Record<string, unknown> | undefined {
  if (!isRecord(baseline) || !isRecord(declared)) return undefined;
  const declaredKey = declared['KMSKeyArn'];
  if (typeof declaredKey !== 'string' || declaredKey === '') return undefined;
  const liveKey = isRecord(aws) ? aws['KMSKeyArn'] : undefined;
  // AWS holds a key the declared spelling (an alias ARN) can never equal.
  const resolved =
    typeof liveKey === 'string' && liveKey !== '' && !KMS_KEY_ARN.test(declaredKey)
      ? liveKey
      : undefined;
  const recorded = baseline['KMSKeyArn'];
  if (recorded == null) return { ...baseline, KMSKeyArn: resolved ?? declaredKey };
  // A template-born baseline (a record with no `observedProperties`) holds the
  // declared spelling itself.
  if (resolved !== undefined && recorded === declaredKey) {
    return { ...baseline, KMSKeyArn: resolved };
  }
  return undefined;
}

function completedFileSystemConfigs(
  baseline: unknown,
  aws: unknown,
  declared: unknown
): unknown[] | undefined {
  if (!Array.isArray(baseline) || !Array.isArray(aws)) return undefined;
  let changed = false;
  const out = baseline.map((element: unknown, i) => {
    const live: unknown = aws[i];
    if (!isRecord(element) || !isRecord(live)) return element;
    if (element['S3FilesConfig'] !== undefined || !isRecord(live['S3FilesConfig'])) return element;
    if (element['Arn'] !== live['Arn'] || element['LocalMountPath'] !== live['LocalMountPath']) {
      return element;
    }
    const declaredElement: unknown = Array.isArray(declared) ? declared[i] : undefined;
    const declaredConfig = isRecord(declaredElement) ? declaredElement['S3FilesConfig'] : undefined;
    const declaredRead = isRecord(declaredConfig) ? declaredConfig['DirectS3Read'] : undefined;
    changed = true;
    return {
      ...element,
      S3FilesConfig:
        typeof declaredRead === 'string' ? { DirectS3Read: declaredRead } : live['S3FilesConfig'],
    };
  });
  return changed ? out : undefined;
}
