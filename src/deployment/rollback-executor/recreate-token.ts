import { randomUUID } from 'node:crypto';

/** Minted with the failed op's journal entry, so it is durable before any re-create is sent. */
export function recreateTokenField(): { recreateToken: string } {
  return { recreateToken: randomUUID() };
}
