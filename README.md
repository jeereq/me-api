# me-api

Le backend de « Me », ton assistant personnel. Il sert l'app mobile [me-mobile](https://github.com/jeereq/me-mobile) :

- **comptes** avec email et mot de passe, rôle `ADMIN` ou `UTILISATEUR` (le premier compte créé devient admin) ;
- **espace privé** par compte (relances, tâches, habitudes, contacts, journal, agenda, sources, audio), que seul son propriétaire lit et écrit ;
- **configuration système** lisible par tous les comptes, modifiable par les admins ;
- **gestion des comptes** pour les admins ;
- **assistant IA** : relais vers OpenAI, la clé API reste sur le serveur ;
- **rappels** : calculés par le serveur selon le mode de chaque élément, visibles dans l'app et envoyés par email avec SendGrid ;
- **comptes connectés** : Google Agenda et Gmail, Outlook et Microsoft To Do, Trello, Slack, synchronisés toutes les 15 minutes ;
- **abonnements** : essai de 14 jours, quatre formules (Gratuit, Finances, Projets, Pro) et, pour Pro, des paliers de réunions (Pro 0 à Pro 3) prépayés par mobile money avec FlexPaie ;
- **justificatifs de dépenses** : photos de reçus et PDF de factures, stockés chez Cloudinary (la clé reste sur le serveur).

Stack : Node 20+, Express, TypeScript, Prisma et PostgreSQL, JWT, zod, helmet, express-rate-limit.

## Lancer en local

```bash
git clone https://github.com/jeereq/me-api.git
cd me-api
npm install
cp .env.example .env        # puis remplis DATABASE_URL, JWT_SECRET et OPENAI_API_KEY
npm run prisma:migrate      # crée les tables
npm run dev                 # http://localhost:4000/api/health
```

Pour générer `JWT_SECRET` : `openssl rand -hex 32`. Le serveur refuse de démarrer sans une clé d'au moins 32 caractères.

## Déployer (Render, Railway, Fly…)

- Build : `npm install && npm run build && npm run prisma:migrate:deploy`
- Start : `npm start` (applique aussi les migrations en attente avant de lancer le serveur)
- Pour vérifier : ouvre `https://ton-serveur/api/health`. `{"ok":true,"base":"ok"}` veut dire que la base répond et que ses tables existent ; sinon, le message dit quoi corriger.
- Variables : celles de `.env.example`.

Ensuite, dans l'app mobile, mets l'adresse du serveur dans `EXPO_PUBLIC_API_URL` (fichier `.env` de me-mobile).

## API

Toutes les routes sauf `health` et les routes publiques de `/api/auth` demandent l'en-tête `Authorization: Bearer <token>`.

| Méthode | Route | Rôle | Effet |
| --- | --- | --- | --- |
| GET | `/api/health` | public | Le serveur répond |
| GET | `/api/auth/options` | public | `{ google, email }` : connexion Google et emails de compte disponibles |
| POST | `/api/auth/register` | public | `{ email, password, nom? }` → `{ token, user }`, ou `{ verification: true, email }` si l'email doit être confirmé |
| POST | `/api/auth/login` | public | `{ email, password }` → `{ token, user }` ; 403 `EMAIL_NON_VERIFIE` tant que l'email n'est pas confirmé |
| POST | `/api/auth/verifier` | public | `{ jeton }` (lien reçu par email) → `{ token, user }` |
| POST | `/api/auth/verifier/renvoyer` | public | `{ email }` : renvoie le lien de confirmation |
| POST | `/api/auth/oubli` | public | `{ email }` : envoie un lien de réinitialisation (1 h) |
| POST | `/api/auth/reinitialiser` | public | `{ jeton, password }` → `{ token, user }` ; ferme les autres sessions |
| GET | `/api/auth/google/debut?retour=` | public | Redirige vers Google ; au retour, l'app reçoit `?google=<code>` (ou `?erreur_google=`) |
| POST | `/api/auth/google/echange` | public | `{ code }` → `{ token, user }` |
| GET | `/api/auth/me` | compte | Le compte connecté (`motDePasse`, `google` : modes de connexion) |
| PATCH | `/api/auth/me` | compte | `{ nom?, motDePasseActuel?, nouveauMotDePasse? }` ; un changement de mot de passe renvoie un nouveau `token` |
| GET | `/api/auth/me/export` | compte | Toutes les données du compte en JSON (espace, comptes connectés sans leurs jetons, notifications) |
| POST | `/api/auth/me/deconnecter-tout` | compte | Ferme les sessions de tous les appareils → nouveau `{ token, user }` pour celui-ci |
| DELETE | `/api/auth/me` | compte | `{ confirmation: email }` : supprime le compte et toutes ses données |
| GET | `/api/espace` | compte | `{ espace: { data, majLe, revision } \| null }` |
| PUT | `/api/espace` | compte | `{ data, baseRevision? }` → `{ majLe, revision }`, ou **409** `{ code: "CONFLIT", espace }` (voir ci-dessous) |
| PATCH | `/api/espace` | compte | Seulement ce qui a changé : `{ baseRevision, operations }` → `{ majLe, revision }`, **409** comme `PUT`, **404** `ESPACE_ABSENT`, **422** `DIFFERENCES_INVALIDES` |
| GET | `/api/config` | compte | `{ config }` |
| GET | `/api/equipes` | compte | Les équipes du compte, avec leurs membres (et les invitations en attente pour un propriétaire) |
| POST | `/api/equipes` | compte | `{ nom, emoji? }` → `{ id }` ; celui qui crée est propriétaire |
| PATCH | `/api/equipes/:id` | propriétaire | `{ nom?, emoji? }` |
| DELETE | `/api/equipes/:id` | propriétaire | Supprime l'équipe, ses membres, ses invitations et son espace |
| POST | `/api/equipes/:id/invitations` | propriétaire | `{ email, role }` → envoie le lien par email, ou le renvoie dans `lien` si les emails ne sont pas configurés |
| DELETE | `/api/equipes/:id/invitations/:invitationId` | propriétaire | Annule une invitation en attente |
| POST | `/api/equipes/invitation/apercu` | compte | `{ jeton }` → quelle équipe, qui invite, et si ce compte peut accepter |
| POST | `/api/equipes/invitation/rejoindre` | compte | `{ jeton }` → `{ id }` ; le compte doit porter l'adresse invitée |
| PATCH | `/api/equipes/:id/membres/:membreId` | propriétaire | `{ role }` |
| DELETE | `/api/equipes/:id/membres/:membreId` | propriétaire, ou soi-même | Retire quelqu'un, ou quitte l'équipe |
| GET | `/api/equipes/:id/espace` | membre | `{ espace: { data, majLe, revision } \| null }` |
| PUT | `/api/equipes/:id/espace` | membre sauf lecteur | `{ data, baseRevision? }` → `{ majLe, revision }`, ou **409** `{ code: "CONFLIT", espace }` |
| PATCH | `/api/equipes/:id/espace` | membre sauf lecteur | Comme `PATCH /api/espace`, avec les mêmes avis d'affectation que `PUT` |
| PUT | `/api/config` | admin | `{ data }` → `{ config }` |
| GET | `/api/membres` | admin | Liste des comptes |
| PATCH | `/api/membres/:id` | admin | `{ role: "ADMIN" \| "UTILISATEUR" }` |
| DELETE | `/api/membres/:id` | admin | Supprime le compte et son espace |
| GET | `/api/membres/gestion?filtre=&q=&page=` | admin | Comptes filtrés (`tous`, `abonnes`, `essai`, `sans`, `expirent`, `anciens`), par 50, avec les chiffres de la plateforme |
| GET | `/api/membres/:id/fiche` | admin | Offre, paiements (numéro masqué), gestes de l'admin, dernière activité. Jamais le contenu de l'espace |
| POST | `/api/membres/:id/abonnement` | admin | `{ action: "offrir", formule, palier, mois }`, `{ action: "essai", jours }` ou `{ action: "retirer" }`, avec `note?` ; noté au journal, compte prévenu |
| GET | `/api/assistant` | compte | `{ disponible }` : clé configurée et IA activée par l'admin |
| GET | `/api/assistant/modeles` | admin | `{ modeles, actuel, fort }` : modèles OpenAI disponibles avec la clé du serveur |
| GET | `/api/integrations` | compte | Services configurés sur le serveur et comptes connectés |
| GET | `/api/integrations/:service/connecter?retour=` | compte | `{ url }` de la page d'autorisation (google, microsoft, trello, slack) |
| GET | `/api/integrations/:id/agendas` | compte | `{ agendas, choisis }` : agendas du compte (Google, Microsoft) et ceux cochés |
| PATCH | `/api/integrations/:id` | compte | `{ ctx?: "perso" \| "pro", agendas?: string[], boitesPartagees?: string[], chargement?: { jours, max }, analyseAuto?: boolean }` → `{ integration }` ; changer les agendas relit le compte |
| GET | `/api/integrations/:id/mails/:mail` | compte | `{ mail }` : le mail en entier (texte, destinataires, pièces jointes, étiquettes) et les messages plus anciens du fil (`fil`, 10 au plus), lu à la demande et marqué comme lu |
| GET | `/api/integrations/:id/dossiers?boite=` | compte | `{ dossiers }` : les dossiers de la boîte (Outlook, arbre sur 3 niveaux) ou les libellés qui en tiennent lieu (Gmail), avec les non lus |
| GET | `/api/integrations/:id/dossiers/:dossier/mails?boite=&suivant=` | compte | `{ mails, suivant }` : une page de mails du dossier (taille = réglage du compte) ; `suivant` pour la page d'après |
| GET | `/api/integrations/:id/fils/:fil` | compte | `{ mail }` : le dernier message d'un fil (le mail d'origine d'une relance ou d'une tâche), même hors de la réception relue (envoyés, dossier) ; il est gardé avec les mails vus pour le lire et y répondre |
| POST | `/api/integrations/:id/mails/:mail/deplacer` | compte | `{ dossier, depuis? }` : range le mail (Outlook : déplacer ; Gmail : poser le libellé, retirer celui d'origine) |
| GET | `/api/integrations/:id/regles` | compte | `{ regles }` : les règles de la boîte Outlook, conditions et actions en français |
| PATCH | `/api/integrations/:id/regles/:regle` | compte | `{ active }` : active ou coupe une règle Outlook |
| POST | `/api/integrations/:id/mails/:mail/libelles` | compte | `{ ajouter?, retirer? }` → `{ libelles }` : pose ou retire des étiquettes (libellés Gmail sur tout le fil, catégories Outlook) ; une étiquette inconnue de Gmail y est créée |
| POST | `/api/integrations/:id/repondre` | compte | `{ mail, texte }` : envoie la réponse dans le fil du message |
| POST | `/api/integrations/:id/envoyer` | compte | `{ a, cc?, sujet?, texte }` : écrit un nouveau mail (adresses séparées par des virgules) |
| POST \| PATCH | `/api/integrations/:id/agenda` | compte | Crée (`{ agendaId, titre, date, debut?, fin?, lieu?, journee? }`) ou modifie (avec `id`) un rendez-vous |
| POST | `/api/integrations/:id/agenda/supprimer` | compte | `{ agendaId, id }` : supprime le rendez-vous |
| GET | `/api/integrations/:id/listes` | compte | `{ listes }` : listes de tâches du compte (Google Tasks, To Do) |
| POST \| PATCH | `/api/integrations/:id/taches` | compte | Crée (`{ listeId, titre, echeance? }`) ou met à jour (avec `id`, `fait`) une tâche |
| DELETE | `/api/integrations/:id` | compte | Déconnecte le compte et oublie ses jetons |
| GET | `/api/sync` | compte | Éléments importés : `{ integrations, agenda, taches, relances, mails }` |
| POST | `/api/sync` | compte | Relit tous les comptes tout de suite, puis comme GET |
| GET | `/api/notifications` | compte | 50 derniers rappels et nombre de non lus |
| POST | `/api/notifications/lues` | compte | `{ ids? }` : marque lus (tous sans `ids`) |
| GET | `/api/notifications/push` | compte | Clé publique VAPID et nombre d'appareils abonnés |
| POST | `/api/notifications/push` | compte | Abonne ce navigateur aux notifications push |
| DELETE | `/api/notifications/push` | compte | Désabonne ce navigateur |
| POST | `/api/notifications/test` | compte | Envoie un rappel d'essai dans l'app et par email |
| GET | `/api/sms` | compte | `{ disponible, telephone, enAttente }` |
| POST | `/api/sms/telephone` | Pro | `{ telephone }` : envoie un code à ce numéro (3 par heure) |
| POST | `/api/sms/telephone/code` | Pro | `{ code }` : confirme le numéro (5 essais par 15 min) |
| DELETE | `/api/sms/telephone` | compte | Retire le numéro |
| POST | `/api/sms/test` | Pro | Envoie un SMS d'essai (3 par heure) |
| GET | `/api/sms/solde` | admin | `{ montant, devise }` : solde du compte aSMSC |
| GET | `/api/sms/numeros` | admin | Numéros et pays ouverts hors RD Congo |
| POST | `/api/sms/numeros` | admin | `{ indicatif, numero? }` : ouvre un pays (sans numéro) ou un seul numéro |
| DELETE | `/api/sms/numeros/:id` | admin | Referme |
| POST | `/api/sms/retour?cle=` | clé | État de livraison envoyé par aSMSC |
| POST | `/api/assistant/mails` | compte, Pro | `{ mails: ["ext:<compte>:<mail>", …] (1 à 10), ton?, consignes?, crm? }` → `{ analyses, enCache, fraiches, illisibles }` : le serveur lit les mails, analyse ceux qui n'ont pas d'analyse de moins de 30 jours et garde le résultat |
| POST | `/api/assistant/transcription` | compte, Pro | Formulaire `audio` (m4a, webm, mp3… 25 Mo au plus, environ 90 minutes en AAC mono 32 kbit/s) + `contexte?` (noms, sujet) → `{ texte, modele }` : transcription en français par OpenAI (`OPENAI_MODEL_TRANSCRIPTION`, `gpt-4o-mini-transcribe` par défaut ; au-delà de 23 minutes, `OPENAI_MODEL_TRANSCRIPTION_LONGUE`, `whisper-1` par défaut, car les modèles gpt-4o-transcribe refusent plus de 25 minutes). L'enregistrement n'est jamais gardé. 40 par heure et par compte : une longue réunion arrive par morceaux de 20 minutes, que l'app recolle |
| POST | `/api/assistant` | compte, Pro | `{ type: "question" \| "plan" \| "relance" \| "copilote" \| "mails" \| "lot" \| "synthese" \| "compte_rendu", … }` → `{ text }` ; `consignes` (texte libre, 600 caractères retenus) oriente l'analyse « mails » et « lot » |
| GET | `/api/abonnement/offres` | public | Prix, durée de l'essai, `formules` (Finances, Projets, Pro), `paliers` (Pro 1 à 3 : heures et prix, à ajouter à Pro), `fonctionsFinances`, `fonctionsProjets`, `fonctions` (Pro) et `fonctionsReunions`, `paiement` : FlexPaie configuré |
| GET | `/api/abonnement` | compte | `{ abonnement, reunions, paiements }` : offre en cours (avec `palier`), compteur d'heures de réunion (`limiteSecondes`, `utiliseesSecondes`, `restantesSecondes`, `null` si illimité) et 10 derniers paiements |
| POST | `/api/abonnement/paiement` | compte | `{ formule?: "finances" \| "projets" \| "pro" (pro par défaut), palier?: 0 \| 1 \| 2 \| 3 (Pro seulement, 0 par défaut), periode: "mensuel" \| "annuel", telephone, accepteCgv: true, accesImmediat: true }` → `{ paiement }` en attente de validation sur le téléphone |
| GET | `/api/abonnement/paiements/:reference` | compte | Revérifie le paiement chez FlexPaie → `{ paiement, abonnement, paiements }` |
| POST | `/api/abonnement/paiements/:reference/abandon` | compte | Abandonne un paiement en attente pour pouvoir en refaire un ; il reste revérifié 7 jours → `{ paiement, abonnement, paiements }` |
| POST | `/api/abonnement/flexpaie/retour` | public | Retour de FlexPaie ; la commande est toujours revérifiée chez FlexPaie |
| GET | `/api/justificatifs` | compte | `{ disponible, tailleMax }` : Cloudinary configuré, taille maximale d'un fichier |
| POST | `/api/justificatifs` | compte (membre sauf lecteur pour `equipe`) | Formulaire `multipart/form-data` : `fichier` (JPEG, PNG, WebP, HEIC ou PDF, 10 Mo au plus), `equipe?` → **201** `{ justificatif: { id, url, apercu?, nom, sorte, taille, pages?, ajouteLe } }` à ranger dans la dépense ; 60 fichiers / heure |
| POST | `/api/justificatifs/analyse` | compte Pro (essai compris), membre de l'équipe du justificatif | `{ id, aujourdhui, devise?, categories?: [{ id, nom }] }` → `{ lecture: { facture, montant, devise, date, heure, marchand, description, categorie, confiance, modele } }` : l'IA lit la facture déjà déposée pour pré-remplir la dépense ; 40 lectures / heure |

Les erreurs ont la forme `{ "error": "message lisible" }`.

Règles :

- **Compte admin principal** : `ADMIN_EMAIL` et `ADMIN_PASSWORD` créent ce compte au démarrage, toujours admin. Changer `ADMIN_PASSWORD` puis redémarrer remplace son mot de passe. Sans ces variables, le premier compte inscrit devient admin.
- `SIGNUP_OPEN=false` ferme les inscriptions une fois le premier compte créé ; l'admin crée alors les comptes à la main ou les rouvre.
- Le modèle OpenAI se choisit dans l'app (Configuration, réservé à l'admin) ; sans choix, c'est `OPENAI_MODEL`, puis `gpt-4o-mini`. Si OpenAI retire le modèle choisi (404, « deprecated »), le serveur essaie les suivants de cette liste et le dit dans les logs ; si aucun n'existe, l'app demande d'en choisir un autre.
- Le dernier admin ne peut être ni rétrogradé ni supprimé.
- **Signatures HTML** (`PATCH /integrations/:id`, `POST /integrations/:id/signature/apercu`) : une signature peut porter du HTML collé (`html`). Le serveur le nettoie à l'enregistrement et à chaque envoi (liste blanche de balises, styles sûrs, images en https seulement, liens http/https/mailto/tel, rien d'exécutable : `src/services/integrations/signature-html.ts`). Gmail reçoit un `multipart/alternative` (texte + HTML), Outlook un corps HTML ; le texte simple de la signature reste partout en repli.
- **Analyse des mails** (`mails`, `lot`) : le serveur retire l'historique cité, la signature et les mentions légales de chaque mail (`src/services/analyse-mails.ts`), place les règles dans un message `system` et les mails, écrits par des tiers, entre balises `<mails>` dans le message `user` : un mail qui donne des ordres à l'IA est signalé comme suspect, sans réponse proposée. La réponse est imposée par un schéma JSON strict (Structured Outputs) ; un modèle qui ne le connaît pas repasse en simple objet JSON. L'app peut envoyer `{ aujourdhui, mails, crm }` : les messages plus anciens du fil, les pièces jointes, et les relances, tâches et projets ouverts, pour reconnaître une relance obtenue ou éviter une tâche en double.
- **Modèle fort pour les mails importants** : un second modèle, choisi par l'admin (`assistant.modeleFort` dans la configuration), sinon `OPENAI_MODEL_FORT`, sinon `gpt-4.1`. Un paquet de mails est d'abord trié par le modèle habituel ; seuls les mails qui attendent une réponse ou un travail sont repris par le modèle fort, dont l'analyse remplace celle du tri. La synthèse d'un lot part au modèle fort. S'il échoue ou n'existe pas chez OpenAI, le tri reste. Pour n'utiliser qu'un seul modèle : `aucun` (dans la configuration ou dans `OPENAI_MODEL_FORT`).
- **Analyse des mails faite par le serveur** (`POST /api/assistant/mails`) : l'app envoie des références de mails (`ext:<compte connecté>:<mail>`, dix au plus) ; le serveur les lit lui-même chez Gmail ou Outlook (l'app n'a plus à les télécharger puis les renvoyer), les analyse comme ci-dessus et **garde chaque analyse 30 jours** (table `AnalyseMail`, une ligne par mail). Rouvrir une analyse ne coûte plus rien : elle n'est refaite que si le ton ou les consignes changent. Seul le résultat est gardé (résumé, urgence, réponse proposée…), jamais le texte du mail ; les analyses disparaissent avec le compte connecté ou le compte, et un ménage chaque nuit à 4 h 10 efface celles de plus de 30 jours.
- **Analyse préparée à l'avance** : chaque compte Gmail ou Outlook a un réglage « analyse automatique » (`PATCH /api/integrations/:id` avec `analyseAuto`, **désactivé par défaut** : activé, les nouveaux mails du compte sont envoyés à OpenAI sans que l'utilisateur ouvre l'analyse). Toutes les 15 minutes, pour les comptes Pro qui l'ont activée, le serveur analyse leurs mails reçus non lus des 3 derniers jours qui n'ont pas encore d'analyse : 10 par compte et 100 par passage au plus, un mail qui échoue deux fois n'est plus retenté. Sans consignes (elles restent sur l'appareil) : si l'utilisateur en a mis, l'analyse est refaite à l'ouverture.
- **Gros lots en deux temps** (`synthese`) : l'app analyse un lot paquet par paquet, mail par mail, puis envoie les analyses (pas les textes) pour la synthèse d'ensemble. `lot` reste accepté pour les anciennes versions de l'app.
- Pour nommer un admin depuis le serveur : `npm run promote:admin -- email@exemple.com`.
- Limites : 10 connexions ratées par 15 min et par email, 30 demandes à l'IA par 10 min et par compte.

## Comptes : Google, confirmation, mot de passe oublié

- **Confirmation de l'email** : si SendGrid et l'adresse de l'app (`APP_URL`) sont configurés, un nouveau compte reçoit un lien (valable 24 h) et ne peut se connecter qu'après l'avoir ouvert. Sinon, le compte est actif tout de suite. Les comptes créés avant cette version sont considérés comme confirmés.
- **Mot de passe oublié** : lien valable 1 h, à usage unique ; le nouveau mot de passe ferme toutes les autres sessions. Les demandes répondent pareil que l'email ait un compte ou non.
- **Continuer avec Google** : utilise le même client OAuth que les sources Google (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PUBLIC_URL`), avec seulement `openid email profile`. Ajoute l'URI de redirection `{PUBLIC_URL}/api/auth/google/callback` dans la console Google. Un compte existant avec la même adresse est relié (s'il n'avait jamais été confirmé, son mot de passe est retiré, par sécurité).
- Les liens des emails et le retour de Google pointent vers `APP_URL` (sinon la première adresse https d'`APP_REDIRECT_URLS`). Seule l'empreinte des jetons est gardée en base.

## Sources Google : messages d'erreur

L'écran « Agendas & outils » affiche la raison du refus de Google :

- **« l'API correspondante n'est pas activée dans Google Cloud »** : active *Google Calendar API* et *Gmail API* (API et services → Bibliothèque) dans le projet du client OAuth. Reconnecter ne sert à rien tant que ce n'est pas fait.
- **« Autorisations insuffisantes »** : ajoute les scopes `calendar.readonly` et `gmail.readonly` à l'écran de consentement, puis reconnecte le compte en acceptant toutes les cases.
- **« L'autorisation a expiré ou a été retirée »** : en mode *Test*, Google révoque les jetons après 7 jours ; reconnecte le compte (ou passe l'application en production).

## Rappels (app et email)

Toutes les 5 minutes, le serveur calcule les rappels de chaque compte dans son fuseau horaire, avec les mêmes règles que l'app : briefing du matin, mode normal le jour J à 9 h, agressif à J-3, J-1, matin et soir puis chaque jour de retard, coach le soir, bilan hebdo le dimanche soir. Le mode passif n'envoie rien.

**Les modes sont configurables** : la configuration (`PUT /api/config`, champ `modes.<mode>`) accepte pour chaque mode, en plus de `actif` et `desc`, les règles `jourJ` (heures `matin`, `soir` ou `HH:MM`), `avant` (jours avant l'échéance), `retard` (rappel chaque jour de retard), `heure` (des rappels à l'avance et en retard), `resume` (message du soir qui regroupe les habitudes) et `bilan` (`{ jour, heure }`, `null` pour aucun). Une règle absente prend la valeur d'origine ; les valeurs invalides sont ignorées. Le code est dans `src/commun/modes.ts` (partagé avec l'app, voir `src/commun/README.md`) et les tests dans `tests/modes.test.ts`.

- Avec les récompenses (réglage « Mission et série » dans Mon compte, actif par défaut), le briefing du matin annonce la mission du jour : nombre d'actions, points à gagner, série à tenir. À l'heure du rappel du soir, un coup de pouce part seulement s'il sert : série en danger (aucun point aujourd'hui), mission pas commencée, ou journée parfaite à 3 actions près.
- **Projets importés d'un plan Excel** : un plan peut compter des centaines de tâches. Le serveur ne rappelle ni les **résumés** (tâches qui ont des sous-tâches) ni les tâches **bloquées** par une tâche précédente pas finie, et une tâche de projet n'entre dans la mission ou le briefing que par son échéance (jamais par sa seule priorité), sans rappel quotidien pour un retard de plus de 3 jours. Règle dans `src/commun/projets.ts` (copie de `tachesActives` de `me-mobile/src/lib/planning.ts`, à garder identique).
- **Objectifs financiers** : l'espace peut porter `finances.objectifs` (épargne ou dette, avec cible, échéance, plan et versements, voir l'onglet Objectifs de l'app). Le serveur envoie, avec les réglages d'alertes de budget (heure, push, email), un rappel le jour d'un **versement prévu** (s'il n'est pas déjà noté), un rappel de **retard sur le plan** au plus une fois par semaine, une alerte d'**échéance passée** (une fois) et un message d'**objectif atteint** (une fois, dans les deux jours). Les archivés et ceux qui n'ont pas commencé sont ignorés, et `finances.alertes.objectifs: false` (l'interrupteur « Rappels des objectifs » de l'app) coupe le tout. Calcul dans `src/commun/objectifs.ts` (copie réduite de `me-mobile/src/lib/objectifs.ts`, à garder identique pour les dates de versement et l'état), tests dans `tests/objectifs.test.ts`.
- **Budgets par catégories** : un budget peut suivre des catégories ; une dépense va dans le budget choisi à la main, sinon dans le premier budget qui suit l'une de ses catégories (`idBudgetDe` dans `previsions.ts`, copie de `me-mobile/src/lib/categories.ts`).
- **Budgets jusqu'à une date** : un budget peut avoir une date de fin (et de début pour une enveloppe qui couvre toute la durée). Sur chaque horizon, il compte au prorata des jours où il est actif (`plafondSur`, copie de `me-mobile/src/lib/finances.ts`) ; après sa fin il ne compte plus et ne suit plus ses catégories.
- Avec des budgets (Plus › Finances dans l'app), le briefing du matin donne **ce qui reste sur les budgets en cours**, et à l'heure choisie (par défaut celle du rappel du soir) partent les **alertes de budget** : « presque atteint » puis « dépassé », pour les budgets par jour, par semaine, par mois, par trimestre et par an. Tout se calcule sur les seules dépenses notées : chaque budget sur sa propre période (son mois pour un budget au mois, toute sa durée pour une enveloppe), son montant moins ce qui y est rangé. Rien n'est supposé : ni budget du jour tiré d'un budget au mois, ni « à ce rythme ». Chaque alerte part une seule fois par période et par niveau. Horizons, seuil (80 %, 90 % ou 100 % du budget), heure, push et email se règlent dans l'app.
- **Restes reportés** : le reste non dépensé d'un budget sur une période, l'utilisateur peut le reporter sur le budget d'une autre période (un jour, une semaine, un mois) ou le verser sur un objectif (`reports` dans les finances de l'espace). Le plafond de départ baisse d'autant et celui d'arrivée monte d'autant ; les restes et les alertes en tiennent compte, comme l'app. Un report vers un objectif ne compte que tant que son versement existe.
- Chaque rappel apparaît dans le centre de notifications de l'app (cloche), une seule fois.
- Si SendGrid est configuré (`SENDGRID_API_KEY`, `SENDGRID_FROM`) et que l'admin n'a pas coupé le canal « Mail à moi-même », les rappels d'un même passage partent en un seul email.
- Si les clés VAPID sont configurées (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, générées par `npx web-push generate-vapid-keys`), chaque appareil activé dans l'app reçoit aussi une notification push, même app fermée. Sur iPhone, il faut l'app web ajoutée à l'écran d'accueil (iOS 16.4 ou plus).
- Chacun peut couper les emails ou les notifications dans l'app (Mon compte > Notifications).

## Rappels par SMS (aSMSC)

Fonction de Pro. Renseigne `SMS_API_URL`, `SMS_API_ID`, `SMS_API_PASSWORD` et `SMS_SENDER_ID` (voir `.env.example`), puis applique la migration. Sans elles, l'app n'affiche pas le SMS.

Si l'envoi échoue, le message et les journaux (lignes `SMS`) donnent la cause : adresse introuvable (`ENOTFOUND`), connexion refusée, souvent une liste d'adresses IP autorisées chez le fournisseur (`ECONNREFUSED`, `ETIMEDOUT`), certificat refusé (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`), ou délai dépassé.

- **Numéro vérifié** : dans Mon compte › Notifications, un code créé par le serveur part au numéro comme un SMS ordinaire (seule son empreinte est gardée) ; les rappels n'y partent qu'une fois le code confirmé et l'option activée.
- **Connexion par numéro** : un numéro vérifié sert d'identifiant avec le mot de passe. Il ne peut être lié qu'à un seul compte.
- **Compte sans email** : l'inscription par SMS n'exige pas d'adresse. Sans email : pas de mails ni d'invitation d'équipe, jusqu'à en ajouter une dans Compte (`PATCH /api/auth/me { email }`) ; le numéro ne peut pas être retiré.
- **Inscription au choix** : par email, ou par un code SMS. Avec le SMS, un seul compte par numéro, 5 inscriptions par heure et par IP, 50 sur 24 h (`SMS_INSCRIPTIONS_PAR_JOUR`), et aucun email tant que l'adresse n'est pas confirmée. L'admin peut couper ce choix dans Configuration.
- **Mot de passe oublié** : le lien part aussi au numéro vérifié du compte, sans condition d'abonnement, dans la limite du jour.
- **Mêmes rappels que l'email** : tous les rappels et les tâches confiées dans une équipe partent aussi par SMS. Le plus important vient d'abord.
- **Coût limité** : un SMS au plus par passage des rappels, 5 SMS par compte sur 24 h (`SMS_MAX_PAR_JOUR`), dont 2 gardés pour ce qui est à faire : le briefing, les rappels discrets et la série ne les prennent pas.
- **Forfait de SMS** : chaque envoi est compté en segments (`EnvoiSms.segments` : 160 caractères GSM ou 70 en Unicode par segment, un SMS long en coûte plusieurs, un SMS refusé en entier s'il dépasse). Pro : 40 par mois (`SMS_FORFAIT_PRO`), essai : 10 pour tout l'essai (`SMS_FORFAIT_ESSAI`), autres comptes : 10 par mois, seulement pour les avis des groupes où ils sont membres (`SMS_FORFAIT_GRATUIT`). Sans abonnements en service ou pour un admin : pas de limite. `GET /api/sms` renvoie `forfait` (limite, utilisés, reste). Les SMS de sécurité (code d'inscription, mot de passe changé ou oublié) sont hors forfait, avec leur propre limite du jour ; les codes de vérification d'un numéro sont limités à 6 par jour (`SMS_CODES_PAR_JOUR`). Le rapport du soir tient en 3 SMS au plus.
- **Groupes** : le SMS d'un groupe est désactivé par défaut. Le membre peut l'activer dans ses réglages, ou l'organisateur le choisir pour les rappels du groupe ; il part alors seulement le jour de l'échéance et en cas de retard, jamais pour un rythme quotidien. Invitations : 20 par organisateur et par jour (`COTISATIONS_SMS_PAR_JOUR`).
- **Données** : l'historique (`EnvoiSms`) garde la date et l'état 60 jours, ni le texte ni le numéro.
- **Livraison** : avec `SMS_CALLBACK_CLE` et un `PUBLIC_URL` en https, aSMSC signale l'état de chaque SMS.

Le code est dans `src/services/sms/asmsc.ts` (testé dans `tests/sms.test.ts`) et `src/services/SmsService.ts`. Les noms mal orthographiés de la documentation (`verfication_id`, `CurrenceCode`) sont volontaires.

## Comptes connectés

Chaque compte me peut connecter plusieurs comptes externes (par exemple Gmail perso et Google Workspace pro), depuis l'écran **Agendas & outils** de l'app. Le serveur garde les jetons chiffrés et relit les comptes toutes les 15 minutes.

| Service | Agenda | Tâches | Relances | Mails |
| --- | --- | --- | --- | --- |
| Google | Rendez-vous des 14 prochains jours (agendas cochés pour le compte, sinon ceux affichés ou ceux du filtre) | Mails suivis (étoile) des 30 derniers jours, et les tâches ouvertes de Google Tasks | Fils où ton dernier message attend une réponse depuis plus de N jours | Réception des 7 derniers jours, un message par fil |
| Microsoft | Rendez-vous des 14 prochains jours (mêmes règles) | Mails avec drapeau, tâches To Do ouvertes | Mails envoyés sans réponse depuis plus de N jours | Réception des 7 derniers jours, un message par fil |
| Trello | Échéances des 14 prochains jours | Cartes où tu es membre, non terminées | | |
| Slack | | Messages des derniers jours qui te mentionnent ou t'écrivent en direct | Tes questions restées sans réponse dans leur fil | |

N est le « délai avant relance » de la configuration système (3 jours par défaut). Les filtres et les types d'import se règlent par source dans l'app.

**Quels agendas** (`src/services/integrations/choix.ts`, module pur testé) : les agendas cochés pour ce compte dans l'app (`PATCH /api/integrations/:id`, champ `agendas`) ; sinon ceux dont le nom contient le filtre de la source ; sinon ceux que le service affiche par défaut. Un agenda coché puis disparu est ignoré, et si tous ont disparu on revient au défaut plutôt que de ne rien importer.

**Mails** : la synchro ne garde que l'objet, le contact, la date, l'état lu/non lu, un extrait d'une ligne (160 caractères), les étiquettes et le lien vers le fil d'origine. Un seul message par fil, le plus récent, 25 au maximum par compte. Le texte d'un mail n'est lu qu'à la demande (`GET /api/integrations/:id/mails/:mail`), quand tu l'ouvres dans l'app, et n'est jamais enregistré ; l'ouvrir le marque comme lu chez Gmail ou Outlook. Le texte vient de la partie texte du message, sinon du HTML converti (`src/services/integrations/lecture.ts`, module pur testé).

### Écrire dans les comptes

Me peut lire et écrire des mails, répondre dans un fil, tenir l'agenda et les tâches depuis l'app. Ce que ça implique :

- **Chargement des mails** : `PATCH /api/integrations/:id` avec `{ chargement: { jours, max } }` (1 à 90 jours, 10 à 100 fils ; 7 et 25 par défaut) règle la boîte de réception relue et la taille des pages de dossier.
- **Plusieurs comptes Microsoft, de domaines différents** : chaque connexion ajoute un compte (clé : utilisateur + fournisseur + adresse), et Microsoft demande à chaque fois quel compte utiliser. Pour accepter plusieurs domaines (par ex. `itmafrica.com` et un autre) : dans l'application Azure, « Types de comptes pris en charge » = **comptes de n'importe quel annuaire organisationnel et comptes Microsoft personnels**, et `MICROSOFT_TENANT_ID=common`. Si l'administrateur d'un domaine exige son accord, il autorise l'application une fois dans Microsoft Entra. Quand Microsoft ou Google refuse un compte pour ces raisons, l'app affiche la cause et quoi faire en français (`expliquerRefus`).
- **Boîtes partagées** (Microsoft 365) : `PATCH /api/integrations/:id` avec `{ boitesPartagees: ["ventes@entreprise.fr"] }` (10 au plus). Chaque boîte est lue avec le compte (`/users/{adresse}`), ses mails portent `boite`, et y répondre part de la boîte partagée. Une boîte refusée n'arrête pas la synchro : son erreur est rendue dans `boites` du compte. Gmail n'ouvre pas les boîtes déléguées à une application : on connecte la boîte comme un compte Google de plus.
- **Autorisations demandées** : Google `calendar.events`, `gmail.readonly`, `gmail.modify` (marquer comme lu un mail ouvert dans Me, poser des libellés), `gmail.send`, `tasks` ; active aussi **Google Tasks API** dans la bibliothèque Google Cloud ; Microsoft `Calendars.ReadWrite`, `Mail.ReadWrite`, `Mail.Send`, `Tasks.ReadWrite`, `Mail.ReadWrite.Shared` et `Mail.Send.Shared` (boîtes partagées), `MailboxSettings.ReadWrite` (couleurs des catégories, lire et couper les règles). Ajoute-les à l'écran de consentement Google et aux autorisations d'API de l'application Azure, **puis reconnecte chaque compte** : un compte relié avant ces autorisations ne peut pas écrire, et Me répond alors « Autorisations insuffisantes : reconnecte ce compte ».
- **Réponse à un mail** : le destinataire, l'objet et les en-têtes du fil viennent du message gardé lors de la dernière relecture (`donnees.mails`), pas de l'app. Gmail reçoit un message RFC 2822 complet (`In-Reply-To`, `References`), Outlook passe par `POST /messages/{id}/reply`. Un **nouveau mail** (`/envoyer`) part en texte simple : `messages/send` chez Gmail, `sendMail` chez Outlook. La mise en forme du message est dans `src/services/integrations/ecriture.ts` (module pur testé).
- **Tâches dans les deux sens** : une tâche importée de Google Tasks ou de Microsoft To Do garde sa liste d'origine (`liste`, et un identifiant `gtask:<liste>:<tâche>` ou `todo:<liste>:<tâche>`) ; la cocher dans Me la coche à la source.
- **Rendez-vous et tâches** : le compte est relu juste après l'écriture, pour que l'app voie le résultat sans attendre les 15 minutes. Un envoi de mail ne relit rien : la réponse part dans les messages envoyés, pas dans la réception.
- **Vérification Google** : `gmail.send` et `gmail.modify` sont un niveau d'accès restreint. Tant que l'application OAuth est en mode « Test », il fonctionne pour les utilisateurs test ; pour la publier, Google demande une validation.

Pour activer un service, crée son application OAuth (les étapes sont dans `.env.example`), remplis ses variables, `PUBLIC_URL` et `ENCRYPTION_KEY`, puis redémarre. Le bouton « Connecter » apparaît alors dans l'app.

## Équipes : un espace partagé

Une équipe réunit plusieurs comptes autour d'un **espace partagé** : budgets, projets, tâches et habitudes communs, à côté de l'espace privé de chacun.

Trois rôles (`src/services/equipes/droits.ts`) :

- **Propriétaire** : tout, y compris inviter, changer un rôle, retirer quelqu'un et supprimer l'équipe.
- **Membre** : lit et écrit l'espace partagé.
- **Lecteur** : lit seulement ; une écriture renvoie **403** `LECTURE_SEULE`.

Une équipe garde toujours au moins un propriétaire : rétrograder ou retirer le dernier renvoie **400** `DERNIER_PROPRIETAIRE`.

**Invitations** : un lien valable 7 jours, à usage unique, dont seule l'empreinte SHA-256 est gardée, comme les liens de compte. Le compte qui accepte doit porter l'adresse invitée (sinon **403** `AUTRE_ADRESSE`). Sans SendGrid ni `APP_URL`, la réponse contient le `lien` : à celui qui invite de le transmettre. On n'invite pas directement un propriétaire : on nomme la personne une fois qu'elle a rejoint. **Suivi par le propriétaire** : `GET /api/equipes` donne pour chaque invitation en attente son `etat` : `envoyee` (lien jamais ouvert), `ouverte` (ouvert avec le compte invité, pas encore accepté) ou `autre_compte` (ouvert avec un compte d'une autre adresse, donnée dans `ouvertePar` : il ne pourra pas accepter, il faut inviter cette adresse). L'ouverture est notée par l'aperçu (`POST /api/equipes/invitation/apercu`, colonnes `ouverteLe` et `ouvertePar`, migration `invitation_ouverture`). Les adresses se comparent sans tenir compte des majuscules, et une invitation dont l'adresse est déjà celle d'un membre n'est plus listée.

**Affecter une tâche, une relance ou un rendez-vous** : dans l'espace d'une équipe, une tâche, une relance (`relances`) ou un rendez-vous créé dans Me (`agenda`, avec un `id`) peut être confié à un membre (`affecteA` : l'identifiant de son compte, en plus du nom affiché dans `responsable`). Le serveur ne lit pas les éléments un à un ; à chaque `PUT` ou `PATCH /api/equipes/:id/espace` réussi qui contient des éléments affectés, il compare avec la version gardée (`src/services/equipes/affectations.ts`, testé dans `tests/affectations.test.ts`) et prévient la personne à qui un élément vient d'être confié ou reconfié : message dans la cloche de l'app, push et email (`NotificationService.affecter`). On ne prévient pas celui qui s'affecte lui-même, un compte qui n'est plus membre, ni pour une tâche faite ou une relance déjà obtenue ; 20 avis au plus par enregistrement. C'est un message d'un collègue et non un rappel : il part sans condition d'abonnement, mais chacun peut couper les emails et les notifications dans Mon compte › Notifications (et l'admin le canal « Mail à moi-même »). Un échec d'envoi n'empêche jamais l'enregistrement.

L'espace de l'équipe suit **exactement les mêmes révisions et les mêmes conflits** que l'espace privé : les deux passent par `src/services/espaces/document.ts` (voir la section suivante).

## Synchro entre appareils : versions et conflits

Chaque espace a un numéro de `revision`, augmenté de 1 à chaque écriture. L'app envoie avec son `PUT` la `baseRevision` qu'elle a lue en dernier ; l'écriture n'a lieu que si le serveur est encore à cette version (une seule requête SQL, donc sans course entre deux appareils). Sinon le serveur répond **409** avec la version actuelle, l'app fusionne les deux versions puis réessaie, au lieu d'écraser les changements de l'autre appareil.

Une app plus ancienne, qui n'envoie pas `baseRevision`, continue de fonctionner : sa dernière écriture gagne, comme avant.

**Synchro par différences** : une fois l'espace enregistré, l'app n'envoie plus tout le document mais seulement ce qui a changé depuis la version lue (`PATCH`, opérations calculées par `src/commun/patch.ts`) : une dépense ajoutée, une relance modifiée, une clé retirée. Les listes d'éléments à identifiant (relances, tâches, dépenses…) changent élément par élément ; le reste valeur par valeur. Mêmes versions et mêmes conflits que `PUT`. Si le serveur ne peut pas appliquer les différences (404 espace absent, 422 différences invalides) ou est ancien, l'app renvoie l'espace en entier. Un envoi complet accepte 10 Mo (2 Mo pour le reste de l'API), un espace enregistré 20 Mo au plus.

## Temps réel : `GET /api/sync/flux`

L'app ouverte laisse une requête **long polling** ouverte (25 s au plus). Le serveur la termine dès qu'il y a du neuf pour le compte et dit quoi relire : `mails` (une boîte a été relue), `espace:<révision>` (un autre appareil a écrit), `equipe:<id>:<révision>` (un membre a écrit dans l'équipe), `notifs` (nouvelle notification), `tout` (le journal ne permet plus de savoir : redémarrage du serveur, journal débordé). L'app renvoie le repère `boot` + `n` reçu à la réponse précédente ; sans repère, la première réponse est immédiate. Long polling plutôt que WebSocket : une simple requête GET, qui passe partout (web, iOS, Android, proxys) sans bibliothèque.

Tant qu'un compte a une attente ouverte, sa boîte Gmail ou Outlook est regardée toutes les 10 s (`src/cron/temps-reel.ts`) : un simple repère, relu en entier seulement s'il change. Personne d'ouvert : aucun appel aux fournisseurs. Le polling habituel de l'app reste le filet de sécurité. Le journal est **en mémoire** : avec plusieurs instances, un événement publié sur l'une n'atteint pas un appareil connecté à l'autre, qui le rattrape à sa prochaine relecture. Ce n'est pas du push fournisseur (Gmail Pub/Sub, webhooks Microsoft Graph) : l'arrivée d'un mail est vue en 10 s environ, pas à la milliseconde.

## Push des boîtes (Gmail et Outlook)

Facultatif. Sans réglage, le serveur regarde lui-même les boîtes (toutes les 10 s si l'app est ouverte, toutes les 2 min sinon) : rien ne change. Avec le push, **Gmail et Outlook préviennent le serveur dès qu'un mail arrive** : la boîte est relue dans la seconde, l'app ouverte l'affiche par le canal temps réel, et la notification de nouveau mail part sans attendre le passage de 2 minutes. Réservé aux comptes Pro, comme la surveillance des boîtes.

Le serveur crée l'abonnement tout seul à la prochaine synchro d'un compte connecté, et le renouvelle avant son terme (Gmail : 7 jours, Outlook : moins de 3 jours). Un abonnement refusé est réessayé une heure plus tard, sans bloquer la synchro.

**Outlook / Microsoft 365** (rien à faire dans le portail Azure, `Mail.ReadWrite` suffit) :
1. `PUBLIC_URL` en **https**, joignable depuis Internet.
2. `PUSH_SECRET` : une longue chaîne aléatoire (16 caractères au moins ; `openssl rand -hex 24`).

**Gmail** (Google Cloud, le projet qui porte déjà le client OAuth) :
1. Activer l'API **Cloud Pub/Sub**.
2. Pub/Sub > Sujets > **Créer un sujet** (ex. `gmail-me`). Copier son nom complet : `projects/<projet>/topics/gmail-me`.
3. Sur ce sujet, onglet Autorisations > **Ajouter un principal** `gmail-api-push@system.gserviceaccount.com` avec le rôle **Éditeur Pub/Sub** (Pub/Sub Publisher). Sans cela, Gmail ne peut pas publier.
4. Sur le sujet, **Créer un abonnement** de type **Push**, adresse : `{PUBLIC_URL}/api/push/google?jeton={PUSH_SECRET}`. Garder l'accusé de réception à 10 s.
5. Variables : `PUSH_SECRET` et `GMAIL_PUBSUB_TOPIC=projects/<projet>/topics/gmail-me`.

Redémarrer le serveur ; les abonnements se créent à la prochaine synchro (15 min) ou en reconnectant un compte. Le secret passe dans l'adresse (Pub/Sub ne signe pas autrement ses envois) : ne le publie pas, et change-le si besoin (les abonnements se recréent seuls). Routes : `POST /api/push/google` et `POST /api/push/microsoft/:id`, sans connexion mais protégées par le secret ; elles répondent tout de suite, la boîte est relue ensuite.

## Tâches planifiées, plusieurs instances

Les rappels (toutes les 5 min), la synchro des comptes connectés (toutes les 15 min) et l'analyse des mails préparée à l'avance (toutes les 15 min, 7 minutes après la synchro) tournent dans le processus du serveur. Un **verrou à bail dans la base** (table `VerrouCron`) garantit qu'un seul passage tourne à la fois, même avec plusieurs instances ou un redémarrage en plein passage : si l'instance tombe, son bail expire et une autre reprend au passage suivant.

**Hébergement gratuit (Render…)** : le serveur s'endort après un quart d'heure sans visite, et ses tâches planifiées avec lui. Sur Render, il s'appelle donc lui-même toutes les 10 minutes (`RENDER_EXTERNAL_URL`, ou `ADRESSE_PUBLIQUE` ailleurs ; `KEEP_ALIVE=false` pour couper). Et quand quelqu'un ouvre l'app, `GET /api/notifications` rattrape les rappels du jour que la tâche planifiée n'a pas pu créer (seulement dans la cloche, sans push ni email).

**Rappel d'absence** : si le compte n'a pas ouvert Me depuis 2 jours, une notification et un push partent le matin, une fois à 2, 5, 10 et 21 jours (`notifs.absence: false` pour le couper). La dernière visite est le plus récent de `User.updatedAt` (l'app écrit le fuseau à chaque ouverture) et `Espace.majLe`.

**Le réveil depuis l'extérieur** : un serveur endormi ne peut pas se réveiller seul, et le rappel du matin n'arrive alors qu'à l'ouverture de l'app. Le dépôt contient un rendez-vous GitHub Actions (`.github/workflows/reveil.yml`) qui appelle `/api/health` toutes les 10 minutes. Il suffit de régler la variable de dépôt **`API_URL`** (Settings > Secrets and variables > Actions > Variables), par exemple `https://me-api.onrender.com`. Sans elle, il ne fait rien. GitHub peut retarder une exécution de quelques minutes, et suspend les rendez-vous d'un dépôt public sans activité depuis 60 jours (un commit suffit à les relancer) ; au réveil, le serveur rattrape les rappels des 45 dernières minutes.

Pour ne faire tourner les tâches que sur une instance, mets `RUN_CRONS=false` sur les autres (par défaut, toutes les instances les lancent, ce qui reste sûr grâce au verrou).

## Sauvegardes

- **Base hébergée** (Render, Neon, Railway…) : active les sauvegardes automatiques du plan, et vérifie qu'une restauration fonctionne.
- **Sauvegarde manuelle** : `scripts/sauvegarde.sh` fait un `pg_dump` compressé de `DATABASE_URL` (`./scripts/sauvegarde.sh [dossier]`). Restauration : `pg_restore --clean --if-exists -d "$DATABASE_URL" fichier.dump`.
- **Données d'un seul compte** : chaque utilisateur peut les exporter avec `GET /api/auth/me/export`.

## Tests

```bash
npm test    # lanceur natif de Node via tsx : rappels (dont plans de projet), prévisions et budgets par catégories, modes, équipes, chiffrement des jetons, JWT, validation
npm run eval:mails                         # note l'analyse des mails sur le jeu d'essai eval/mails.json (30 mails inventés), avec le vrai modèle : OPENAI_API_KEY requis
npm run eval:mails -- --modele gpt-4.1     # comparer un autre modèle ; --sans-contexte mesure l'apport du fil et du crm
npm run eval:mails -- --fort gpt-4.1       # tri par le modèle habituel, mails importants repris par le modèle fort (comme le serveur)
```

## Organisation

```
prisma/schema.prisma     modèles User, Espace, Config, Integration, Equipe, VerrouCron…
src/app.ts               serveur Express et gestion des erreurs
src/routes/              une route par domaine
src/controllers/         lecture de la requête, réponse HTTP
src/services/            logique métier et accès à la base
src/services/integrations/  un connecteur par service externe
src/services/espaces/    le contrat de révision, partagé par l'espace privé et celui d'une équipe
src/services/equipes/    les droits de chaque rôle
src/commun/              code partagé avec l'app, qui en garde une copie exacte vérifiée par sa CI (voir src/commun/README.md) :
                         rappels (calcul.ts, modes.ts, jours.ts), previsions.ts, objectifs.ts, projets.ts, synchro par différences (patch.ts)
src/cron/                synchronisation (15 min) et rappels (5 min)
src/middlewares/         JWT, rôle admin, validation zod, limites de débit
src/validators/          schémas zod
src/utils/crypto.ts      chiffrement des jetons
```

## Prochaines étapes

D'autres services (Notion, Asana, Todoist, iCloud), et, si les données grossissent encore, sortir de l'espace JSON les listes qui s'allongent (dépenses, relances, journal) vers des tables SQL : la synchro par différences envoie déjà ces listes élément par élément.

## Justificatifs de dépenses (Cloudinary)

Une dépense peut porter des photos de reçus et des PDF de factures. L'app envoie le fichier à `POST /api/justificatifs`, me-api le dépose chez Cloudinary avec sa clé secrète et renvoie une fiche que l'app range dans la dépense (`justificatifs`), donc dans l'espace synchronisé.

- **Sans secret (preset non signé)** : dans Cloudinary, *Settings › Upload › Upload presets › Add upload preset*, « Signing mode » sur **Unsigned**, « Delivery type » sur **upload**, formats permis `jpg, png, webp, heic, pdf`, 10 Mo au plus. Puis `CLOUDINARY_CLOUD_NAME=<compte>` et `CLOUDINARY_UPLOAD_PRESET=<nom du preset>`. Le preset passe devant `CLOUDINARY_URL` pour l'envoi ; sans clé ni secret, les fichiers ne sont jamais supprimés de Cloudinary (ménage, photo remplacée). Les adresses Cloudinary restent sur le serveur : l'app passe toujours par `/justificatifs/ouvrir`.
- **Configurer** : sur [cloudinary.com](https://cloudinary.com) (l'offre gratuite suffit), copie l'« API environment variable » du tableau de bord dans `CLOUDINARY_URL` (`cloudinary://<clé>:<secret>@<cloud>`), ou remplis `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` et `CLOUDINARY_API_SECRET`. Sans elles, `GET /api/justificatifs` répond `disponible: false` et l'app cache le bouton.
- **PDF** : sur un compte gratuit, Cloudinary bloque l'ouverture des PDF tant que *Settings > Security > « Allow delivery of PDF and ZIP files »* n'est pas coché. Les vignettes (première page en JPEG) marchent sans.
- **Rangement** : un dossier par compte (`me/justificatifs/<userId>`) et un par équipe (`me/justificatifs/equipe-<id>`) ; `CLOUDINARY_DOSSIER` change la racine.
- **Ménage** : la table `Justificatif` garde chaque dépôt. Chaque nuit, un fichier déposé il y a plus de 7 jours qu'aucune dépense de son espace ne mentionne plus (retiré, dépense supprimée, ajout abandonné) est effacé de Cloudinary. Supprimer un compte efface ses justificatifs, supprimer une équipe ceux de son espace.
- Les adresses des fichiers sont publiques mais impossibles à deviner (identifiant aléatoire), comme un lien de partage.
- **Lecture par l'IA** (Pro) : `POST /api/justificatifs/analyse` demande à Cloudinary la photo ou la 1re page du PDF en JPEG (1600 px), l'envoie au modèle de l'assistant (il doit lire les images : gpt-4o-mini, gpt-4.1, gpt-5…) avec les catégories de l'utilisateur, et renvoie montant, devise, date, heure, commerçant et catégorie, en JSON imposé puis relu (`lecture-ia.ts`, testé dans `tests/lecture-facture.test.ts`). Rien n'est enregistré : l'app pré-remplit la dépense et l'utilisateur relit.
- Le code est dans `src/services/justificatifs/` (`cloudinary.ts` : appels REST signés sans SDK ; `fichiers.ts` : types acceptés, vignettes ; `stock.ts` : ménage), testé dans `tests/justificatifs.test.ts`.

## Abonnements

Activés par `ABONNEMENTS=true` ; sans cette variable, tout reste ouvert comme avant. **Le jour de l'activation, pose aussi `ABONNEMENTS_DEPUIS` à la date du jour** (ex. `2026-11-15`) : chaque compte qui a un essai garde au moins 14 jours d'essai à partir de cette date, et reçoit l'avis de fin d'essai. Sans elle, les essais notés à la migration ou à l'inscription peuvent être déjà finis le jour où l'on active. Le code est dans `src/services/abonnements/` (`offres.ts`, module pur testé dans `tests/abonnements.test.ts`).

| Offre | Ce qu'elle donne |
| --- | --- |
| **Essai** | Tout Pro pendant 14 jours, sans paiement, à la création du compte, une fois par personne. Au plus tôt 14 jours après `ABONNEMENTS_DEPUIS`. |
| **Gratuit** | Tout l'espace personnel : tâches, relances, habitudes, projets, finances de base (budgets, dépenses, revenus, objectifs, statistiques, export), récompenses, rappels dans l'app. Rejoindre une équipe sur invitation. |
| **Finances** | En plus, les finances avancées (`FONCTIONS_FINANCES`) : reçus joints (`POST /api/justificatifs`), import de relevés, plusieurs comptes et devises, prêts entre personnes, paiements à venir, bilan du mois, et les alertes des finances (budgets, objectifs, prêts, échéances, bilan) en push et par email. 3,99 $ par mois ou 43,89 $ par an. |
| **Projets** | En plus, la gestion de projets avancée (`FONCTIONS_PROJETS`) : vues d'ensemble (Ensemble, Feuille de route, À compléter), rapport trimestriel et piliers, IA des projets (`POST /api/assistant` avec un `type` `projet_…`, réservé à `projetsIA`), mails aux responsables et commandes vocales. Sans les finances avancées : distincte de Finances. 3,99 $ par mois ou 43,89 $ par an. |
| **Pro** | Tout Finances et tout Projets, plus : copilote IA, comptes connectés (connexion, lecture, écriture, synchro), création d'équipes et invitations, rappels par email et push. 6,99 $ par mois ou 76,89 $ par an. C'est **Pro 0** : sans réunions. |
| **Pro 1, 2, 3** | Tout Pro, plus l'enregistrement des réunions, leur transcription et leur résumé, avec l'attribution des tâches aux membres, projets et plannings : 5, 20 ou 40 h d'audio par mois (sans report). Le prix s'ajoute à celui de Pro : Pro 1 = 6,99 + 2,99 = 9,98 $ par mois, Pro 2 = 13,98 $, Pro 3 = 19,98 $ (par an : 109,78, 153,78 et 219,78 $). L'essai de 14 jours offre 45 minutes de réunion, une fois. |

- Une route réservée sans la bonne formule répond **402** `ABONNEMENT_REQUIS` (avec `fonction` et `formule`, middleware `requireFonction`). Les admins ont toujours tout. Sans Pro, on peut encore voir et déconnecter ses comptes connectés ; la synchro planifiée les ignore, et les rappels restent dans l'app.
- **Paiement prépayé, sans renouvellement automatique** : un paiement FlexPaie (mobile money) ouvre un mois ou un an. Payer avant la fin ajoute la période à la fin en cours ; payer pendant l'essai la fait commencer à la fin de l'essai. Rien n'est prélevé automatiquement : Me prévient 7 jours puis la veille de la fin (dans l'app et par email), et 3 jours avant la fin de l'essai (sauf si une formule payée prend le relais).
- **Changer de formule** : le temps payé qui reste est converti au prorata des prix mensuels (`prolonger`), puis la nouvelle période s'y ajoute. Une formule Finances ou Projets payée pendant l'essai prend le relais à sa fin ; pendant l'essai, le compte garde tout. Un compte payé avant les trois formules (`abonnementFormule` vide) a Pro, et un Pro payé avant les paliers est Pro 0 (`abonnementPalier` = 0). Changer de palier convertit aussi le temps restant au prorata des prix (palier compris). Les heures de réunion se comptent dans `UsageReunion` (une ligne par compte et par mois, ou « essai ») : `POST /api/assistant/transcription` refuse en 402 `QUOTA_REUNIONS` quand il ne reste pas assez, et ne compte une réunion qu'une fois transcrite ; la durée annoncée par l'app est bornée par le poids du fichier.
- **Sécurité du paiement** : le retour de FlexPaie sert seulement à retrouver la commande, qui est toujours revérifiée auprès de FlexPaie (montant et devise compris) ; un paiement ne prolonge Pro qu'une fois, même si le retour arrive deux fois. Sans montant confirmé par FlexPaie, Pro ne s'ouvre pas. Les paiements dont le retour s'est perdu sont revérifiés toutes les 5 minutes pendant 24 h, puis passent en `expire` ; un paiement `expire` ou `abandonne` est encore revérifié une fois par heure pendant 7 jours, et s'il est finalement payé, Pro s'ouvre et la personne est prévenue (app et email). On ne peut pas lancer un second paiement tant qu'un premier est `en_attente` : il faut d'abord l'abandonner. L'adresse de retour est limitée à 60 appels par minute et par IP.
- **Essai unique** : à la suppression d'un compte qui a eu un essai, une empreinte HMAC (avec `JWT_SECRET`) de son email normalisé et de son identifiant Google est gardée dans `EssaiUtilise` ; un nouveau compte avec la même empreinte commence en Gratuit. L'adresse elle-même n'est pas gardée (`src/services/abonnements/essai-unique.ts`).
- **Suppression du compte** : les paiements restent pour la comptabilité, détachés du compte et sans numéro de téléphone.
- **CGV** : payer exige `accepteCgv` et `accesImmediat` (demande d'accès immédiat, qui encadre le droit de rétractation). La version des CGV et l'accès immédiat sont notés sur chaque paiement (chaque période est un contrat), et les dernières CGV acceptées sur le compte (`VERSION_CGV` dans `offres.ts`, à changer avec `cgv.html` de me-mobile).
- Les prix de `offres.ts` doivent rester identiques à ceux de `me-mobile/public/cgv.html`.
