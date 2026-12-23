import {
  GetDataLakeSettingsCommand,
  type DataLakeSettings,
  type LakeFormationClient,
} from '@aws-sdk/client-lakeformation';

/** One write at a time per Region: the API replaces the whole object and takes no version. */
const regionWrites = new Map<string, Promise<unknown>>();

export async function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const turn = (regionWrites.get(key) ?? Promise.resolve()).then(run, run);
  regionWrites.set(
    key,
    turn.catch(() => undefined)
  );
  return turn;
}

const unmodelled = new WeakMap<DataLakeSettings, readonly string[]>();

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === '') return true;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

function lostMembers(sent: unknown, read: unknown, path: string): string[] {
  if (isEmpty(sent)) return [];
  if (read === undefined) return [path];
  if (Array.isArray(sent)) {
    return sent.flatMap((item, at) => lostMembers(item, (read as unknown[])[at], path));
  }
  if (typeof sent !== 'object') return [];
  return Object.entries(sent as Record<string, unknown>).flatMap(([name, value]) =>
    lostMembers(value, (read as Record<string, unknown>)[name], path ? `${path}.${name}` : name)
  );
}

/**
 * The SDK drops members it does not model, and a put replaces the whole object, so the raw answer
 * is kept to name what a write would lose.
 */
export async function readSettings(
  client: LakeFormationClient,
  catalogId: string
): Promise<DataLakeSettings | undefined> {
  const command = new GetDataLakeSettingsCommand({ CatalogId: catalogId });
  let raw: Uint8Array | undefined;
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const response = result.response as { body?: unknown };
      raw = await client.config.streamCollector(response.body);
      response.body = raw;
      return result;
    },
    { step: 'deserialize', priority: 'low', name: 'cdkdRawDataLakeSettings' }
  );
  const { DataLakeSettings: settings } = await client.send(command);
  if (settings === undefined || raw === undefined) return settings;
  try {
    const sent = JSON.parse(new TextDecoder().decode(raw)) as { DataLakeSettings?: unknown };
    unmodelled.set(settings, [...new Set(lostMembers(sent.DataLakeSettings, settings, ''))]);
  } catch {
    // Not JSON: the SDK read it some other way, so there is nothing to compare.
  }
  return settings;
}

/** Names only: a value can be anything. */
export function unmodelledIn(settings: DataLakeSettings): readonly string[] {
  return unmodelled.get(settings) ?? [];
}
