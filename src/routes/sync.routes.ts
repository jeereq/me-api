import { Router } from 'express';
import rateLimit from 'express-rate-limit';

import { IntegrationController } from '../controllers/IntegrationController.js';
import { requirePro } from '../middlewares/abonnement.js';
import { authenticateJWT } from '../middlewares/authenticateJWT.js';
import { asyncHandler } from '../utils/http.js';

// Synchro à la demande : 10 par 10 min et par compte (le serveur synchronise déjà tout seul toutes les 15 min).
const limite = rateLimit({ windowMs: 10 * 60 * 1000, limit: 10, keyGenerator: (req) => req.user!.id, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Synchronisation déjà faite il y a peu, réessaie dans quelques minutes.' } });

// L'app ouverte demande toutes les 30 secondes s'il y a du neuf ; plusieurs appareils restent largement sous la limite.
const limiteNouveautes = rateLimit({ windowMs: 10 * 60 * 1000, limit: 150, keyGenerator: (req) => req.user!.id, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Trop de vérifications, réessaie dans un moment.' } });

// Le canal temps réel : une demande d'au plus 25 s par appareil, plus les relances immédiates après chaque événement.
const limiteFlux = rateLimit({ windowMs: 10 * 60 * 1000, limit: 400, keyGenerator: (req) => req.user!.id, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Trop de demandes, réessaie dans un moment.' } });

const router = Router();
router.use(authenticateJWT);
router.get('/', asyncHandler(IntegrationController.elements));
router.get('/flux', limiteFlux, asyncHandler(IntegrationController.flux));
router.get('/nouveautes', requirePro('integrations'), limiteNouveautes, asyncHandler(IntegrationController.nouveautes));
router.post('/', requirePro('integrations'), limite, asyncHandler(IntegrationController.synchroniser));
export default router;
