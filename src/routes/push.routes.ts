import { Router, type Request, type Response } from 'express';

import { IntegrationService } from '../services/IntegrationService.js';
import { configPush, decoderPubSub, notificationGraphValide, secretValide } from '../services/PushFournisseurs.js';
import { asyncHandler } from '../utils/http.js';

/**
 * Les appels des fournisseurs : sans connexion (ce n'est pas l'app), protégés par `PUSH_SECRET`. On répond tout de suite,
 * la boîte est relue ensuite : Pub/Sub et Graph rejouent ou désactivent un abonnement qui répond trop lentement.
 */
const router = Router();

const enArriere = (travail: Promise<unknown>, nom: string) => void travail.catch((e) => console.error(nom, e));

// Gmail : Pub/Sub frappe cette adresse (avec ?jeton=…) à chaque changement de la réception.
router.post(
  '/google',
  asyncHandler(async (req: Request, res: Response) => {
    const cfg = configPush();
    if (!cfg.google || !secretValide(req.query.jeton, cfg.secret)) return void res.sendStatus(403);
    const m = decoderPubSub(req.body);
    // Un message illisible est acquitté : le rejouer ne le rendrait pas meilleur.
    if (m) enArriere(IntegrationService.pousser({ fournisseur: 'GOOGLE', compte: m.adresse }), 'Push Gmail');
    res.sendStatus(204);
  }),
);

// Outlook : à la création de l'abonnement, Graph envoie un jeton à renvoyer tel quel ; ensuite, les notifications.
router.post(
  '/microsoft/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const cfg = configPush();
    if (!cfg.microsoft) return void res.sendStatus(403);
    const validation = req.query.validationToken;
    if (typeof validation === 'string') return void res.status(200).type('text/plain').send(validation);
    if (!notificationGraphValide(req.body, cfg.secret)) return void res.sendStatus(403);
    enArriere(IntegrationService.pousser({ id: String(req.params.id) }), 'Push Outlook');
    res.sendStatus(202);
  }),
);

export default router;
