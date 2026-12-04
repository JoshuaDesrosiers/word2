import Stripe from 'stripe';
import type { Config } from '../config.js';
import { E } from '../plugins/errors.js';

/** Lazy client: payment routes answer 503 payments_unconfigured until STRIPE_SECRET_KEY is set. */
export function makeStripe(config: Config): () => Stripe {
  let client: Stripe | null = null;
  return () => {
    if (!config.STRIPE_SECRET_KEY) throw E.unconfigured();
    client ??= new Stripe(config.STRIPE_SECRET_KEY);
    return client;
  };
}
