import { prisma } from '../utils/prisma.js';

import type { Operation } from '../commun/patch.js';
import { TempsReel } from './TempsReel.js';
import { ecrireDifferences, ecrireEspace, lireEspace, type ResultatEcriture, type TableEspace } from './espaces/document.js';

export type ResultatPut = ResultatEcriture;

/** L'espace privé d'un compte, rangé par `userId`. */
const table: TableEspace = {
  lire: (userId) => prisma.espace.findUnique({ where: { userId }, select: { data: true, majLe: true, revision: true } }),
  ecrireSi: async (userId, revision, data, majLe) => (await prisma.espace.updateMany({ where: { userId, revision }, data: { data, majLe, revision: { increment: 1 } } })).count,
  ecraser: async (userId, data, majLe) => (await prisma.espace.updateMany({ where: { userId }, data: { data, majLe, revision: { increment: 1 } } })).count,
  creer: async (userId, data, majLe) => {
    await prisma.espace.create({ data: { userId, data, majLe, revision: 1 } });
  },
};

/** Les autres appareils du compte relisent l'espace tout de suite. `espace:<révision>` : l'appareil qui a écrit sait que c'est lui. */
function prevenir(userId: string, r: ResultatPut): ResultatPut {
  if (!('conflit' in r)) TempsReel.publier(userId, `espace:${r.revision}`);
  return r;
}

export const EspaceService = {
  /** Renvoie l'espace du compte, ou null s'il n'a encore rien enregistré (l'app crée alors l'espace de départ). */
  get: (userId: string) => lireEspace(table, userId),

  /**
   * Enregistre l'espace. Avec `baseRevision`, l'écriture n'a lieu que si le serveur est encore à cette version
   * (sinon `conflit`) ; sans elle (anciennes versions de l'app), la dernière écriture gagne. Voir `espaces/document.ts`.
   */
  put: async (userId: string, data: Record<string, unknown>, baseRevision?: number): Promise<ResultatPut> => prevenir(userId, await ecrireEspace(table, userId, data, baseRevision)),

  /** Enregistre seulement ce qui a changé depuis `baseRevision` (voir `commun/patch.ts`), avec les mêmes conflits que `put`. */
  patch: async (userId: string, operations: Operation[], baseRevision: number): Promise<ResultatPut> => prevenir(userId, (await ecrireDifferences(table, userId, operations, baseRevision)).resultat),
};
