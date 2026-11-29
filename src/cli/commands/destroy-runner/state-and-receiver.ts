import { deleteSignalReceiver } from '../../../deployment/deploy-engine/signal-receiver.js';
import { noEchoMacKeyRetireNotes } from '../../../deployment/noecho-mac-key-retire.js';
import type { DeleteResourceFrame } from './delete-resource.js';

/**
 * A finished destroy's last step: the stack's CloudFormation signal receiver
 * (go-to-k/cdkd#6705; best-effort, a failure warns with the delete-stack
 * command), then the state record. `true` once the record is deleted.
 * go-to-k/cdkd#7270: when the record held NoEcho value MACs and no other
 * stack of the state bucket in the region holds one under that key any more,
 * says the key stays and how to retire it (the count runs only then).
 */
export async function deleteStateAndReceiver(
  frame: Pick<DeleteResourceFrame, 'ctx' | 'state' | 'stackName' | 'logger' | 'destroyAwsClients'>,
  region: string
): Promise<true> {
  const { ctx, state, stackName, logger } = frame;
  if (typeof state.signalReceiverStackId === 'string') {
    await deleteSignalReceiver(
      (frame.destroyAwsClients ?? ctx.baseAwsClients).cloudFormation,
      state.signalReceiverStackId,
      logger
    );
  }
  await ctx.stateBackend.deleteState(stackName, region);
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
  return true;
}
