import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { safeMsg } from '../../utils/display-safe.js';
import { EVENT_TYPE_MEMBERS, nameOfArn, readFraudEntities } from '../frauddetector-model.js';
import type { DirectDelete } from './write-only-delete-parameters.js';

/** Creation times by event type ARN, read before the first delete: a retry finds the event type gone. */
const seenBeforeDelete = new Map<string, { eventType?: string; members: Map<string, string> }>();

/** The handler creates one after another, about 1 s apart as measured, and the event type last. */
const CREATE_GAP_MS = 3_000;

/**
 * No record tells who made an inline entity: AWS takes over a label or an entity type that exists, so
 * one of those counts only when made in this resource's own create. An update refuses a variable that
 * exists, so a newer variable is its own too.
 */
function madeWith(createdTime: string, members: ReadonlyMap<string, string>): Map<string, string> {
  const made = Date.parse(createdTime);
  let floor = made;
  const own = new Map<string, string>();
  for (const [key, time] of [...members].sort(([, a], [, b]) => Date.parse(b) - Date.parse(a))) {
    const at = Date.parse(time);
    if (at > made && key.startsWith('variable/')) own.set(key, time);
    if (!(at <= made && at >= floor - CREATE_GAP_MS)) continue;
    floor = at;
    own.set(key, time);
  }
  return own;
}

/**
 * From the identifier alone, the handler takes every variable, label and entity type of the event
 * type as inline and deletes the ones it only references too (#9003). CloudFormation deletes the
 * inline ones by name, also one it took over.
 */
export const fraudDetectorEventTypeDelete: DirectDelete = {
  applies: () => true,
  run: async ({ region, physicalId, properties, logger, mask }) => {
    const { FraudDetectorClient } = await import('@aws-sdk/client-frauddetector');
    const { deleteEntity, readEventType } =
      await import('../providers/frauddetector-detector/api.js');
    const { deleteOwned, readByKey, shownKeys, unprovenAmong } =
      await import('../providers/frauddetector-detector/ownership.js');
    const { entityKey } = await import('../providers/frauddetector-detector/model.js');
    const client = new FraudDetectorClient({ ...ambientClientDefaults(), region });
    const api = { client, creator: client };
    const name = nameOfArn(physicalId);
    try {
      const inline = EVENT_TYPE_MEMBERS.flatMap(([key, kind]) =>
        (readFraudEntities(properties?.[key], kind) ?? []).filter((m) => m.inline).map(entityKey)
      );
      const live = await readEventType(api, name);
      let seen = seenBeforeDelete.get(physicalId);
      if (seen === undefined) {
        seen = { ...(live?.createdTime && { eventType: live.createdTime }), members: new Map() };
        for (const key of live === undefined ? [] : inline) {
          const { createdTime } = (await readByKey(api, key)) ?? {};
          if (createdTime !== undefined) seen.members.set(key, createdTime);
        }
        seen.members = madeWith(live?.createdTime ?? '', seen.members);
        seenBeforeDelete.set(physicalId, seen);
      }
      const replaced = live !== undefined && live.createdTime !== seen.eventType;
      if (live !== undefined && !replaced) await deleteEntity(api, 'event-type', name);
      const kept = replaced
        ? [`event-type/${name}`, ...seen.members.keys()]
        : (await deleteOwned(api, seen.members)).kept;
      kept.push(...(await unprovenAmong(api, inline, seen.members)));
      seenBeforeDelete.delete(physicalId);
      if (kept.length > 0) {
        logger.warn(
          safeMsg`Fraud Detector event type ${mask(name)}: left ${shownKeys(kept, mask)} in place: ` +
            `another resource uses it, or cdkd cannot show that it created it. Delete it yourself if nothing needs it`
        );
      }
    } finally {
      client.destroy();
    }
  },
};
