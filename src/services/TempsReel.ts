import { randomUUID } from 'crypto';

/**
 * Le temps réel : le serveur prévient l'app dès qu'il y a du neuf (mail arrivé, espace modifié depuis un autre appareil,
 * nouvelle notification), au lieu d'attendre qu'elle demande.
 *
 * Long polling plutôt que WebSocket : une simple requête GET qui reste ouverte jusqu'à un événement (ou ~25 s). Elle passe partout
 * (web, iOS, Android, proxys, Render) sans bibliothèque. Chaque compte a un petit journal d'événements numérotés ; l'app redonne
 * le dernier numéro qu'elle a vu et reçoit ce qui s'est passé depuis. Le polling habituel de l'app reste le filet de sécurité :
 * un événement manqué (redémarrage du serveur, coupure) se rattrape à la requête suivante ou à la prochaine relecture.
 */

/** Ce qui a changé : l'app sait quoi relire. `tout` : le journal ne permet plus de savoir, il faut tout relire. */
export type Quoi = 'mails' | 'espace' | 'notifs' | 'tout';
export type Reponse = { boot: string; n: number; quoi: string[] };

/** Un événement d'équipe se note `equipe:<id>` : l'app ne relit que si elle affiche cette équipe. */
export const quoiEquipe = (equipeId: string) => `equipe:${equipeId}`;

const MAX_JOURNAL = 30;
/** Un compte n'a pas plus de 6 attentes ouvertes à la fois (téléphone, ordinateur, onglets) : la plus ancienne est relâchée. */
const MAX_ATTENTES = 6;
export const ATTENTE_MS = 25_000;

type Evenement = { n: number; quoi: string };
type Attente = { reveiller: () => void };
type Compte = { journal: Evenement[]; attentes: Set<Attente> };

/** Change à chaque démarrage : après un redémarrage, le journal est vide et les numéros repartent, l'app doit tout relire. */
export const BOOT = randomUUID();
let compteur = 0;
const comptes = new Map<string, Compte>();

const compte = (userId: string): Compte => {
  let c = comptes.get(userId);
  if (!c) comptes.set(userId, (c = { journal: [], attentes: new Set() }));
  return c;
};

/** Ce qui s'est passé après le numéro `n` (sans doublon), ou `tout` si le journal ne remonte pas jusque-là. */
export function evenementsDepuis(journal: Evenement[], n: number): string[] {
  const recents = journal.filter((e) => e.n > n);
  if (journal.length >= MAX_JOURNAL && recents.length === journal.length) return ['tout'];
  return [...new Set(recents.map((e) => e.quoi))];
}

export const TempsReel = {
  /** Note qu'il y a du neuf pour ce compte et réveille ses attentes ouvertes. Sans effet (et sans coût) si personne n'écoute. */
  publier(userId: string, quoi: Quoi | string) {
    const c = compte(userId);
    c.journal.push({ n: ++compteur, quoi });
    if (c.journal.length > MAX_JOURNAL) c.journal.shift();
    for (const a of [...c.attentes]) a.reveiller();
    // Beaucoup de comptes en mémoire : on oublie ceux que personne n'écoute (leur app rattrape au prochain démarrage d'attente).
    if (comptes.size > 2000) for (const [id, x] of comptes) if (!x.attentes.size && id !== userId) comptes.delete(id);
  },

  publierA(userIds: Iterable<string>, quoi: Quoi | string) {
    for (const id of new Set(userIds)) this.publier(id, quoi);
  },

  /** Combien de comptes ont une attente ouverte : ce sont ceux dont on surveille la boîte de près. */
  connectes(): string[] {
    return [...comptes].filter(([, c]) => c.attentes.size).map(([id]) => id);
  },

  /**
   * Répond tout de suite s'il y a du neuf depuis (`boot`, `n`), sinon attend un événement jusqu'à `ms`.
   * Première demande (sans repère) : renvoie le repère courant, sans attendre. `signal` : l'app a coupé, on libère.
   */
  attendre(userId: string, boot: string | undefined, n: number | undefined, signal?: AbortSignal, ms = ATTENTE_MS): Promise<Reponse> {
    const c = compte(userId);
    const courant = () => (c.journal.at(-1)?.n ?? compteur);
    if (!boot || n === undefined || !Number.isFinite(n)) return Promise.resolve({ boot: BOOT, n: courant(), quoi: [] });
    if (boot !== BOOT) return Promise.resolve({ boot: BOOT, n: courant(), quoi: ['tout'] });
    const deja = evenementsDepuis(c.journal, n);
    if (deja.length) return Promise.resolve({ boot: BOOT, n: courant(), quoi: deja });
    return new Promise<Reponse>((resolve) => {
      const attente: Attente = { reveiller: () => fin() };
      const minuterie = setTimeout(() => fin(), ms);
      const fin = () => {
        clearTimeout(minuterie);
        c.attentes.delete(attente);
        signal?.removeEventListener('abort', fin);
        resolve({ boot: BOOT, n: courant(), quoi: evenementsDepuis(c.journal, n) });
      };
      signal?.addEventListener('abort', fin, { once: true });
      c.attentes.add(attente);
      if (c.attentes.size > MAX_ATTENTES) [...c.attentes][0].reveiller();
    });
  },

  /** Pour les tests. */
  _vider() {
    comptes.clear();
    compteur = 0;
  },
};
