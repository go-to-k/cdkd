/** Read by exact name, never List: listings are eventually consistent and can omit a live resource. */

const inFlight = new Map<string, number>();
const waiting = new Map<string, Array<() => void>>();

export async function withApiLimit<T>(api: string, max: number, fn: () => Promise<T>): Promise<T> {
  if ((inFlight.get(api) ?? 0) >= max) {
    await new Promise<void>((resolve) => {
      const queue = waiting.get(api) ?? [];
      queue.push(resolve);
      waiting.set(api, queue);
    });
  } else {
    inFlight.set(api, (inFlight.get(api) ?? 0) + 1);
  }
  try {
    return await fn();
  } finally {
    const next = waiting.get(api)?.shift();
    if (next) next();
    else inFlight.set(api, (inFlight.get(api) ?? 1) - 1);
  }
}

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function lookupEachName(
  names: readonly string[],
  api: string,
  concurrency: number,
  lookupOne: (name: string) => Promise<string | undefined>
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  await Promise.all(
    names.map((name) =>
      withApiLimit(api, concurrency, async () => {
        const holder = await lookupOne(name);
        if (holder !== undefined) found.set(name, holder);
      })
    )
  );
  return found;
}

export function isAccessDeniedError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
    ?.httpStatusCode;
  return (
    name === 'AccessDenied' ||
    name === 'AccessDeniedException' ||
    name === 'AuthorizationError' ||
    name === 'UnauthorizedOperation' ||
    status === 403
  );
}
