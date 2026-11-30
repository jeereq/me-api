import { timingSafeEqual } from 'crypto';

/**
 * Le push des fournisseurs : Gmail (Pub/Sub) et Outlook (abonnements Microsoft Graph) préviennent le serveur dès qu'un mail
 * arrive, au lieu d'attendre qu'il regarde. La notification ne contient rien d'utile en elle-même : elle sert à relire la boîte
 * tout de suite. Inactif tant que `PUSH_SECRET` (et, pour Gmail, `GMAIL_PUBSUB_TOPIC`) ne sont pas réglés : le serveur continue
 * alors de regarder les boîtes lui-même, comme avant.
 */

/** L'abonnement d'une boîte chez le fournisseur : son identifiant, et quand il expire (ms). `essaiLe` : dernière tentative ratée. */
export type AbonnementPush = { id: string; expireLe: number; essaiLe?: number };

export type ConfigPush = { base: string; secret: string; topic: string; google: boolean; microsoft: boolean };

const HEURE = 3600_000;
/** Microsoft : un abonnement de boîte mail dure 4230 minutes au plus ; on demande un peu moins. */
export const DUREE_ABONNEMENT_MS = 4000 * 60_000;
/** On renouvelle quand il reste moins de cela : le renouvellement passe par la synchro de 15 minutes, large marge. */
export const AVANCE_RENOUVELLEMENT = { GOOGLE: 2 * 24 * HEURE, MICROSOFT: 24 * HEURE } as const;

export function configPush(env: Record<string, string | undefined> = process.env): ConfigPush {
  const base = (env.PUBLIC_URL || env.ADRESSE_PUBLIQUE || env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  const secret = (env.PUSH_SECRET || '').trim();
  const topic = (env.GMAIL_PUBSUB_TOPIC || '').trim();
  // Les fournisseurs n'appellent qu'une adresse publique en https ; le secret doit être long pour ne pas se deviner.
  const pret = /^https:\/\//.test(base) && secret.length >= 16;
  return { base, secret, topic, google: pret && /^projects\/[^/]+\/topics\/[^/]+$/.test(topic), microsoft: pret };
}

/** Où le fournisseur frappe. Le secret passe dans l'adresse pour Pub/Sub, qui ne signe pas ses requêtes autrement. */
export const urlPush = (c: Pick<ConfigPush, 'base' | 'secret'>, fournisseur: 'google' | 'microsoft', integrationId?: string) =>
  fournisseur === 'google' ? `${c.base}/api/push/google?jeton=${encodeURIComponent(c.secret)}` : `${c.base}/api/push/microsoft/${encodeURIComponent(integrationId ?? '')}`;

export function secretValide(recu: unknown, secret: string): boolean {
  if (typeof recu !== 'string' || !secret) return false;
  const a = Buffer.from(recu);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Faut-il (re)créer l'abonnement ? Pas juste après un échec : on réessaie dans une heure, pas toutes les 15 minutes. */
export function aRenouveler(p: AbonnementPush | undefined, maintenant: number, avance: number): boolean {
  if (p?.essaiLe && maintenant - p.essaiLe < HEURE) return false;
  return !p?.id || p.expireLe - maintenant < avance;
}

/** Le message Pub/Sub de Gmail : `{ message: { data: base64({ emailAddress, historyId }) } }`. */
export function decoderPubSub(corps: unknown): { adresse: string; historyId: string } | null {
  const data = (corps as { message?: { data?: unknown } } | null)?.message?.data;
  if (typeof data !== 'string') return null;
  try {
    const j = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as { emailAddress?: unknown; historyId?: unknown };
    return typeof j.emailAddress === 'string' && j.emailAddress ? { adresse: j.emailAddress.toLowerCase(), historyId: String(j.historyId ?? '') } : null;
  } catch {
    return null;
  }
}

/** Une notification Graph est de nous si son `clientState` est le secret (posé à la création de l'abonnement). */
export function notificationGraphValide(corps: unknown, secret: string): boolean {
  const liste = (corps as { value?: { clientState?: unknown }[] } | null)?.value;
  return Array.isArray(liste) && liste.some((n) => secretValide(n?.clientState, secret));
}
