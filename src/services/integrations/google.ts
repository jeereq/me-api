import { agendasALire, appliquerLibelles, extrait, rangerMails, type AgendaDispo, type MailImporte } from './choix.js';
import { base64Url, destinatairesReponse, ErreurSaisie, lendemain, lireAdresses, messageNouveau, messageRfc822, verifierRendezvous, verifierTache } from './ecriture.js';
import { bearer, ErreurExterne, form, jour, json, local, nomContact, passe, urlRetour } from './http.js';
import { cidsDe, enMailRiche, htmlEnBlocs, MAX_IMAGE_OCTETS, messageDuFil, normaliserCid, remplirImages, texteDeBlocs } from './html-mail.js';
import { decoderEntites, htmlDeGmail, htmlEnTexte, partieGmail, piecesDeGmail, texteDeGmail, type PartieGmail } from './lecture.js';
import { requetePersonneGmail } from './personnes.js';
import { selonExpediteur } from './mail-teams.js';
import { requeteGmail } from './recherche.js';
import { rangerDossiers } from './choix.js';
import { FIL_MAX, vide, type Connecteur, type DossierMail, type Elements, type GenreDossier, type LibelleDispo } from './types.js';

const CAL = 'https://www.googleapis.com/calendar/v3';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TASKS = 'https://tasks.googleapis.com/tasks/v1';
// Lecture ET écriture : lire et écrire des mails, tenir l'agenda et les tâches depuis Me.
// `gmail.modify` couvre tout ce que Me fait dans Gmail : lire, marquer comme lu, archiver, étiqueter et envoyer. Google demande le strict nécessaire.
const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events',
  // `calendar.events` ne donne pas la liste des agendas.
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/tasks',
];
const id = () => process.env.GOOGLE_CLIENT_ID || '';
const secret = () => process.env.GOOGLE_CLIENT_SECRET || '';

type Token = { access_token: string; refresh_token?: string; expires_in: number };
type Event = { id: string; summary?: string; location?: string; htmlLink?: string; status?: string; start: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string } };
type Cal = { id: string; summary?: string; summaryOverride?: string; selected?: boolean; primary?: boolean; backgroundColor?: string };
type Header = { name: string; value: string };
type Message = { id: string; threadId: string; labelIds?: string[]; internalDate?: string; snippet?: string; payload?: PartieGmail & { headers?: Header[] } };
type Libelle = { id: string; name: string; type?: 'system' | 'user'; color?: { backgroundColor?: string } };

/** Les libellés créés par l'utilisateur (pas INBOX, UNREAD…), par identifiant : ce sont eux que Me montre comme étiquettes. */
const libellesDuCompte = async (accessToken: string) => {
  const { labels = [] } = await json<{ labels?: Libelle[] }>('Gmail', `${GMAIL}/labels`, bearer(accessToken));
  return new Map(labels.filter((l) => l.type === 'user').map((l) => [l.id, l]));
};
const nomsLibelles = (ids: string[] | undefined, parId: Map<string, Libelle>) => (ids ?? []).map((x) => parId.get(x)?.name).filter((n): n is string => !!n);

/** Les en-têtes de messages, 20 appels à la fois : Gmail limite le débit par utilisateur. */
async function lireMeta(auth: ReturnType<typeof bearer>, ids: string[]): Promise<Message[]> {
  const out: Message[] = [];
  for (let i = 0; i < ids.length; i += 20)
    out.push(...(await Promise.all(ids.slice(i, i + 20).map((m) => json<Message>('Gmail', `${GMAIL}/messages/${m}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Message-ID&metadataHeaders=References`, auth)))));
  return out;
}

/** Un message Gmail tel que l'app le liste ; un message envoyé montre à qui il est parti. */
function versMailImporte(m: Message, fuseau: string, parId: Map<string, Libelle>, envoye = false, dossier?: string): MailImporte {
  const d = m.internalDate ? local(new Date(Number(m.internalDate)), fuseau) : { date: jour(0, fuseau), heure: undefined };
  const qui = envoye ? listeAdresses(entete(m, 'To'))[0] ?? '' : entete(m, 'From');
  const libelles = nomsLibelles(m.labelIds, parId);
  return {
    id: m.id,
    fil: m.threadId,
    sujet: entete(m, 'Subject') || '(sans objet)',
    contact: nomContact(qui),
    adresse: qui,
    messageId: entete(m, 'Message-ID') || undefined,
    references: entete(m, 'References') || undefined,
    date: d.date,
    heure: d.heure,
    sens: envoye ? 'envoye' : 'recu',
    nonLu: m.labelIds?.includes('UNREAD'),
    lien: lienMail(m.threadId),
    source: 'gmail',
    extrait: extrait(decoderEntites(m.snippet ?? '')),
    ...(libelles.length ? { libelles } : {}),
    ...(dossier ? { dossier } : {}),
  };
}

/** Les libellés système que Me montre comme dossiers, dans l'ordre de Gmail. */
const SYSTEME: [string, string, GenreDossier][] = [
  ['INBOX', 'Boîte de réception', 'reception'],
  ['STARRED', 'Suivis', 'suivis'],
  ['IMPORTANT', 'Importants', 'importants'],
  ['SENT', 'Envoyés', 'envoyes'],
  ['DRAFT', 'Brouillons', 'brouillons'],
  ['SPAM', 'Spam', 'indesirables'],
  ['TRASH', 'Corbeille', 'supprimes'],
];

/** Un droit refusé par l'utilisateur sur un service : rien à lire de ce côté, les autres services continuent. */
const sansDroit = <T,>(vide: T) => (e: unknown): T => {
  if (e instanceof ErreurExterne && e.auth) return vide;
  throw e;
};

/** La liste des agendas du compte, nommée comme dans Google Agenda. */
const listeAgendas = async (accessToken: string): Promise<AgendaDispo[]> => {
  let items: Cal[] = [];
  try {
    ({ items = [] } = await json<{ items?: Cal[] }>('Google Agenda', `${CAL}/users/me/calendarList?minAccessRole=reader`, bearer(accessToken)));
  } catch (e) {
    // Un compte connecté sans le droit de voir la liste garde l'agenda principal, et surtout ses mails et ses tâches.
    if (!(e instanceof ErreurExterne && e.auth)) throw e;
    return [{ id: 'primary', nom: 'Agenda principal', principal: true, visible: true }];
  }
  return items.map((c) => ({ id: c.id, nom: c.summaryOverride || c.summary || c.id, principal: c.primary, visible: c.selected !== false, couleur: c.backgroundColor }));
};

const entete = (m: Message, nom: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === nom.toLowerCase())?.value || '';
/** Le mail n'existe plus chez le service ; seul un accès retiré reste une erreur. */
const sansAuth = (e: unknown): never[] => {
  if (e instanceof ErreurExterne && e.auth) throw e;
  return [];
};
const lienMail = (threadId: string) => `https://mail.google.com/mail/u/0/#all/${threadId}`;
/** Les adresses d'un en-tête « To » ou « Cc » : « Marie <marie@x.fr>, paul@y.fr ». */
const listeAdresses = (h: string) => h.split(',').map((x) => x.trim()).filter(Boolean);

/** Un appel JSON avec corps : même en-tête d'autorisation, plus le type de contenu. */
const corpsJson = (accessToken: string, method: string, corps: unknown) => ({ method, headers: { ...bearer(accessToken).headers, 'Content-Type': 'application/json' }, body: JSON.stringify(corps) });

/** Un rendez-vous au format de Google Agenda ; une journée entière se note par des dates, fin exclue. */
function corpsEvenement(e: { titre: string; date: string; debut?: string; fin?: string; lieu?: string; journee?: boolean; fuseau: string }) {
  const v = verifierRendezvous(e);
  const quand = v.journee
    ? { start: { date: v.date }, end: { date: lendemain(v.date) } }
    : { start: { dateTime: `${v.date}T${v.debut}:00`, timeZone: e.fuseau }, end: { dateTime: `${v.date}T${v.fin}:00`, timeZone: e.fuseau } };
  return { summary: v.titre, ...(v.lieu ? { location: v.lieu } : {}), ...quand };
}

/** Envoie un message Gmail : un message avec pièces jointes passe par l'adresse d'envoi de fichiers, l'autre serait refusé au-delà de quelques Mo. */
async function envoyerGmail(accessToken: string, message: string, fil?: string, avecPieces?: boolean) {
  if (!avecPieces) return json<{ id: string; threadId: string }>('Gmail', `${GMAIL}/messages/send`, corpsJson(accessToken, 'POST', { raw: base64Url(message), ...(fil ? { threadId: fil } : {}) }));
  const frontiere = `me-envoi-${Date.now().toString(36)}`;
  const corps = [`--${frontiere}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(fil ? { threadId: fil } : {}), `--${frontiere}`, 'Content-Type: message/rfc822', '', message, `--${frontiere}--`, ''].join('\r\n');
  return json<{ id: string; threadId: string }>('Gmail', 'https://www.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart', { method: 'POST', signal: AbortSignal.timeout(120_000), headers: { ...bearer(accessToken).headers, 'Content-Type': `multipart/related; boundary=${frontiere}` }, body: corps });
}

const urlModifier = (m: { mailId: string; fil?: string }) => (m.fil ? `${GMAIL}/threads/${encodeURIComponent(m.fil)}/modify` : `${GMAIL}/messages/${encodeURIComponent(m.mailId)}/modify`);

export const google: Connecteur = {
  fournisseur: 'GOOGLE',
  nom: 'Google',
  sources: ['google_agenda', 'google_taches', 'gmail'],
  ctx: 'perso',
  configure: () => !!(id() && secret() && process.env.PUBLIC_URL),

  urlAutorisation: (state) =>
    `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: id(),
      redirect_uri: urlRetour('google'),
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent select_account',
      // Pas d'`include_granted_scopes` : l'écran de consentement doit montrer ces habilitations-là et rien d'autre.
      // Avec l'autorisation incrémentale, celui qui s'est déjà connecté avec Google voyait un écran qui cumulait
      // aussi `profile`, donc un écran différent de ce que la console déclare — ce que la vérification Google refuse.
      state,
    })}`,

  async echanger(code) {
    const t = await json<Token>('Google', 'https://oauth2.googleapis.com/token', form({ client_id: id(), client_secret: secret(), grant_type: 'authorization_code', code, redirect_uri: urlRetour('google') }));
    const moi = await json<{ email?: string }>('Google', 'https://openidconnect.googleapis.com/v1/userinfo', bearer(t.access_token));
    return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: new Date(Date.now() + t.expires_in * 1000), compte: moi.email || 'Compte Google' };
  },

  async rafraichir(refreshToken) {
    const t = await json<Token>('Google', 'https://oauth2.googleapis.com/token', form({ client_id: id(), client_secret: secret(), grant_type: 'refresh_token', refresh_token: refreshToken }));
    return { accessToken: t.access_token, refreshToken: t.refresh_token ?? refreshToken, expiresAt: new Date(Date.now() + t.expires_in * 1000) };
  },

  agendas: ({ accessToken }) => listeAgendas(accessToken),

  async importer({ jetons, fuseau, delaiRelance, prefs, agendas: choisis, chargement }) {
    const out: Elements = vide();
    const auth = bearer(jetons.accessToken);
    const agenda = prefs('google_agenda');
    const gmail = prefs('gmail');

    // Agenda : 14 jours, tous les agendas affichés dans Google Agenda (ou ceux du filtre).
    if (agenda.actif && agenda.imports.includes('agenda')) {
      const cals = agendasALire(await listeAgendas(jetons.accessToken), choisis, agenda.filtre);
      const timeMin = new Date().toISOString().slice(0, 10) + 'T00:00:00Z';
      const timeMax = new Date(Date.now() + 14 * 86400000).toISOString();
      for (const cal of cals) {
        const q = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '100', timeZone: fuseau });
        // L'agenda décoché sur l'écran de Google n'empêche pas de lire les mails et les tâches.
        const { items: evs = [] } = await json<{ items?: Event[] }>('Google Agenda', `${CAL}/calendars/${encodeURIComponent(cal.id)}/events?${q}`, auth).catch(sansDroit<{ items?: Event[] }>({}));
        for (const e of evs) {
          if (e.status === 'cancelled') continue;
          const base = { id: `${cal.id}:${e.id}`, titre: e.summary || '(sans titre)', lieu: e.location, source: 'google_agenda' as const, lien: e.htmlLink, agenda: cal.nom };
          if (e.start.date) out.agenda.push({ ...base, date: e.start.date, debut: 'Journée' });
          else if (e.start.dateTime) {
            const d = local(e.start.dateTime, fuseau);
            out.agenda.push({ ...base, date: d.date, debut: d.heure, fin: e.end?.dateTime ? local(e.end.dateTime, fuseau).heure : undefined });
          }
        }
      }
    }

    const filtreGmail = gmail.filtre.length ? ` {${gmail.filtre.map((f) => `label:${f.replace(/\s+/g, '-')}`).join(' ')}}` : '';
    const lire = (ids: string[]) => lireMeta(auth, ids);

    // Tâches : mails suivis (étoile) des 30 derniers jours.
    if (gmail.actif && gmail.imports.includes('taches')) {
      const { messages = [] } = await json<{ messages?: { id: string }[] }>('Gmail', `${GMAIL}/messages?${new URLSearchParams({ q: `is:starred newer_than:30d${filtreGmail}`, maxResults: '20' })}`, auth);
      for (const m of await lire(messages.map((x) => x.id))) {
        const sujet = entete(m, 'Subject') || '(sans objet)';
        const de = entete(m, 'From');
        out.taches.push({ id: m.id, titre: `${sujet} · ${nomContact(de)}`, echeance: null, source: 'gmail', lien: lienMail(m.threadId), mail: { fil: m.threadId, sujet, contact: nomContact(de), adresse: de || undefined } });
      }
    }

    // Relances : fils dont le dernier message vient de moi, envoyé il y a plus de N jours, sans réponse.
    if (gmail.actif && gmail.imports.includes('relances')) {
      const q = `in:sent older_than:${delaiRelance}d newer_than:30d${filtreGmail}`;
      const { threads = [] } = await json<{ threads?: { id: string }[] }>('Gmail', `${GMAIL}/threads?${new URLSearchParams({ q, maxResults: '15' })}`, auth);
      for (const t of threads) {
        const fil = await json<{ messages?: Message[] }>('Gmail', `${GMAIL}/threads/${t.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=To`, auth);
        const dernier = fil.messages?.at(-1);
        if (!dernier?.labelIds?.includes('SENT')) continue;
        const a = entete(dernier, 'To').split(',')[0];
        const sujet = entete(fil.messages![0], 'Subject') || '(sans objet)';
        out.relances.push({
          id: t.id,
          contact: nomContact(a),
          sujet,
          date: jour(0, fuseau),
          source: 'gmail',
          lien: lienMail(t.id),
          mail: { fil: t.id, sujet, contact: nomContact(a), adresse: a.trim() || undefined },
        });
      }
    }

    // Google Tasks : les tâches ouvertes des listes du compte, pour les cocher depuis Me.
    const gtaches = prefs('google_taches');
    if (gtaches.actif && gtaches.imports.includes('taches')) {
      const { items: listes = [] } = await json<{ items?: { id: string; title?: string }[] }>('Google Tasks', `${TASKS}/users/@me/lists?maxResults=50`, auth).catch(sansDroit<{ items?: { id: string; title?: string }[] }>({}));
      for (const l of listes.filter((x) => passe(gtaches.filtre, x.title)).slice(0, 5)) {
        const q = new URLSearchParams({ showCompleted: 'false', showHidden: 'false', maxResults: '50' });
        const { items: tc = [] } = await json<{ items?: { id: string; title?: string; due?: string; status?: string }[] }>('Google Tasks', `${TASKS}/lists/${encodeURIComponent(l.id)}/tasks?${q}`, auth);
        for (const t of tc) {
          if (!t.title?.trim()) continue;
          out.taches.push({ id: `gtask:${l.id}:${t.id}`, titre: t.title, echeance: t.due ? t.due.slice(0, 10) : null, source: 'google_taches', liste: l.id });
        }
      }
    }

    // Boîte mail : les fils récents, pour lire et répondre depuis Me (objet, contact, date, extrait et libellés).
    if (gmail.actif && gmail.imports.includes('mails')) {
      const parId = await libellesDuCompte(jetons.accessToken).catch(() => new Map<string, Libelle>());
      out.libelles = [...parId.values()].map((l): LibelleDispo => ({ nom: l.name, ...(l.color?.backgroundColor ? { couleur: l.color.backgroundColor } : {}) })).sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));
      // Deux fois plus de messages que de fils voulus : plusieurs messages d'un même fil se replient en une ligne.
      const q = new URLSearchParams({ q: `in:inbox newer_than:${chargement.jours}d${filtreGmail}`, maxResults: String(Math.min(150, chargement.max * 2)) });
      const { messages = [] } = await json<{ messages?: { id: string }[] }>('Gmail', `${GMAIL}/messages?${q}`, auth);
      out.mails = rangerMails(
        (await lire(messages.map((x) => x.id))).map((m) => versMailImporte(m, fuseau, parId)),
        chargement.max,
      );
    }

    return out;
  },

  /* ---------- Écriture ---------- */

  async repondre({ accessToken }, r) {
    // Sans choix, la réponse va à tout le monde, comme « Répondre à tous » : personne ne disparaît du fil.
    const tous = r.dest ?? (await this.destinataires!({ accessToken }, { mailId: r.mailId, boite: r.boite, moi: r.moi ?? [] }).then((d) => ({ a: d.a.map((p) => p.adresse), cc: d.cc.map((p) => p.adresse) })).catch(() => null));
    const message = messageRfc822({ a: tous?.a.length ? tous.a : r.a, cc: tous?.a.length ? tous.cc : [], sujet: r.sujet, texte: r.texte, html: r.html, messageId: r.messageId, references: r.references, pieces: r.pieces });
    const env = await envoyerGmail(accessToken, message, r.fil, !!r.pieces?.length);
    return { lien: lienMail(env.threadId || r.fil || env.id) };
  },

  // `historyId` change à chaque événement de la boîte : mail reçu, envoyé, lu, rangé.
  async empreinte({ accessToken }) {
    const p = await json<{ historyId?: string }>('Gmail', `${GMAIL}/profile`, bearer(accessToken));
    return String(p.historyId ?? '');
  },

  // Gmail prévient le sujet Pub/Sub à chaque changement de la réception ; l'abonnement dure 7 jours, on le renouvelle bien avant.
  async abonnerPush({ accessToken }, { topic }) {
    const r = await json<{ expiration?: string }>('Gmail', `${GMAIL}/watch`, corpsJson(accessToken, 'POST', { topicName: topic, labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' }));
    return { id: 'watch', expireLe: Number(r.expiration) || Date.now() + 6 * 24 * 3600_000 };
  },

  async signature({ accessToken }) {
    const { sendAs = [] } = await json<{ sendAs?: { isDefault?: boolean; isPrimary?: boolean; signature?: string }[] }>('Gmail', `${GMAIL}/settings/sendAs`, bearer(accessToken));
    const adresse = sendAs.find((x) => x.isDefault && x.signature) ?? sendAs.find((x) => x.isPrimary && x.signature) ?? sendAs.find((x) => x.signature);
    return adresse?.signature ? htmlEnTexte(adresse.signature) : '';
  },

  async lirePiece({ accessToken }, { mailId, pieceId }) {
    const auth = bearer(accessToken);
    const url = `${GMAIL}/messages/${encodeURIComponent(mailId)}`;
    const m = await json<Message>('Gmail', `${url}?format=full`, auth);
    const p = partieGmail(m.payload, pieceId);
    if (!p?.body?.attachmentId && !p?.body?.data) throw new ErreurSaisie('Cette pièce jointe n’est plus dans le mail.');
    const donnee = p.body.data ?? (await json<{ data?: string }>('Gmail', `${url}/attachments/${encodeURIComponent(p.body.attachmentId ?? '')}`, { ...auth, signal: AbortSignal.timeout(120_000) })).data;
    if (!donnee) throw new ErreurSaisie('Cette pièce jointe n’a pas pu être lue.');
    return { nom: p.filename || 'piece-jointe', type: p.mimeType || 'application/octet-stream', octets: Buffer.from(donnee, 'base64url') };
  },

  async destinataires({ accessToken }, { mailId, moi }) {
    const noms = ['From', 'Reply-To', 'To', 'Cc'].map((n) => `metadataHeaders=${n}`).join('&');
    const m = await json<Message>('Gmail', `${GMAIL}/messages/${encodeURIComponent(mailId)}?format=metadata&${noms}`, bearer(accessToken));
    return destinatairesReponse({ de: lireAdresses(entete(m, 'From')), repondreA: lireAdresses(entete(m, 'Reply-To')), a: lireAdresses(entete(m, 'To')), cc: lireAdresses(entete(m, 'Cc')) }, moi);
  },

  async personnes({ accessToken }, q) {
    const auth = bearer(accessToken);
    const p = new URLSearchParams({ maxResults: '15', q: requetePersonneGmail(q) });
    const { messages = [] } = await json<{ messages?: { id: string }[] }>('Gmail', `${GMAIL}/messages?${p}`, auth);
    const noms = ['From', 'To', 'Cc'].map((n) => `metadataHeaders=${n}`).join('&');
    const lus = await Promise.all(messages.map((m) => json<Message>('Gmail', `${GMAIL}/messages/${m.id}?format=metadata&${noms}`, auth).catch(() => null)));
    return lus.flatMap((m) => (m ? [['From', 'To', 'Cc'].flatMap((n) => lireAdresses(entete(m, n)))] : []));
  },

  async lireMail({ accessToken }, mailId, fuseau, ou) {
    const auth = bearer(accessToken);
    // Avec le fil, un seul appel rend le mail et les messages plus anciens de l'échange.
    const fil = ou?.fil ? await json<{ messages?: Message[] }>('Gmail', `${GMAIL}/threads/${encodeURIComponent(ou.fil)}?format=full`, auth).catch(() => null) : null;
    const tous = fil?.messages ?? [];
    const m = tous.find((x) => x.id === mailId) ?? (await json<Message>('Gmail', `${GMAIL}/messages/${encodeURIComponent(mailId)}?format=full`, auth));
    const { texte, piecesJointes } = texteDeGmail(m.payload);
    const { html, images } = htmlDeGmail(m.payload);
    const lu = selonExpediteur(htmlEnBlocs(html), entete(m, 'From'));
    const corps = ou?.riche ? lu : null;
    const voulues = new Set(corps ? cidsDe(corps) : []);
    const utilisees = images.filter((x) => voulues.has(normaliserCid(x.cid)));
    const riche = corps ? enMailRiche(await remplirImages(corps, async (cid) => {
      const im = utilisees.find((x) => normaliserCid(x.cid) === cid);
      if (!im || im.size > MAX_IMAGE_OCTETS) return null;
      const donnee = im.data ?? (await json<{ data?: string }>('Gmail', `${GMAIL}/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(im.attachmentId ?? '')}`, auth)).data;
      return donnee ? { type: im.mimeType, base64: donnee.replace(/-/g, '+').replace(/_/g, '/') } : null;
    })) : undefined;
    const sansImages = new Set(utilisees.map((x) => x.filename).filter(Boolean));
    // Ouvert dans Me = lu. Un compte connecté sans ce droit reste « non lu » chez Gmail, sans bloquer la lecture.
    // Tout le fil, comme Gmail : la liste de Me signale un fil non lu tant qu'un de ses messages l'est, même ancien.
    const nonLu = [m, ...tous].some((x) => x.labelIds?.includes('UNREAD'));
    if (nonLu && !ou?.garderNonLu) {
      const url = ou?.fil ? `${GMAIL}/threads/${encodeURIComponent(ou.fil)}/modify` : `${GMAIL}/messages/${encodeURIComponent(mailId)}/modify`;
      await json('Gmail', url, corpsJson(accessToken, 'POST', { removeLabelIds: ['UNREAD'] })).catch((e) => console.error('Gmail : marquer comme lu', (e as Error).message));
    }
    const quand = (x: Message) => (x.internalDate ? local(new Date(Number(x.internalDate)), fuseau) : undefined);
    const d = quand(m);
    const de = entete(m, 'From');
    const parId = m.labelIds?.some((x) => x.startsWith('Label_')) ? await libellesDuCompte(accessToken).catch(() => new Map<string, Libelle>()) : new Map<string, Libelle>();
    // Toute la conversation, mes réponses comprises : les messages plus anciens (30 au plus) et les réponses arrivées depuis (30 au plus), dans l'ordre.
    const autres = tous.filter((x) => x.id !== m.id && !x.labelIds?.includes('DRAFT')).sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0));
    const dateDe = (x: Message) => Number(x.internalDate ?? 0);
    const apresIds = new Set(autres.filter((x) => dateDe(x) > dateDe(m)).slice(0, FIL_MAX).map((x) => x.id));
    const avant = [...autres.filter((x) => dateDe(x) <= dateDe(m)).slice(-FIL_MAX), ...autres.filter((x) => apresIds.has(x.id))];
    return {
      id: m.id,
      sujet: entete(m, 'Subject') || '(sans objet)',
      de: nomContact(de),
      adresse: de,
      a: listeAdresses(entete(m, 'To')),
      cc: listeAdresses(entete(m, 'Cc')),
      date: d?.date,
      heure: d?.heure,
      texte,
      ...(lu ? { message: texteDeBlocs(lu.blocs) } : {}),
      ...(riche ? { riche } : {}),
      piecesJointes: piecesJointes.filter((n) => !sansImages.has(n)),
      pieces: piecesDeGmail(m.payload, sansImages as Set<string>),
      lien: lienMail(m.threadId),
      libelles: nomsLibelles(m.labelIds, parId),
      fil: avant.map((x) => {
        const c = texteDeGmail(x.payload);
        const q = quand(x);
        const exp = entete(x, 'From');
        const h = htmlDeGmail(x.payload);
        const decoupe = messageDuFil(h.html, ou?.riche);
        // Les images du texte (logo de signature) ne sont pas des pièces jointes.
        const images = new Set(h.images.map((i) => i.filename).filter(Boolean));
        return { id: x.id, ...(apresIds.has(x.id) ? { apres: true } : {}), de: nomContact(exp), adresse: exp, date: q?.date, heure: q?.heure, texte: c.texte, ...(decoupe ? { message: decoupe.message, ...(decoupe.riche ? { riche: decoupe.riche } : {}) } : {}), piecesJointes: c.piecesJointes.filter((n) => !images.has(n)), pieces: piecesDeGmail(x.payload, images as Set<string>) };
      }),
    };
  },

  async etiqueter({ accessToken }, e) {
    const parId = await libellesDuCompte(accessToken);
    const parNom = new Map([...parId.values()].map((l) => [l.name.toLowerCase(), l.id]));
    // Une étiquette nouvelle devient un libellé Gmail, visible aussi dans Gmail.
    for (const nom of e.ajouter.filter((n) => !parNom.has(n.toLowerCase()))) {
      const cree = await json<Libelle>('Gmail', `${GMAIL}/labels`, corpsJson(accessToken, 'POST', { name: nom, labelListVisibility: 'labelShow', messageListVisibility: 'show' }));
      parId.set(cree.id, { ...cree, type: 'user' });
      parNom.set(cree.name.toLowerCase(), cree.id);
    }
    const ids = (l: string[]) => l.map((n) => parNom.get(n.toLowerCase())).filter((x): x is string => !!x);
    const corps = { addLabelIds: ids(e.ajouter), removeLabelIds: ids(e.retirer) };
    // Tout le fil, comme dans Gmail où les libellés se voient par conversation.
    if (e.fil) {
      const t = await json<{ messages?: Message[] }>('Gmail', `${GMAIL}/threads/${encodeURIComponent(e.fil)}/modify`, corpsJson(accessToken, 'POST', corps));
      return { libelles: [...new Set((t.messages ?? []).flatMap((x) => nomsLibelles(x.labelIds, parId)))] };
    }
    const m = await json<Message>('Gmail', `${GMAIL}/messages/${encodeURIComponent(e.mailId)}/modify`, corpsJson(accessToken, 'POST', corps));
    return { libelles: m.labelIds ? nomsLibelles(m.labelIds, parId) : appliquerLibelles([], e.ajouter, []) };
  },

  async dossiers({ accessToken }) {
    // Gmail n'a pas de dossiers : ses libellés en tiennent lieu (« Clients/Kin » est un sous-dossier de « Clients »).
    const auth = bearer(accessToken);
    const parId = await libellesDuCompte(accessToken);
    const parNom = new Map([...parId.values()].map((l) => [l.name, l.id]));
    const ids = [...SYSTEME.map(([id]) => id), ...[...parId.keys()].slice(0, 60)];
    const comptes = new Map<string, { messagesUnread?: number; messagesTotal?: number; threadsUnread?: number }>();
    for (let i = 0; i < ids.length; i += 20)
      await Promise.all(ids.slice(i, i + 20).map(async (id) => comptes.set(id, await json<{ messagesUnread?: number; messagesTotal?: number; threadsUnread?: number }>('Gmail', `${GMAIL}/labels/${encodeURIComponent(id)}`, auth).catch(() => ({})))));
    const systeme = SYSTEME.map(([id, nom, genre]): DossierMail => ({ id, nom, genre, nonLus: genre === 'envoyes' || genre === 'brouillons' ? 0 : comptes.get(id)?.threadsUnread ?? comptes.get(id)?.messagesUnread ?? 0, total: comptes.get(id)?.messagesTotal }));
    const perso = [...parId.values()].slice(0, 60).map((l): DossierMail => {
      const coupe = l.name.lastIndexOf('/');
      const parent = coupe > 0 ? parNom.get(l.name.slice(0, coupe)) : undefined;
      return { id: l.id, nom: coupe > 0 ? l.name.slice(coupe + 1) : l.name, ...(parent ? { parent } : {}), genre: 'autre', nonLus: comptes.get(l.id)?.threadsUnread ?? 0, total: comptes.get(l.id)?.messagesTotal };
    });
    return [...systeme, ...rangerDossiers(perso)];
  },

  async mailsDuDossier({ accessToken }, l) {
    const auth = bearer(accessToken);
    const q = new URLSearchParams({ labelIds: l.dossier, maxResults: String(l.max), ...(l.suivant ? { pageToken: l.suivant } : {}) });
    const { messages = [], nextPageToken } = await json<{ messages?: { id: string }[]; nextPageToken?: string }>('Gmail', `${GMAIL}/messages?${q}`, auth);
    const parId = await libellesDuCompte(accessToken).catch(() => new Map<string, Libelle>());
    const envoye = l.dossier === 'SENT' || l.dossier === 'DRAFT';
    return { mails: (await lireMeta(auth, messages.map((m) => m.id))).map((m) => versMailImporte(m, l.fuseau, parId, envoye, l.dossier)), ...(nextPageToken ? { suivant: nextPageToken } : {}) };
  },

  async chercherMails({ accessToken }, r) {
    const auth = bearer(accessToken);
    const q = new URLSearchParams({ maxResults: String(r.max), ...(requeteGmail(r) ? { q: requeteGmail(r) } : {}), ...(r.dossier ? { labelIds: r.dossier } : {}), ...(r.suivant ? { pageToken: r.suivant } : {}) });
    const { messages = [], nextPageToken } = await json<{ messages?: { id: string }[]; nextPageToken?: string }>('Gmail', `${GMAIL}/messages?${q}`, auth);
    const parId = await libellesDuCompte(accessToken).catch(() => new Map<string, Libelle>());
    const envoye = r.dossier === 'SENT' || r.dossier === 'DRAFT';
    return { mails: (await lireMeta(auth, messages.map((m) => m.id))).map((m) => versMailImporte(m, r.fuseau, parId, envoye, r.dossier)), ...(nextPageToken ? { suivant: nextPageToken } : {}) };
  },

  async mailDuFil({ accessToken }, f) {
    const auth = bearer(accessToken);
    const t = await json<{ messages?: { id: string }[] }>('Gmail', `${GMAIL}/threads/${encodeURIComponent(f.fil)}?format=minimal`, auth);
    const dernier = t.messages?.at(-1);
    if (!dernier) return null;
    const [m] = await lireMeta(auth, [dernier.id]);
    const parId = await libellesDuCompte(accessToken).catch(() => new Map<string, Libelle>());
    return versMailImporte(m, f.fuseau, parId, !!m.labelIds?.includes('SENT'));
  },

  async mailParId({ accessToken }, m) {
    const auth = bearer(accessToken);
    const [lu] = await lireMeta(auth, [encodeURIComponent(m.mailId)]).catch(sansAuth);
    if (!lu) return null;
    const parId = await libellesDuCompte(accessToken).catch(() => new Map<string, Libelle>());
    return versMailImporte(lu, m.fuseau, parId, !!lu.labelIds?.includes('SENT'));
  },

  async deplacer({ accessToken }, d) {
    // Ranger dans un libellé : on le pose, et on retire celui d'où vient le mail (sortir de la réception = archiver).
    const corps = { addLabelIds: [d.dossier], removeLabelIds: d.depuis && d.depuis !== d.dossier ? [d.depuis] : [] };
    const url = d.fil ? `${GMAIL}/threads/${encodeURIComponent(d.fil)}/modify` : `${GMAIL}/messages/${encodeURIComponent(d.mailId)}/modify`;
    await json('Gmail', url, corpsJson(accessToken, 'POST', corps));
  },

  async marquerLu({ accessToken }, m) {
    await json('Gmail', urlModifier(m), corpsJson(accessToken, 'POST', { removeLabelIds: ['UNREAD'] }));
  },

  async archiver({ accessToken }, m) {
    await json('Gmail', urlModifier(m), corpsJson(accessToken, 'POST', { removeLabelIds: ['INBOX', 'UNREAD'] }));
  },

  async envoyer({ accessToken }, n) {
    const env = await envoyerGmail(accessToken, messageNouveau(n), undefined, !!n.pieces?.length);
    return { lien: lienMail(env.threadId || env.id) };
  },

  async creerEvenement({ accessToken }, e) {
    const env = await json<{ id: string; htmlLink?: string }>('Google Agenda', `${CAL}/calendars/${encodeURIComponent(e.agendaId)}/events`, corpsJson(accessToken, 'POST', corpsEvenement(e)));
    return { id: env.id, lien: env.htmlLink };
  },

  async modifierEvenement({ accessToken }, e) {
    const env = await json<{ htmlLink?: string }>('Google Agenda', `${CAL}/calendars/${encodeURIComponent(e.agendaId)}/events/${encodeURIComponent(e.id)}`, corpsJson(accessToken, 'PATCH', corpsEvenement(e)));
    return { lien: env.htmlLink };
  },

  async supprimerEvenement({ accessToken }, e) {
    await json('Google Agenda', `${CAL}/calendars/${encodeURIComponent(e.agendaId)}/events/${encodeURIComponent(e.id)}`, { method: 'DELETE', ...bearer(accessToken) });
  },

  async listesTaches({ accessToken }) {
    const { items = [] } = await json<{ items?: { id: string; title?: string }[] }>('Google Tasks', `${TASKS}/users/@me/lists?maxResults=50`, bearer(accessToken));
    return items.map((l, i) => ({ id: l.id, nom: l.title || 'Mes tâches', principale: i === 0 }));
  },

  async creerTache({ accessToken }, t) {
    const v = verifierTache(t);
    const env = await json<{ id: string }>('Google Tasks', `${TASKS}/lists/${encodeURIComponent(t.listeId)}/tasks`, corpsJson(accessToken, 'POST', { title: v.titre, ...(v.echeance ? { due: `${v.echeance}T00:00:00.000Z` } : {}), status: v.fait ? 'completed' : 'needsAction' }));
    return { id: env.id };
  },

  async majTache({ accessToken }, t) {
    const v = verifierTache(t);
    // Google refuse « completed » posé à la main : c'est le statut qui fait foi, et il efface la date quand on rouvre.
    await json('Google Tasks', `${TASKS}/lists/${encodeURIComponent(t.listeId)}/tasks/${encodeURIComponent(t.id)}`, corpsJson(accessToken, 'PATCH', { title: v.titre, status: v.fait ? 'completed' : 'needsAction', ...(v.fait ? {} : { completed: null }), ...(v.echeance ? { due: `${v.echeance}T00:00:00.000Z` } : {}) }));
  },
};
