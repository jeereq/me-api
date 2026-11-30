import { IntegrationService } from '../services/IntegrationService.js';
import { TempsReel } from '../services/TempsReel.js';

/**
 * Tant qu'une app est ouverte sur le canal temps réel, le serveur regarde la boîte de son compte toutes les 10 secondes
 * (un simple repère chez Gmail ou Outlook, relu en entier seulement s'il change) et prévient l'app dès qu'un mail arrive.
 * Personne d'ouvert : rien à faire, et aucun appel aux fournisseurs.
 */
export function initTempsReelCron(periodeMs = 10_000) {
  let enCours = false;
  const t = setInterval(async () => {
    if (enCours) return;
    const ids = TempsReel.connectes();
    if (!ids.length) return;
    enCours = true;
    try {
      await IntegrationService.verifierConnectes(ids);
    } catch (e) {
      console.error('Boîtes des comptes connectés', e);
    } finally {
      enCours = false;
    }
  }, periodeMs);
  t.unref();
}
