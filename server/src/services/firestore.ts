import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import type { Ctx, Flags, NotifyCounts, Realtime } from '../ctx.js';
import { countsFor } from './notify.js';
import { firebaseApp } from './firebase.js';
import { sendPending, type PushSender } from './push.js';

/** Firestore nudges only: `system/status` (maintenance banner) and `notify/{uid}` (unread counters). Never content. */
export function createRealtime(projectId: string): Realtime {
  const fs = getFirestore(firebaseApp(projectId));
  return {
    async setStatus(status) {
      await fs.doc('system/status').set({ ...status, updatedAt: FieldValue.serverTimestamp() });
    },
    async setNotify(uid: string, c: NotifyCounts) {
      await fs.doc(`notify/${uid}`).set({ ...c, updatedAt: FieldValue.serverTimestamp() });
    },
  };
}

export const noopRealtime: Realtime = { async setStatus() {}, async setNotify() {} };

/** Recompute the unread counters in Firestore for these users. Best effort: never fails the request. */
export async function pushCounts(c: Pick<Ctx, 'db' | 'realtime' | 'config'> & { messaging?: PushSender }, userIds: (string | null | undefined)[]): Promise<void> {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))];
  await Promise.all(
    ids.map(async (id) => {
      try {
        const u = await c.db.query<{ firebase_uid: string | null }>('SELECT firebase_uid FROM users WHERE id = $1', [id]);
        const uid = u.rows[0]?.firebase_uid;
        if (uid) await c.realtime.setNotify(uid, await countsFor(c.db, id));
      } catch {
        /* a nudge, not a source of truth */
      }
    }),
  );
  await sendPending(c, ids); // after commit; never throws. Awaited because Cloud Run throttles CPU once the response is sent
}

/** Mirror maintenance + features to `system/status` for the realtime banner. */
export async function publishStatus(c: Pick<Ctx, 'realtime' | 'now'>, f: Flags): Promise<void> {
  try {
    await c.realtime.setStatus({ mode: f.maintenance.mode, message: f.maintenance.message, until: f.maintenance.until, features: f.features });
  } catch {
    /* best effort */
  }
}

