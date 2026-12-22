/** `LEAK_BODY` must be one V8 quotes in its parse error, else the absence assertions are vacuous. */
import { expect } from 'vite-plus/test';

export const LEAK_TOKEN = 'hunter2';
export const LEAK_BODY = '{"password":hunter2SECRET,"x":1}';

export const LEAK_BODY_BYTES = Buffer.byteLength(LEAK_BODY, 'utf8');

export function expectV8QuotesLeakToken(body: string = LEAK_BODY): void {
  let v8: unknown;
  try {
    JSON.parse(body);
  } catch (e) {
    v8 = e;
  }
  expect((v8 as Error).message).toContain(LEAK_TOKEN);
}

export function causeChainText(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    parts.push(e.name, e.message, String(e.stack));
  }
  return parts.join('\n');
}

export function loggedText(fn: { mock: { calls: unknown[][] } }): string {
  return fn.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
}

export function expectLeakTokenOnlyAtDebug(logger: {
  debug: { mock: { calls: unknown[][] } };
  info: { mock: { calls: unknown[][] } };
  warn: { mock: { calls: unknown[][] } };
  error: { mock: { calls: unknown[][] } };
}): void {
  expect(loggedText(logger.debug)).toContain(LEAK_TOKEN);
  for (const fn of [logger.info, logger.warn, logger.error]) {
    expect(loggedText(fn)).not.toContain(LEAK_TOKEN);
  }
}
