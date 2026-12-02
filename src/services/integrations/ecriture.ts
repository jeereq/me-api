/**
 * Ce que Me écrit dans les comptes connectés : réponses aux mails, rendez-vous, tâches.
 * Module pur (aucun appel réseau) : il compose, vérifie et met en forme ; les connecteurs se chargent d'envoyer.
 * Dates en texte « AAAA-MM-JJ », heures en « HH:MM ».
 */

import { randomBytes } from 'node:crypto';

import { htmlSignatureNet, texteDeSignatureHtml } from './signature-html.js';

export class ErreurSaisie extends Error {}

/* ---------- Réponse à un mail ---------- */

export type Reponse = {
  /** Adresse du destinataire (l'expéditeur du message auquel on répond), ou plusieurs. */
  a: string | string[];
  /** Les personnes en copie. */
  cc?: string[];
  pieces?: PieceAJoindre[];
  sujet: string;
  texte: string;
  /** Le même message en HTML (avec une signature mise en forme) ; `texte` en est la version simple. */
  html?: string;
  /** `Message-ID` du message d'origine : c'est lui qui raccroche la réponse au bon fil. */
  messageId?: string;
  /** `References` du message d'origine, à prolonger. */
  references?: string;
  /** Adresse du compte qui répond ; absente, le service met la sienne. */
  de?: string;
};

/** « Re: » une seule fois en tête, quelle que soit la casse d'origine et sans empiler les « Re: Re: ». */
export function sujetReponse(sujet: string): string {
  const net = (sujet || '').replace(/^(\s*(re|ref|rép|rep)\s*(\[\d+\])?\s*:\s*)+/i, '').trim();
  return `Re: ${net || '(sans objet)'}`;
}

/** Encodage MIME d'un en-tête qui contient autre chose que de l'ASCII (accents, émojis). */
export function enteteEncode(valeur: string): string {
  // eslint-disable-next-line no-control-regex
  if (!/[^\u0000-\u007F]/.test(valeur)) return valeur;
  return `=?UTF-8?B?${Buffer.from(valeur, 'utf8').toString('base64')}?=`;
}

/** Une adresse seule : « Marie Dupont <marie@exemple.fr> » devient « marie@exemple.fr ». */
export const adresseSeule = (v: string) => (v.match(/<([^>]+)>/)?.[1] ?? v).trim();

/* ---------- Signatures ---------- */

/** `texte` : la signature en texte simple (toujours là) ; `html` : sa version mise en forme, déjà nettoyée. */
export type SignatureMail = { id: string; nom: string; texte: string; html?: string };
export const MAX_SIGNATURES = 10;

/** Les signatures d'un compte, relues : une entrée abîmée est ignorée. */
export function signaturesValides(v: unknown): SignatureMail[] {
  if (!Array.isArray(v)) return [];
  return v
    .flatMap((s: Partial<SignatureMail> | null): SignatureMail[] => {
      if (!s || typeof s.id !== 'string' || !s.id || typeof s.nom !== 'string') return [];
      // Le HTML est relu à chaque fois : même une signature enregistrée autrement ne peut pas faire partir autre chose.
      const html = typeof s.html === 'string' ? htmlSignatureNet(s.html) : '';
      const texte = (typeof s.texte === 'string' && s.texte.trim() ? s.texte.trim() : html ? texteDeSignatureHtml(html) : '').slice(0, 2000);
      return texte || html ? [{ id: s.id, nom: s.nom.trim().slice(0, 60) || 'Signature', texte, ...(html ? { html } : {}) }] : [];
    })
    .slice(0, MAX_SIGNATURES);
}

/** La signature à mettre : celle choisie ; `null` : aucune ; rien de précisé (ou une signature retirée entre-temps) : celle par défaut. */
export function trouverSignature(p: { signatures?: SignatureMail[]; signatureDefaut?: string | null }, choix?: string | null): SignatureMail | undefined {
  if (choix === null) return undefined;
  const l = p.signatures ?? [];
  return l.find((s) => s.id === choix) ?? l.find((s) => s.id === p.signatureDefaut);
}

export const signatureChoisie = (p: { signatures?: SignatureMail[]; signatureDefaut?: string | null }, choix?: string | null): string | undefined => trouverSignature(p, choix)?.texte;

const compare = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();

/** Le texte suivi de sa signature. Déjà écrite à la fin du texte, elle n'est pas répétée. */
export function avecSignature(texte: string, signature?: string | null): string {
  // Un brouillon d'analyse pouvait finir par ce repère : il ne doit jamais partir.
  const t = texte.trim().replace(/\s*\[\s*(?:ton|votre)\s+pr[ée]nom\s*\]$/i, '');
  const s = signature?.trim();
  if (!s || compare(t).endsWith(compare(s))) return t;
  return `${t}\n\n${s}`;
}

/**
 * Le message en HTML quand la signature choisie en a un : le texte (retours à la ligne gardés) puis la signature mise en forme.
 * Sans signature HTML, rien : le mail part en texte simple comme avant. Le texte seul (sans la signature déjà écrite à sa fin) va dans le HTML.
 */
export function corpsAvecSignatureHtml(texte: string, signature?: SignatureMail): string | undefined {
  if (!signature?.html) return undefined;
  const lignes = texte.trim().replace(/\s*\[\s*(?:ton|votre)\s+pr[ée]nom\s*\]$/i, '').split('\n');
  let corps = lignes.join('\n').trim();
  for (let k = 1; k <= Math.min(lignes.length, 30); k++) {
    if (compare(lignes.slice(-k).join('\n')) === compare(signature.texte)) {
      corps = lignes.slice(0, -k).join('\n').trim();
      break;
    }
  }
  return `${corps ? `${texteEnHtml(corps)}<br><br>` : ''}${signature.html}`;
}

/* ---------- Texte dans une réponse Outlook ---------- */

/** Graph lit le commentaire d'une réponse comme du HTML : sans ça, les retours à la ligne disparaissent et un « < » serait pris pour une balise. */
export const texteEnHtml = (t: string) => t.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');

/* ---------- Pièces jointes ---------- */

export type PieceAJoindre = { nom: string; type: string; octets: Buffer };
export const MAX_PIECES = 10;
export const MAX_PIECES_OCTETS = 20 * 1024 * 1024;

/** Un nom de fichier sans chemin ni retour à la ligne ni guillemet : il finit dans un en-tête. */
export const nomDePiece = (nom: string) =>
  nom
    .replace(/^.*[\\/]/, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"]/g, '')
    .trim()
    .slice(0, 200) || 'piece-jointe';

const TYPES_PAR_EXTENSION: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain', csv: 'text/csv' };

/** Seuls les formats sans danger s'ouvrent dans le navigateur ; un fichier HTML ou SVG du mail ne doit pas s'exécuter sur l'adresse du serveur. */
export function enTetesPiece(nom: string, type: string) {
  const annonce = type.split(';')[0].trim().toLowerCase();
  // Bien des messageries annoncent un PDF comme un fichier quelconque : on regarde alors son extension. Le fichier reste servi dans un format sans script.
  const net = !annonce || annonce === 'application/octet-stream' ? (TYPES_PAR_EXTENSION[/\.([a-z0-9]+)$/i.exec(nom)?.[1]?.toLowerCase() ?? ''] ?? annonce) : annonce;
  const aOuvrir = /^(application\/pdf|image\/(png|jpe?g|gif|webp)|text\/(plain|csv))$/.test(net);
  const fichier = encodeURIComponent(nomDePiece(nom)).replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return { type: aOuvrir ? net : 'application/octet-stream', disposition: `${aOuvrir ? 'inline' : 'attachment'}; filename*=UTF-8''${fichier}` };
}

/** Vérifie ce qu'on s'apprête à joindre : ni trop de fichiers, ni trop lourd, ni fichier vide. */
export function verifierPieces(pieces: PieceAJoindre[]): PieceAJoindre[] {
  if (pieces.length > MAX_PIECES) throw new ErreurSaisie(`${MAX_PIECES} pièces jointes au plus.`);
  if (pieces.reduce((n, p) => n + p.octets.length, 0) > MAX_PIECES_OCTETS) throw new ErreurSaisie('Pièces jointes trop lourdes : 20 Mo au plus par mail.');
  const vide = pieces.find((p) => !p.octets.length);
  if (vide) throw new ErreurSaisie(`« ${vide.nom} » est vide.`);
  return pieces.map((p) => ({ ...p, nom: nomDePiece(p.nom), type: /^[\w.+-]+\/[\w.+-]+$/.test(p.type) ? p.type : 'application/octet-stream' }));
}

/** Les en-têtes du message, puis son texte et ses pièces jointes. Sans pièce jointe, le message reste un simple texte. */
function assembler(entetes: string[], texte: string, pieces: PieceAJoindre[] = [], frontiere = `me-${randomBytes(12).toString('hex')}`, html?: string): string {
  const simple = ['Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit'];
  // Texte et HTML côte à côte : le logiciel du destinataire prend le HTML, ou le texte s'il ne sait pas l'afficher. Le HTML part en base64 (lignes courtes).
  const alt = `${frontiere}-alt`;
  const alternative = html
    ? [`--${alt}`, ...simple, '', texte, `--${alt}`, 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', (Buffer.from(`<html><body>${html}</body></html>`, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join('\r\n'), `--${alt}--`]
    : null;
  if (!pieces.length) return alternative ? [...entetes, `Content-Type: multipart/alternative; boundary="${alt}"`, '', ...alternative, ''].join('\r\n') : [...entetes, ...simple, '', texte].join('\r\n');
  const parties = verifierPieces(pieces).map((p) => {
    const nom = encodeURIComponent(p.nom).replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return [`--${frontiere}`, `Content-Type: ${p.type}`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename*=UTF-8''${nom}`, '', (p.octets.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n')].join('\r\n');
  });
  const premiere = alternative ? [`--${frontiere}`, `Content-Type: multipart/alternative; boundary="${alt}"`, '', ...alternative] : [`--${frontiere}`, ...simple, '', texte];
  return [...entetes, `Content-Type: multipart/mixed; boundary="${frontiere}"`, '', ...premiere, ...parties, `--${frontiere}--`, ''].join('\r\n');
}

/** Une personne d'un mail. */
export type Personne = { nom?: string; adresse: string };

/** Un en-tête d'adresses : « Paul <p@x.fr>, "Doe, Jean" <j@x.fr>, a@x.fr ». Une virgule entre guillemets ne sépare rien. */
export function lireAdresses(entete: string): Personne[] {
  const morceaux: string[] = [];
  let courant = '';
  let guillemet = false;
  let chevron = false;
  for (const c of entete) {
    if (c === '"') guillemet = !guillemet;
    if (c === '<' && !guillemet) chevron = true;
    if (c === '>' && !guillemet) chevron = false;
    if ((c === ',' || c === ';') && !guillemet && !chevron) {
      morceaux.push(courant);
      courant = '';
    } else courant += c;
  }
  morceaux.push(courant);
  return morceaux.flatMap((m) => {
    const adresse = adresseSeule(m);
    if (!adresse.includes('@')) return [];
    const nom = m.includes('<') ? m.slice(0, m.indexOf('<')).replace(/"/g, '').trim() : '';
    return [{ ...(nom ? { nom } : {}), adresse }];
  });
}

const memeAdresse = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Qui reçoit une réponse à tous : l'expéditeur (ou son « Répondre à »), les autres destinataires, et les personnes en copie, sans soi-même ni doublon.
 * Si le mail vient de soi, la réponse repart vers ceux à qui il était adressé.
 */
export function destinatairesReponse(m: { de: Personne[]; repondreA?: Personne[]; a: Personne[]; cc: Personne[] }, moi: string[]): { a: Personne[]; cc: Personne[] } {
  const estMoi = (p: Personne) => moi.some((x) => memeAdresse(x, p.adresse));
  const vus = new Set<string>();
  const garder = (l: Personne[]) =>
    l.filter((p) => {
      const k = p.adresse.trim().toLowerCase();
      if (estMoi(p) || vus.has(k)) return false;
      vus.add(k);
      return true;
    });
  const premiers = m.repondreA?.length ? m.repondreA : m.de;
  const a = garder([...premiers, ...m.a]);
  const cc = garder(m.cc);
  // Tout le monde était en copie : le premier passe en destinataire, un mail en a besoin d'un.
  return a.length ? { a, cc } : { a: cc.slice(0, 1), cc: cc.slice(1) };
}

/** Le message complet au format RFC 2822, prêt à être envoyé par Gmail. */
export function messageRfc822(r: Reponse): string {
  const a = (Array.isArray(r.a) ? r.a : [r.a]).map(adresseSeule);
  if (!a.length || a.some((x) => !x.includes('@'))) throw new ErreurSaisie("L'adresse du destinataire est introuvable dans ce message.");
  if (!r.texte.trim()) throw new ErreurSaisie('Écris ta réponse avant de l’envoyer.');
  const cc = (r.cc ?? []).map(adresseSeule).filter((x) => x.includes('@'));
  const entetes = [
    `To: ${a.join(', ')}`,
    cc.length ? `Cc: ${cc.join(', ')}` : '',
    r.de ? `From: ${adresseSeule(r.de)}` : '',
    `Subject: ${enteteEncode(sujetReponse(r.sujet))}`,
    r.messageId ? `In-Reply-To: ${r.messageId}` : '',
    r.messageId ? `References: ${[r.references, r.messageId].filter(Boolean).join(' ')}` : '',
    'MIME-Version: 1.0',
  ].filter((l) => l !== '');
  return assembler(entetes, r.texte.trim(), r.pieces, undefined, r.html);
}

/* ---------- Nouveau mail ---------- */

const EMAIL = /^[^\s@<>(),;:]+@[^\s@<>(),;:]+\.[^\s@<>(),;:]+$/;

/** Les adresses d'un champ « À » : séparées par des virgules ou des points-virgules, « Nom <adresse> » accepté. */
export function adresses(v: string | undefined): string[] {
  const liste = (v || '')
    .split(/[,;]/)
    .map((x) => adresseSeule(x))
    .filter(Boolean);
  const fausse = liste.find((x) => !EMAIL.test(x));
  if (fausse) throw new ErreurSaisie(`« ${fausse} » n'est pas une adresse email.`);
  return [...new Set(liste.map((x) => x.toLowerCase()))];
}

export type Nouveau = { a: string[]; cc?: string[]; sujet: string; texte: string; /** Le même message en HTML (avec une signature mise en forme). */ html?: string; pieces?: PieceAJoindre[] };

/** Vérifie un nouveau mail avant l'envoi : au moins un destinataire, un texte, et un objet (« (sans objet) » sinon). */
export function verifierNouveau(m: Nouveau): Required<Omit<Nouveau, 'pieces' | 'html'>> & Pick<Nouveau, 'pieces' | 'html'> {
  if (!m.a.length) throw new ErreurSaisie('Indique à qui envoyer ce mail.');
  if (m.a.length + (m.cc?.length ?? 0) > 50) throw new ErreurSaisie('Cinquante destinataires au plus.');
  if (!m.texte.trim()) throw new ErreurSaisie('Écris ton message avant de l’envoyer.');
  return { a: m.a, cc: m.cc ?? [], sujet: m.sujet.trim() || '(sans objet)', texte: m.texte.trim(), ...(m.html ? { html: m.html } : {}), ...(m.pieces?.length ? { pieces: verifierPieces(m.pieces) } : {}) };
}

/** Un nouveau mail au format RFC 2822, prêt à être envoyé par Gmail. */
export function messageNouveau(m: Nouveau): string {
  const v = verifierNouveau(m);
  const entetes = [`To: ${v.a.join(', ')}`, ...(v.cc.length ? [`Cc: ${v.cc.join(', ')}`] : []), `Subject: ${enteteEncode(v.sujet)}`, 'MIME-Version: 1.0'];
  return assembler(entetes, v.texte, v.pieces, undefined, v.html);
}

/** Gmail attend le message en base64 « URL safe ». */
export const base64Url = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/* ---------- Rendez-vous ---------- */

export type Rendezvous = {
  titre: string;
  date: string;
  /** « HH:MM », ou absent pour un rendez-vous sur la journée entière. */
  debut?: string;
  fin?: string;
  lieu?: string;
  /** Jour entier : l'heure est ignorée. */
  journee?: boolean;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEURE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Ajoute des minutes à une heure « HH:MM » ; au-delà de minuit, l'heure est ramenée à 23:59 le même jour. */
export function plusMinutes(heure: string, minutes: number): string {
  const [h, m] = heure.split(':').map(Number);
  const total = h * 60 + m + minutes;
  if (total >= 24 * 60) return '23:59';
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** Vérifie la saisie et complète ce qui manque : une heure de fin absente devient le début + 1 h. */
export function verifierRendezvous(r: Rendezvous): Required<Pick<Rendezvous, 'titre' | 'date' | 'journee'>> & { debut?: string; fin?: string; lieu?: string } {
  const titre = (r.titre || '').trim();
  if (!titre) throw new ErreurSaisie('Donne un titre au rendez-vous.');
  if (!DATE.test(r.date || '')) throw new ErreurSaisie('La date du rendez-vous est incomplète.');
  const lieu = r.lieu?.trim() || undefined;
  if (r.journee || !r.debut) return { titre, date: r.date, journee: true, lieu };
  if (!HEURE.test(r.debut)) throw new ErreurSaisie("L'heure de début doit s'écrire « HH:MM ».");
  const fin = r.fin && HEURE.test(r.fin) ? r.fin : plusMinutes(r.debut, 60);
  if (r.fin && !HEURE.test(r.fin)) throw new ErreurSaisie("L'heure de fin doit s'écrire « HH:MM ».");
  if (fin <= r.debut) throw new ErreurSaisie('La fin doit venir après le début.');
  return { titre, date: r.date, journee: false, debut: r.debut, fin, lieu };
}

/** Le lendemain, pour la date de fin d'un rendez-vous sur la journée (Google attend une fin exclusive). */
export function lendemain(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/* ---------- Tâches ---------- */

export type TacheEcrite = { titre: string; echeance?: string | null; fait?: boolean };

export function verifierTache(t: TacheEcrite): TacheEcrite {
  const titre = (t.titre || '').trim();
  if (!titre) throw new ErreurSaisie('Donne un titre à la tâche.');
  if (t.echeance && !DATE.test(t.echeance)) throw new ErreurSaisie("L'échéance doit s'écrire « AAAA-MM-JJ ».");
  return { titre, echeance: t.echeance || null, fait: !!t.fait };
}
