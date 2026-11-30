import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { BOOT, evenementsDepuis, quoiEquipe, TempsReel } from '../src/services/TempsReel.js';

describe('temps réel : le journal d’un compte', () => {
  beforeEach(() => TempsReel._vider());

  it('la première demande renvoie le repère sans attendre', async () => {
    const r = await TempsReel.attendre('u1', undefined, undefined);
    assert.deepEqual(r.quoi, []);
    assert.equal(r.boot, BOOT);
    assert.equal(typeof r.n, 'number');
  });

  it('un événement arrivé pendant l’attente la termine tout de suite', async () => {
    const { n } = await TempsReel.attendre('u1', undefined, undefined);
    const attente = TempsReel.attendre('u1', BOOT, n, undefined, 5000);
    TempsReel.publier('u1', 'mails');
    const r = await attente;
    assert.deepEqual(r.quoi, ['mails']);
    assert.ok(r.n > n);
  });

  it('un événement arrivé entre deux demandes est rendu à la suivante, une seule fois', async () => {
    const { n } = await TempsReel.attendre('u1', undefined, undefined);
    TempsReel.publier('u1', 'notifs');
    TempsReel.publier('u1', 'notifs');
    TempsReel.publier('u1', 'mails');
    const r = await TempsReel.attendre('u1', BOOT, n, undefined, 5000);
    assert.deepEqual(r.quoi.sort(), ['mails', 'notifs']);
    const apres = await TempsReel.attendre('u1', BOOT, r.n, undefined, 20);
    assert.deepEqual(apres.quoi, []);
  });

  it('les événements d’un compte ne réveillent pas les autres', async () => {
    const { n } = await TempsReel.attendre('u2', undefined, undefined);
    TempsReel.publier('u1', 'mails');
    const r = await TempsReel.attendre('u2', BOOT, n, undefined, 20);
    assert.deepEqual(r.quoi, []);
  });

  it('sans événement, l’attente rend la main à l’échéance', async () => {
    const { n } = await TempsReel.attendre('u1', undefined, undefined);
    const t = Date.now();
    const r = await TempsReel.attendre('u1', BOOT, n, undefined, 40);
    assert.deepEqual(r.quoi, []);
    assert.ok(Date.now() - t >= 30);
    assert.deepEqual(TempsReel.connectes(), []);
  });

  it('un serveur redémarré dit à l’app de tout relire', async () => {
    const r = await TempsReel.attendre('u1', 'ancien-demarrage', 12, undefined, 20);
    assert.deepEqual(r.quoi, ['tout']);
    assert.equal(r.boot, BOOT);
  });

  it('une app qui coupe libère son attente', async () => {
    const { n } = await TempsReel.attendre('u1', undefined, undefined);
    const stop = new AbortController();
    const attente = TempsReel.attendre('u1', BOOT, n, stop.signal, 60_000);
    assert.deepEqual(TempsReel.connectes(), ['u1']);
    stop.abort();
    assert.deepEqual((await attente).quoi, []);
    assert.deepEqual(TempsReel.connectes(), []);
  });

  it('au plus six attentes ouvertes par compte : la plus ancienne est relâchée', async () => {
    const { n } = await TempsReel.attendre('u1', undefined, undefined);
    const stops = Array.from({ length: 7 }, () => new AbortController());
    const attentes = stops.map((s) => TempsReel.attendre('u1', BOOT, n, s.signal, 60_000));
    const premiere = await Promise.race([attentes[0], new Promise((r) => setTimeout(() => r('encore ouverte'), 50))]);
    assert.notEqual(premiere, 'encore ouverte');
    for (const s of stops) s.abort();
    await Promise.all(attentes);
  });

  it('un journal débordé demande de tout relire', () => {
    const journal = Array.from({ length: 30 }, (_, i) => ({ n: 100 + i, quoi: 'mails' }));
    assert.deepEqual(evenementsDepuis(journal, 50), ['tout']);
    assert.deepEqual(evenementsDepuis(journal, 120), ['mails']);
    assert.deepEqual(evenementsDepuis(journal.slice(0, 5), 50), ['mails']);
  });

  it('les événements d’espace portent la révision, ceux d’équipe l’équipe et la révision', async () => {
    const { n } = await TempsReel.attendre('u1', undefined, undefined);
    TempsReel.publier('u1', 'espace:7');
    TempsReel.publierA(['u1', 'u1'], `${quoiEquipe('e1')}:3`);
    const r = await TempsReel.attendre('u1', BOOT, n, undefined, 20);
    assert.deepEqual(r.quoi.sort(), ['equipe:e1:3', 'espace:7']);
  });
});
