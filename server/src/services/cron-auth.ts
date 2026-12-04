import { OAuth2Client } from 'google-auth-library';
import type { Config } from '../config.js';

const client = new OAuth2Client();

/** Cloud Scheduler calls cron routes with a Google-signed OIDC token. Audience must match CRON_AUDIENCE. */
export async function verifyCronToken(config: Config, token: string): Promise<boolean> {
  if (!config.CRON_AUDIENCE) return false;
  try {
    const ticket = await client.verifyIdToken({ idToken: token, audience: config.CRON_AUDIENCE });
    const p = ticket.getPayload();
    if (!p) return false;
    if (config.CRON_SERVICE_ACCOUNT && (p.email !== config.CRON_SERVICE_ACCOUNT || !p.email_verified)) return false;
    return true;
  } catch {
    return false;
  }
}
