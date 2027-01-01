import { describe, it, expect, vi } from 'vite-plus/test';
import {
  memoizeCrossStackStateReads,
  producerPublishesSecretExpression,
} from '../../../../src/cli/commands/scrub.js';
import type { S3StateBackend } from '../../../../src/state/s3-state-backend.js';

const NUL = String.fromCharCode(0);

const A = { stack: `Evil${NUL}us-east-1`, region: 'ap-northeast-1' } as const;
const B = { stack: 'Evil', region: `us-east-1${NUL}ap-northeast-1` } as const;

describe('memoizeCrossStackStateReads keys records injectively', () => {
  it('the planted pair is one a SEPARATOR merges', () => {
    const naive = (s: string, r: string): string => `${s}${NUL}${r}`;
    expect(naive(A.stack, A.region)).toBe(naive(B.stack, B.region));
  });

  it('two straddling queries do NOT share a promise', async () => {
    const getState = vi.fn(async (stackName: string, region: string) => ({
      state: { stackName, region },
    }));
    const backend = { getState, listStacks: vi.fn() } as unknown as S3StateBackend;

    const view = memoizeCrossStackStateReads(backend);
    const first = view.getState(A.stack, A.region);
    const second = view.getState(B.stack, B.region);

    expect(second).not.toBe(first);
    expect(getState).toHaveBeenCalledTimes(2);

    const [resolvedA, resolvedB] = await Promise.all([first, second]);
    expect(resolvedA).not.toEqual(resolvedB);
    expect(resolvedA).toMatchObject({ state: { stackName: A.stack, region: A.region } });
    expect(resolvedB).toMatchObject({ state: { stackName: B.stack, region: B.region } });
  });

  it('an identical repeat DOES share a promise, so the memo still memoizes', () => {
    const getState = vi.fn(async () => ({ state: {} }));
    const backend = { getState, listStacks: vi.fn() } as unknown as S3StateBackend;

    const view = memoizeCrossStackStateReads(backend);
    expect(view.getState(A.stack, A.region)).toBe(view.getState(A.stack, A.region));
    expect(getState).toHaveBeenCalledTimes(1);
  });
});

describe("the re-export chain walk's visited set keys coordinates injectively", () => {
  const templateWith = (
    name: string,
    value: unknown
  ): { Outputs: Record<string, unknown> } => ({
    Outputs: { [name]: { Value: value, Export: { Name: name } } },
  });

  it('a hop is NOT skipped because another coordinate straddles the separator', () => {
    const seedStack = `Evil${NUL}Export`;
    const hopStack = 'Evil';
    const hopKey = `Export${NUL}Two`;

    const templates = new Map<string, unknown>([
      [seedStack, [{ template: templateWith('Two', { 'Fn::ImportValue': hopKey }) }]],
      [hopStack, [{ template: templateWith(hopKey, '{{resolve:secretsmanager:db:SecretString:password}}') }]],
    ]);
    const exportOwners = new Map([[hopKey, [{ stack: hopStack, region: undefined }]]]);

    const verdict = producerPublishesSecretExpression(
      templates as never,
      exportOwners,
      seedStack,
      'Two'
    );

    expect(verdict.kind).not.toBe('no');
  });

  it('the two coordinates really did collide under the old separator', () => {
    const naive = (s: string, k: string): string => `${s}${NUL}${k}`;
    expect(naive(`Evil${NUL}Export`, 'Two')).toBe(naive('Evil', `Export${NUL}Two`));
  });
});
