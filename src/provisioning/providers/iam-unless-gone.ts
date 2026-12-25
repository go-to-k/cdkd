import { NoSuchEntityException } from '@aws-sdk/client-iam';

/** For a removal: the update being undone may have failed before it added the entry. */
export async function unlessGone(remove: () => Promise<unknown>): Promise<void> {
  try {
    await remove();
  } catch (error) {
    if (!(error instanceof NoSuchEntityException)) throw error;
  }
}
