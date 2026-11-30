import { HttpError } from '../utils/http.js';
import { prisma } from '../utils/prisma.js';
import { adresseApp } from './comptes/emails.js';
import { EmailService } from './EmailService.js';
import { emailRappels } from './rappels-email.js';
import { PushService } from './PushService.js';
import { TempsReel } from './TempsReel.js';
import { composerSms, rappelsParSms, rappelSecondaire, texteRappels } from './sms/asmsc.js';
import { SmsService } from './SmsService.js';
import { aDroit, avisAbonnement, etatAbonnement, type AvisAbonnement } from './abonnements/offres.js';
import { annonceMails, type MailImporte } from './integrations/choix.js';
import { local } from './integrations/http.js';
import type { Affectation } from './equipes/affectations.js';
import { heureLisible, rappelsDuJour, relanceAttendue, type ConfigRappels, type EspaceRappels, type Rappel } from '../commun/calcul.js';
import { tachesActives } from '../commun/projets.js';
import { avisAbsence } from './rappels-absence.js';
import { aDesFinances, type FinancesRapport, type NomsCategories, rapportDepenses, rapportsDuSoir } from '../commun/rapport.js';
import { avisRapport, emailRapport, SEGMENTS_RAPPORT, smsRapportComplet } from './rapport-email.js';

// Un rappel manqué (serveur endormi, redémarrage) part encore s'il date de moins de 45 minutes.
const RATTRAPAGE_MIN = 45;
// Quand tu ouvres l'app, les rappels du jour que la tâche planifiée n'a pas pu créer (serveur endormi) apparaissent dans
// la cloche : seulement ceux qui datent de plus de 10 minutes, pour laisser la tâche planifiée envoyer les récents (push, email).
const DELAI_PLANIFIEE_MIN = 10;
const MAX_RATTRAPES = 20;
const dernierRattrapage = new Map<string, number>();

type Prefs = { app?: boolean; email?: boolean; sms?: boolean; mails?: boolean; absence?: boolean };
/** Ce que dit l'avis selon ce qui est confié, au singulier, au pluriel, et où il mène. */
const PHRASE_AFFECTATION: Record<Affectation['genre'], string> = { tache: "t'a confié une tâche", relance: "t'a confié une relance", rdv: "t'a affecté un rendez-vous" };
const PHRASE_SUIVI: Record<Affectation['genre'], string> = { tache: "t'a ajouté au suivi d'une tâche", relance: "t'a ajouté au suivi d'une relance", rdv: "t'a ajouté au suivi d'un rendez-vous" };
const PLURIEL_AFFECTATION: Record<Affectation['genre'], string> = { tache: 'tâches', relance: 'relances', rdv: 'rendez-vous' };
const URL_AFFECTATION: Record<Affectation['genre'], string> = { tache: '/taches', relance: '/relances', rdv: '/calendrier' };

const dateFr = (d: string) => d.split('-').reverse().join('/');

export const NotificationService = {
  /** Crée les rappels arrivés à échéance pour chaque compte, puis les envoie par email si activé. */
  async generer(maintenant = new Date()) {
    const cfg = ((await prisma.config.findUnique({ where: { id: 1 } }))?.data ?? {}) as ConfigRappels & { canaux?: { mail?: boolean; sms?: boolean } };
    const mailActif = cfg.canaux?.mail !== false && EmailService.configure();
    const smsActif = cfg.canaux?.sms !== false && SmsService.configure();
    const users = await prisma.user.findMany({
      select: {
        id: true, email: true, emailVerifie: true, nom: true, fuseau: true, telephone: true, updatedAt: true, espace: { select: { data: true, majLe: true } },
        role: true, essaiJusqua: true, abonnementFormule: true, abonnementPeriode: true, abonnementFinLe: true,
      },
    });
    await this.avisAbonnements(users, maintenant);

    for (const u of users) {
      if (!u.espace) continue;
      const e = u.espace.data as EspaceRappels & { notifs?: Prefs };
      const prefs = e.notifs ?? {};
      // Le SMS se demande : il coûte, et il faut un numéro vérifié.
      const parSmsPossible = smsActif && prefs.sms === true && !!u.telephone;
      // Une adresse pas encore prouvée (compte confirmé par SMS) ne reçoit rien.
      const parMailPossible = mailActif && prefs.email !== false && u.emailVerifie;
      if (prefs.app === false && !parMailPossible && !parSmsPossible) continue;
      const { date, heure } = local(maintenant, u.fuseau);
      const nowLocal = `${date}T${heure}`;
      const depuis = local(new Date(maintenant.getTime() - RATTRAPAGE_MIN * 60000), u.fuseau);
      const borne = `${depuis.date}T${depuis.heure}`;
      const jours = depuis.date === date ? [date] : [depuis.date, date];
      const etat = etatAbonnement(u, maintenant);
      const dus = jours.flatMap((j) => rappelsDuJour(e, cfg, j, { financesAvancees: aDroit(etat, 'prets') })).filter((r) => r.quand > borne && r.quand <= nowLocal);

      // Le rapport des dépenses du soir : pour les abonnés (Finances ou Pro, essai compris).
      if (aDroit(etat, 'alertes')) {
        await this.rapports(u, e as EspaceRappels & { finances?: FinancesRapport; categories?: NomsCategories }, { jours, borne, nowLocal, aujourdhui: date, push: prefs.app !== false, mail: parMailPossible, sms: parSmsPossible && aDroit(etat, 'sms') }).catch((x) => console.error('Rapport du soir', x));
      }

      await this.absence(u, e, cfg, { date, borne, nowLocal, push: prefs.app !== false }).catch((x) => console.error('Rappel d’absence', x));

      if (!dus.length) continue;
      // Un rappel déjà créé lors d'un passage précédent n'est pas renvoyé.
      const deja = new Set((await prisma.notification.findMany({ where: { userId: u.id, cle: { in: dus.map((r) => r.cle) } }, select: { cle: true } })).map((n) => n.cle));
      const nouveaux = dus.filter((r) => !deja.has(r.cle));
      // Email et push font partie de Pro, et de Finances pour les alertes des finances : sinon, les rappels restent dans l'app.
      const horsApp = (r: Rappel) => etat.pro || (r.famille === 'finances' && aDroit(etat, 'alertes'));
      await prisma.notification.createMany({
        data: nouveaux.map((r) => ({ userId: u.id, cle: r.cle, titre: r.titre, corps: r.corps, mode: r.mode, quand: r.quand, lu: prefs.app === false })),
        skipDuplicates: true,
      });
      if (nouveaux.length) TempsReel.publier(u.id, 'notifs');
      const enPush = nouveaux.filter((r) => r.canaux?.push !== false && horsApp(r));
      if (enPush.length && prefs.app !== false) {
        // Un seul push par passage : le rappel s'il est seul, sinon un résumé.
        const m = enPush.length === 1 ? { titre: enPush[0].titre, corps: enPush[0].corps, mode: enPush[0].mode } : { titre: `${enPush.length} rappels`, corps: enPush.map((r) => r.titre).join(' · '), mode: enPush[0].mode };
        await PushService.envoyer(u.id, { ...m, tag: enPush[0].cle, ...(enPush.length === 1 && enPush[0].ecran ? { url: enPush[0].ecran } : {}) });
      }
      const parMail = nouveaux.filter((r) => r.canaux?.email !== false && horsApp(r));
      if (parMail.length && parMailPossible) {
        const app = adresseApp();
        const m = emailRappels(parMail, u.nom, undefined, app ? `${app}${parMail.length === 1 ? (parMail[0].ecran ?? '/notifications') : '/notifications'}` : undefined);
        if (await EmailService.envoyer(u.email, m.sujet, m.texte, m.html)) {
          await prisma.notification.updateMany({ where: { userId: u.id, cle: { in: parMail.map((r) => r.cle) } }, data: { parEmail: true } });
        }
      }
      // Un seul SMS par passage : chaque SMS coûte.
      const parSms = parSmsPossible && aDroit(etat, 'sms') ? rappelsParSms(nouveaux) : [];
      if (parSms.length) await SmsService.envoyer(u.id, u.telephone!, texteRappels(parSms), parSms.every(rappelSecondaire));
    }
    await SmsService.purger(maintenant);
    // On garde 60 jours d'historique.
    await prisma.notification.deleteMany({ where: { createdAt: { lt: new Date(maintenant.getTime() - 60 * 86400000) } } });
  },

  /**
   * « Ça fait N jours » : quand tu n'as pas ouvert Me depuis au moins deux jours, un message le matin (une fois par seuil),
   * dans la cloche et en push sur tes appareils, quelle que soit la formule : c'est l'appel à revenir, pas un rappel d'élément.
   * La dernière visite : l'app écrit à chaque ouverture (fuseau, synchro), donc le plus récent de ces deux repères.
   */
  async absence(
    u: { id: string; fuseau: string; updatedAt: Date; espace?: { majLe: Date } | null },
    e: EspaceRappels & { notifs?: Prefs },
    cfg: ConfigRappels,
    o: { date: string; borne: string; nowLocal: string; push: boolean },
  ) {
    if (!o.push || e.notifs?.absence === false || !u.espace) return;
    const heure = cfg.routineHeure || '07:00';
    const quand = `${o.date}T${heure}`;
    if (!(quand > o.borne && quand <= o.nowLocal)) return;
    const vue = new Date(Math.max(u.updatedAt.getTime(), u.espace.majLe.getTime()));
    const avis = avisAbsence({
      derniereVue: local(vue, u.fuseau).date,
      aujourdhui: o.date,
      relances: (e.relances ?? []).filter((r) => relanceAttendue(r) && r.date && r.date <= o.date).length,
      taches: tachesActives(e).filter((t) => t.echeance && t.echeance <= o.date).length,
    });
    if (!avis) return;
    const { count } = await prisma.notification.createMany({ data: [{ userId: u.id, cle: avis.cle, titre: avis.titre, corps: avis.corps, mode: 'briefing', quand, lu: false }], skipDuplicates: true });
    if (count) TempsReel.publier(u.id, 'notifs');
    if (count) await PushService.envoyer(u.id, { titre: avis.titre, corps: avis.corps, mode: 'briefing', url: '/', tag: avis.cle });
  },

  /**
   * À l'ouverture de l'app : les rappels du jour déjà passés qui n'ont pas été créés (serveur endormi, tâche planifiée en retard)
   * rejoignent la cloche, sans push ni email (ils seraient périmés). Au plus une fois toutes les 10 minutes par compte.
   */
  async rattraperApp(userId: string, maintenant = new Date()) {
    if (maintenant.getTime() - (dernierRattrapage.get(userId) ?? 0) < DELAI_PLANIFIEE_MIN * 60000) return;
    dernierRattrapage.set(userId, maintenant.getTime());
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { fuseau: true, role: true, essaiJusqua: true, abonnementFormule: true, abonnementPeriode: true, abonnementFinLe: true, espace: { select: { data: true } } } });
    if (!u?.espace) return;
    const e = u.espace.data as EspaceRappels & { notifs?: Prefs };
    if (e.notifs?.app === false) return;
    const cfg = ((await prisma.config.findUnique({ where: { id: 1 } }))?.data ?? {}) as ConfigRappels;
    const { date } = local(maintenant, u.fuseau);
    const limite = local(new Date(maintenant.getTime() - DELAI_PLANIFIEE_MIN * 60000), u.fuseau);
    // Juste après minuit, il n'y a encore rien à rattraper pour le nouveau jour.
    if (limite.date !== date) return;
    const jusqua = `${limite.date}T${limite.heure}`;
    const dus = rappelsDuJour(e, cfg, date, { financesAvancees: aDroit(etatAbonnement(u, maintenant), 'prets') })
      .filter((r) => r.quand <= jusqua)
      .sort((a, b) => a.quand.localeCompare(b.quand))
      .slice(-MAX_RATTRAPES);
    if (!dus.length) return;
    await prisma.notification.createMany({ data: dus.map((r) => ({ userId, cle: r.cle, titre: r.titre, corps: r.corps, mode: r.mode, quand: r.quand, lu: false })), skipDuplicates: true });
    TempsReel.publier(userId, 'notifs');
  },

  /**
   * Les rapports des dépenses dus à ce passage (celui du jour, et ceux des périodes qui finissent ce soir, si demandés) :
   * une notification chacun, un push, un seul email et un seul SMS (le rapport le plus long). Jamais deux fois : la clé.
   */
  async rapports(
    u: { id: string; email: string | null; nom: string; telephone: string | null },
    e: { finances?: FinancesRapport; categories?: NomsCategories },
    o: { jours: string[]; borne: string; nowLocal: string; aujourdhui: string; push: boolean; mail: boolean; sms: boolean },
  ) {
    const f = e.finances;
    if (!aDesFinances(f)) return;
    const reglages = f?.alertes?.rapport ?? {};
    const dus = o.jours.flatMap((j) => rapportsDuSoir(f, j).map((x) => ({ ...x, jour: j }))).filter((x) => `${x.jour}T${x.heure}` > o.borne && `${x.jour}T${x.heure}` <= o.nowLocal);
    if (!dus.length) return;
    const nouveaux = [];
    for (const x of dus) {
      const r = rapportDepenses(f, x.periode, x.jour, o.aujourdhui, e.categories ?? []);
      const a = avisRapport(r);
      const { count } = await prisma.notification.createMany({ data: [{ userId: u.id, cle: x.cle, titre: a.titre, corps: a.corps, mode: 'briefing', quand: `${x.jour}T${x.heure}`, lu: !o.push }], skipDuplicates: true });
      if (count) {
        nouveaux.push({ cle: x.cle, rapport: r, avis: a });
        TempsReel.publier(u.id, 'notifs');
      }
    }
    if (!nouveaux.length) return;
    const app = adresseApp();
    const lien = app ? `${app}/finances` : undefined;
    const canaux = { push: f?.alertes?.push !== false, email: f?.alertes?.email !== false };
    if (o.push && canaux.push) {
      const n = nouveaux[nouveaux.length - 1];
      await PushService.envoyer(u.id, { titre: n.avis.titre, corps: n.avis.corps, mode: 'briefing', url: '/finances', tag: n.cle });
    }
    if (o.mail && canaux.email) {
      const m = emailRapport(nouveaux.map((n) => n.rapport), u.nom, lien);
      if (await EmailService.envoyer(u.email, m.sujet, m.texte, m.html)) await prisma.notification.updateMany({ where: { userId: u.id, cle: { in: nouveaux.map((n) => n.cle) } }, data: { parEmail: true } });
    }
    // Un SMS par soir, et seulement s'il y a quelque chose à dire : le rapport le plus long, sinon celui du jour. Le
    // même contenu que l'email, en un SMS long (quelques SMS facturés).
    const pourSms = [...nouveaux].reverse().find((n) => n.rapport.nombre > 0 || n.rapport.budgets.length > 0);
    if (o.sms && reglages.sms !== false && pourSms && u.telephone) await SmsService.envoyer(u.id, u.telephone, smsRapportComplet(pourSms.rapport, u.nom, lien), true, SEGMENTS_RAPPORT);
  },

  /** Prévient de mails arrivés : une notification et un push, jamais d'email ni de SMS. Coupé dans les réglages (`notifs.mails`). */
  async nouveauxMails(u: { id: string; fuseau: string; espace?: { data: unknown } | null }, integration: string, mails: MailImporte[], maintenant = new Date()) {
    const prefs = ((u.espace?.data as { notifs?: Prefs } | null)?.notifs ?? {}) as Prefs;
    if (!mails.length || prefs.mails === false) return;
    const a = annonceMails(integration, mails);
    const { date, heure } = local(maintenant, u.fuseau);
    const { count } = await prisma.notification.createMany({ data: [{ userId: u.id, cle: a.cle, titre: a.titre, corps: a.corps, mode: 'briefing', quand: `${date}T${heure}`, lu: prefs.app === false }], skipDuplicates: true });
    if (count) TempsReel.publier(u.id, 'notifs');
    if (count && prefs.app !== false) await PushService.envoyer(u.id, { titre: a.titre, corps: a.corps, mode: 'briefing', url: a.url, tag: a.cle });
  },

  /** Fin d'essai et fin de la période payée : un message par échéance, quels que soient les réglages de rappels. */
  async avisAbonnements(users: ({ id: string; email: string | null; emailVerifie: boolean; nom: string } & Parameters<typeof avisAbonnement>[0])[], maintenant: Date) {
    for (const u of users) {
      const avis = avisAbonnement(u, maintenant);
      if (avis) await this.envoyerAvis(u, avis, maintenant);
    }
  },

  /** Un avis d'abonnement pour un compte (ex. paiement confirmé en retard), envoyé une seule fois grâce à sa clé. */
  async avisCompte(userId: string, avis: AvisAbonnement, maintenant = new Date()) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, emailVerifie: true, nom: true } });
    if (u) await this.envoyerAvis(u, avis, maintenant);
  },

  /**
   * Un avis qui n'est pas un rappel (invitation, sécurité, abonnement) : une notification dans l'app et un push, une seule fois
   * grâce à la clé. `toujours` : le push part même si le compte a coupé les notifications de l'app (alertes de sécurité).
   */
  async avisPush(userId: string, a: { cle: string; titre: string; corps: string; url?: string }, o: { toujours?: boolean; maintenant?: Date } = {}) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { espace: { select: { data: true } } } });
    if (!u) return false;
    const prefs = ((u.espace?.data as { notifs?: Prefs } | null)?.notifs ?? {}) as Prefs;
    const coupe = prefs.app === false && !o.toujours;
    const { count } = await prisma.notification.createMany({
      data: [{ userId, cle: a.cle, titre: a.titre, corps: a.corps, mode: 'briefing', quand: (o.maintenant ?? new Date()).toISOString().slice(0, 16), lu: coupe }],
      skipDuplicates: true,
    });
    if (count) TempsReel.publier(userId, 'notifs');
    if (count && !coupe) await PushService.envoyer(userId, { titre: a.titre, corps: a.corps, mode: 'briefing', url: a.url ?? '/notifications', tag: a.cle }).catch((e) => console.error('Push avis', e));
    return count > 0;
  },

  async envoyerAvis(u: { id: string; email: string | null; emailVerifie: boolean; nom: string }, avis: AvisAbonnement, maintenant: Date) {
    const cree = { count: Number(await this.avisPush(u.id, { cle: avis.cle, titre: avis.titre, corps: avis.corps, url: '/abonnement' }, { maintenant })) };
    if (!cree.count || !avis.parEmail || !u.emailVerifie || !EmailService.configure()) return;
    const m = emailRappels([{ cle: avis.cle, titre: avis.titre, corps: avis.corps, mode: 'briefing', quand: '' } as Rappel], u.nom);
    if (await EmailService.envoyer(u.email, avis.titre, m.texte, m.html)) await prisma.notification.updateMany({ where: { userId: u.id, cle: avis.cle }, data: { parEmail: true } });
  },

  /**
   * Prévient les membres à qui des tâches viennent d'être confiées : dans l'app (cloche), en push, par email et par SMS (payant : Pro seulement).
   * C'est un message d'un collègue, pas un rappel : il part sans condition d'abonnement, mais chacun garde la main
   * (réglages Notifications de son compte, et canal « Mail à moi-même » coupé par l'admin).
   * `revision` rend la clé unique par enregistrement : reconfier la même tâche plus tard prévient de nouveau.
   */
  async affecter(equipe: { nom: string }, acteur: { nom: string }, affectations: Affectation[], revision: number) {
    if (!affectations.length) return;
    const cfg = ((await prisma.config.findUnique({ where: { id: 1 } }))?.data ?? {}) as { canaux?: { mail?: boolean; sms?: boolean } };
    const mailActif = cfg.canaux?.mail !== false && EmailService.configure();
    const smsActif = cfg.canaux?.sms !== false && SmsService.configure();
    const quand = new Date().toISOString().slice(0, 16);
    const parPersonne = new Map<string, Affectation[]>();
    for (const a of affectations) parPersonne.set(a.userId, [...(parPersonne.get(a.userId) ?? []), a]);

    for (const [userId, liste] of parPersonne) {
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, emailVerifie: true, nom: true, telephone: true, role: true, essaiJusqua: true, abonnementFormule: true, abonnementPeriode: true, abonnementFinLe: true, espace: { select: { data: true } } } });
      if (!u) continue;
      const prefs = ((u.espace?.data as { notifs?: Prefs } | null)?.notifs ?? {}) as Prefs;
      const qui = acteur.nom || "Quelqu'un";
      const avis: Rappel[] = liste.map((a) => ({
        // La clé d'une tâche garde sa forme d'origine : un avis déjà envoyé n'est pas renvoyé après une mise à jour.
        cle: `affectation|${a.role === 'suit' ? 'suivi|' : ''}${a.genre === 'tache' ? '' : `${a.genre}|`}${a.id}|${userId}|${revision}`,
        titre: `${qui} ${(a.role === 'suit' ? PHRASE_SUIVI : PHRASE_AFFECTATION)[a.genre]}`,
        corps: `« ${a.titre} »${a.echeance ? ` · ${a.genre === 'tache' ? 'pour le' : 'le'} ${dateFr(a.echeance)}${a.heure ? ` à ${heureLisible(a.heure)}` : ''}` : ''} · équipe ${equipe.nom}`,
        mode: 'normal',
        quand,
      }));
      // Un élément déjà signalé (même clé) n'est pas renvoyé.
      const { count } = await prisma.notification.createMany({
        data: avis.map((r) => ({ userId, cle: r.cle, titre: r.titre, corps: r.corps, mode: r.mode, quand: r.quand, lu: prefs.app === false })),
        skipDuplicates: true,
      });
      if (!count) continue;
      TempsReel.publier(userId, 'notifs');
      const genres = new Set(liste.map((a) => a.genre));
      const seulementSuivi = liste.every((a) => a.role === 'suit');
      const resume = `${qui} ${seulementSuivi ? "t'a ajouté au suivi de" : "t'a confié"} ${avis.length} ${genres.size === 1 ? PLURIEL_AFFECTATION[liste[0].genre] : 'éléments'}`;
      if (prefs.app !== false) {
        const m = avis.length === 1 ? { titre: avis[0].titre, corps: avis[0].corps } : { titre: resume, corps: avis.map((r) => r.corps.split(' · ')[0]).join(' · ') };
        await PushService.envoyer(userId, { ...m, mode: 'normal', url: genres.size === 1 ? URL_AFFECTATION[liste[0].genre] : '/', tag: avis[0].cle });
      }
      if (mailActif && prefs.email !== false && u.emailVerifie) {
        const sujet = avis.length === 1 ? avis[0].titre : resume;
        const m = emailRappels(avis, u.nom, `Tu reçois cet email parce que quelque chose t'a été confié dans l'équipe « ${equipe.nom} » de Me. Tu peux couper les emails dans Mon compte › Notifications.`);
        if (await EmailService.envoyer(u.email, sujet, m.texte, m.html)) await prisma.notification.updateMany({ where: { userId, cle: { in: avis.map((r) => r.cle) } }, data: { parEmail: true } });
      }
      if (smsActif && prefs.sms === true && u.telephone && aDroit(etatAbonnement(u), 'sms')) await SmsService.envoyer(userId, u.telephone, avis.length === 1 ? composerSms([avis[0].titre, avis[0].corps.replace(/ · /g, ', ')]) : composerSms([`${resume} : ${liste.map((a) => `« ${a.titre} »`).join(', ')}.`, `Équipe ${equipe.nom}.`]));
    }
  },

  async liste(userId: string) {
    await this.rattraperApp(userId).catch((e) => console.error('Rattrapage des rappels', e));
    const [notifications, nonLues] = await Promise.all([
      prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, titre: true, corps: true, mode: true, quand: true, lu: true, parEmail: true, createdAt: true } }),
      prisma.notification.count({ where: { userId, lu: false } }),
    ]);
    return { notifications, nonLues, email: EmailService.configure(), push: PushService.configure(), sms: SmsService.configure() };
  },

  async marquerLues(userId: string, ids?: string[]) {
    await prisma.notification.updateMany({ where: { userId, lu: false, ...(ids?.length ? { id: { in: ids } } : {}) }, data: { lu: true } });
  },

  /** Envoie un rappel d'essai, dans l'app et par email, pour vérifier la configuration. */
  async tester(userId: string) {
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const r: Rappel = { quand: new Date().toISOString().slice(0, 16), titre: 'Essai de notification', corps: 'Si tu lis ceci, les rappels de Me fonctionnent.', mode: 'briefing', cle: `test|${Date.now()}` };
    await prisma.notification.create({ data: { userId, cle: r.cle, titre: r.titre, corps: r.corps, mode: r.mode, quand: r.quand } });
    TempsReel.publier(userId, 'notifs');
    const push = await PushService.envoyer(userId, { titre: r.titre, corps: r.corps, mode: r.mode, tag: r.cle });
    if (!EmailService.configure()) return { email: false, push, raison: "SendGrid n'est pas configuré sur le serveur." };
    if (!u.emailVerifie) return { email: false, push, raison: 'Confirme ton adresse email pour en recevoir.' };
    const m = emailRappels([r], u.nom);
    const ok = await EmailService.envoyer(u.email, m.sujet, m.texte, m.html);
    if (!ok) throw new HttpError(502, "SendGrid a refusé l'envoi : vérifie la clé et l'expéditeur.");
    return { email: true, push };
  },
};
