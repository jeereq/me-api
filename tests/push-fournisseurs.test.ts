import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { aRenouveler, AVANCE_RENOUVELLEMENT, configPush, decoderPubSub, notificationGraphValide, secretValide, urlPush } from '../src/services/PushFournisseurs.js';

const SECRET = 'un-secret-assez-long-123';
const TOPIC = 'projects/mon-projet/topics/gmail-me';

describe('configuration du push', () => {
  it('inactif sans secret, sans https ou avec un secret trop court', () => {
    assert.deepEqual([configPush({}).google, configPush({}).microsoft], [false, false]);
    assert.equal(configPush({ PUBLIC_URL: 'http://localhost:4000', PUSH_SECRET: SECRET }).microsoft, false);
    assert.equal(configPush({ PUBLIC_URL: 'https://api.exemple.app', PUSH_SECRET: 'court' }).microsoft, false);
  });
  it('Outlook n’a besoin que d’une adresse https et du secret', () => {
    const c = configPush({ PUBLIC_URL: 'https://api.exemple.app/', PUSH_SECRET: SECRET });
    assert.equal(c.microsoft, true);
    assert.equal(c.google, false);
    assert.equal(c.base, 'https://api.exemple.app');
  });
  it('Gmail demande en plus un sujet Pub/Sub bien formé', () => {
    assert.equal(configPush({ PUBLIC_URL: 'https://a.app', PUSH_SECRET: SECRET, GMAIL_PUBSUB_TOPIC: TOPIC }).google, true);
    assert.equal(configPush({ PUBLIC_URL: 'https://a.app', PUSH_SECRET: SECRET, GMAIL_PUBSUB_TOPIC: 'mon-sujet' }).google, false);
  });
  it('l’adresse de rappel : le secret pour Gmail, l’identifiant du compte pour Outlook', () => {
    const c = { base: 'https://a.app', secret: 'a b&c' };
    assert.equal(urlPush(c, 'google'), 'https://a.app/api/push/google?jeton=a%20b%26c');
    assert.equal(urlPush(c, 'microsoft', 'cl1'), 'https://a.app/api/push/microsoft/cl1');
  });
  it('prend l’adresse de Render à défaut', () => {
    assert.equal(configPush({ RENDER_EXTERNAL_URL: 'https://me.onrender.com', PUSH_SECRET: SECRET }).microsoft, true);
  });
});

describe('secret', () => {
  it('seul le bon secret passe', () => {
    assert.equal(secretValide(SECRET, SECRET), true);
    assert.equal(secretValide('autre-secret-assez-long', SECRET), false);
    assert.equal(secretValide(undefined, SECRET), false);
    assert.equal(secretValide(['x'], SECRET), false);
    assert.equal(secretValide('', ''), false);
  });
});

describe('renouvellement de l’abonnement', () => {
  const maintenant = 1_000_000_000_000;
  const jour = 24 * 3600_000;
  it('crée l’abonnement quand il n’y en a pas', () => {
    assert.equal(aRenouveler(undefined, maintenant, jour), true);
    assert.equal(aRenouveler({ id: '', expireLe: 0 }, maintenant, jour), true);
  });
  it('renouvelle quand il reste moins que la marge, pas avant', () => {
    assert.equal(aRenouveler({ id: 'a', expireLe: maintenant + 2 * jour }, maintenant, AVANCE_RENOUVELLEMENT.MICROSOFT), false);
    assert.equal(aRenouveler({ id: 'a', expireLe: maintenant + jour / 2 }, maintenant, AVANCE_RENOUVELLEMENT.MICROSOFT), true);
    assert.equal(aRenouveler({ id: 'a', expireLe: maintenant - 1 }, maintenant, AVANCE_RENOUVELLEMENT.GOOGLE), true);
  });
  it('attend une heure après un échec, puis réessaie', () => {
    const rate = { id: '', expireLe: 0, essaiLe: maintenant - 10 * 60_000 };
    assert.equal(aRenouveler(rate, maintenant, jour), false);
    assert.equal(aRenouveler({ ...rate, essaiLe: maintenant - 61 * 60_000 }, maintenant, jour), true);
  });
});

describe('lire ce que le fournisseur envoie', () => {
  const pubsub = (o: unknown) => ({ message: { data: Buffer.from(JSON.stringify(o)).toString('base64'), messageId: '1' }, subscription: 's' });
  it('Pub/Sub : l’adresse (en minuscules) et le repère', () => {
    assert.deepEqual(decoderPubSub(pubsub({ emailAddress: 'Paul@Exemple.com', historyId: 987 })), { adresse: 'paul@exemple.com', historyId: '987' });
  });
  it('Pub/Sub : un message illisible ou sans adresse est écarté', () => {
    assert.equal(decoderPubSub(null), null);
    assert.equal(decoderPubSub({ message: { data: '%%%' } }), null);
    assert.equal(decoderPubSub(pubsub({ historyId: 1 })), null);
    assert.equal(decoderPubSub({ message: {} }), null);
  });
  it('Graph : accepté si une notification porte notre secret', () => {
    assert.equal(notificationGraphValide({ value: [{ clientState: SECRET, resource: 'x' }] }, SECRET), true);
    assert.equal(notificationGraphValide({ value: [{ clientState: 'faux' }, { clientState: SECRET }] }, SECRET), true);
  });
  it('Graph : refusé sans secret, avec un mauvais secret ou un corps vide', () => {
    assert.equal(notificationGraphValide({ value: [{ clientState: 'faux' }] }, SECRET), false);
    assert.equal(notificationGraphValide({ value: [{}] }, SECRET), false);
    assert.equal(notificationGraphValide({}, SECRET), false);
    assert.equal(notificationGraphValide(null, SECRET), false);
  });
});
