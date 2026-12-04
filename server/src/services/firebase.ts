import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type { FirebaseLike, Role } from '../ctx.js';

export function firebaseApp(projectId: string) {
  return getApps()[0] ?? initializeApp({ projectId });
}

/** firebase-admin with Application Default Credentials (Cloud Run service account, or `gcloud auth application-default login` locally). */
export function createFirebase(projectId: string): FirebaseLike {
  const auth = getAuth(firebaseApp(projectId));
  return {
    async verifyIdToken(token, checkRevoked = false) {
      const d = await auth.verifyIdToken(token, checkRevoked);
      return { uid: d.uid, email: d.email, name: d.name as string | undefined, picture: d.picture, auth_time: d.auth_time };
    },
    async setRole(uid: string, role: Role) {
      await auth.setCustomUserClaims(uid, { role });
    },
    async revokeTokens(uid) {
      await auth.revokeRefreshTokens(uid);
    },
    async deleteUser(uid) {
      await auth.deleteUser(uid);
    },
  };
}
