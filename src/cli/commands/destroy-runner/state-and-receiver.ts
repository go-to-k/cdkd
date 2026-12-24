import { deleteSignalReceiver } from '../../../deployment/deploy-engine/signal-receiver.js';
import { noEchoMacKeyRetireNotes } from '../../../deployment/noecho-mac-key-retire.js';
import { type ExportsRemoval, removeStackRecord } from '../../../state/stack-record-removal.js';
import { mayPublishImportedExports } from './helpers.js';
import type { DeleteResourceFrame } from './delete-resource.js';

export async function deleteStateAndReceiver(
  frame: Pick<DeleteResourceFrame, 'ctx' | 'state' | 'stackName' | 'logger' | 'destroyAwsClients'>,
  region: string,
  deletedKeys: ReadonlySet<string> = new Set(),
  exportsDropped?: Promise<ExportsRemoval>
): ReturnType<typeof removeStackRecord> {
  const { ctx, state, stackName, logger } = frame;
  if (typeof state.signalReceiverStackId === 'string') {
    await deleteSignalReceiver(
      (frame.destroyAwsClients ?? ctx.baseAwsClients).cloudFormation,
      state.signalReceiverStackId,
      logger
    );
  }
  const removal = await removeStackRecord(
    ctx.stateBackend,
    ctx.exportIndexStore,
    { stackName, region, mayPublish: mayPublishImportedExports(state), exportsDropped },
    deletedKeys.size > 0 ? { deletedKeys } : undefined
  );
  logger.debug('State deleted');
  const notes = await noEchoMacKeyRetireNotes(
    state,
    region,
    {
      list: () => ctx.stateBackend.listStacks(),
      read: async (name, stackRegion) =>
        (await ctx.stateBackend.getState(name, stackRegion, { readOnly: true }))?.state,
    },
    (message) => logger.debug(message)
  );
  for (const note of notes) logger.info(note);
  return removal;
}
