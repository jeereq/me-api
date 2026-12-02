import { arbreHtml, messageDuFil, type Noeud } from './html-mail.js';
import { htmlEnTexte } from './lecture.js';

/**
 * Une signature écrite en HTML (collée depuis Gmail, Outlook ou un générateur de signatures) part dans le mail de l'utilisateur
 * et s'affiche dans son aperçu. Le HTML est donc relu : seules les balises et propriétés de mise en page courantes restent,
 * rien qui s'exécute (script, gestionnaires `on…`, `javascript:`), rien qui charge autre chose que des images en https.
 */

export const MAX_HTML_SIGNATURE = 20_000;

const AUTORISEES = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'br', 'hr', 'p', 'div', 'span', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'img', 'blockquote', 'sub', 'sup', 'small', 'center']);
const VIDES = new Set(['br', 'hr', 'img']);
/** Ces balises disparaissent avec leur contenu ; les autres balises inconnues laissent leur texte. */
const AVEC_CONTENU_PERDU = new Set(['head', 'title', 'style', 'script', 'noscript', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'textarea', 'select', 'button', 'input', 'link', 'meta', 'xml', 'applet', 'audio', 'video', 'canvas']);

const ATTRIBUTS: Record<string, string[]> = {
  a: ['href', 'title'],
  img: ['src', 'alt', 'width', 'height', 'title'],
  font: ['color', 'size', 'face'],
  table: ['width', 'align', 'border', 'cellpadding', 'cellspacing', 'bgcolor'],
  tr: ['align', 'valign', 'bgcolor'],
  td: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor'],
  th: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor'],
  p: ['align'],
  div: ['align'],
  h1: ['align'], h2: ['align'], h3: ['align'], h4: ['align'], h5: ['align'], h6: ['align'],
};

const PROPRIETES = /^(color|background(-color)?|font(-(family|size|style|weight))?|text-(align|decoration|transform)|line-height|letter-spacing|white-space|vertical-align|width|height|max-width|min-width|max-height|margin(-(top|right|bottom|left))?|padding(-(top|right|bottom|left))?|border(-(top|right|bottom|left))?(-(width|style|color|collapse|radius))?|border-collapse|border-spacing|display|float)$/;
const VALEUR_DANGEREUSE = /url\s*\(|expression|javascript|vbscript|@import|behaviou?r|-moz-binding|[\\<>]|\/\*/i;

/** Les déclarations de style sûres, rien d'autre. */
export function styleSur(style: string): string {
  const sortie: string[] = [];
  for (const d of style.split(';')) {
    const i = d.indexOf(':');
    if (i < 0) continue;
    const p = d.slice(0, i).trim().toLowerCase();
    const v = d.slice(i + 1).trim();
    if (!PROPRIETES.test(p) || !v || v.length > 200 || VALEUR_DANGEREUSE.test(v) || (p === 'display' && !/^(block|inline|inline-block|none|table)$/i.test(v)) || (p === 'position')) continue;
    sortie.push(`${p}: ${v}`);
  }
  return sortie.join('; ');
}

const echapperTexte = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const echapperAttribut = (t: string) => echapperTexte(t).replace(/"/g, '&quot;');

const adresseSure = (v: string, schemas: RegExp) => {
  const net = v.replace(/[\u0000- \u007f]+/g, '');
  return schemas.test(net) ? v.trim() : null;
};

function attributs(n: Noeud): string {
  const sortie: string[] = [];
  const permis = ATTRIBUTS[n.nom] ?? [];
  for (const [nom, brut] of Object.entries(n.attrs)) {
    const cle = nom.toLowerCase();
    let valeur = String(brut ?? '');
    if (cle === 'style') {
      valeur = styleSur(valeur);
      if (!valeur) continue;
    } else if (!permis.includes(cle)) continue;
    else if (cle === 'href') {
      const v = adresseSure(valeur, /^(https?:|mailto:|tel:)/i);
      if (!v) continue;
      valeur = v;
    } else if (cle === 'src') {
      // Une image de signature se charge depuis le web, en https : ni données intégrées, ni fichier, ni pièce jointe du mail.
      const v = adresseSure(valeur, /^https:\/\//i);
      if (!v) continue;
      valeur = v;
    }
    if (valeur.length > 2000) continue;
    sortie.push(`${cle}="${echapperAttribut(valeur)}"`);
  }
  if (n.nom === 'a' && n.attrs.href !== undefined && sortie.some((x) => x.startsWith('href='))) sortie.push('target="_blank"', 'rel="noopener noreferrer"');
  return sortie.length ? ` ${sortie.join(' ')}` : '';
}

function ecrire(enfants: (Noeud | string)[], profondeur: number): string {
  if (profondeur > 60) return '';
  let s = '';
  for (const e of enfants) {
    if (typeof e === 'string') {
      s += echapperTexte(e);
      continue;
    }
    if (AVEC_CONTENU_PERDU.has(e.nom)) continue;
    if (!AUTORISEES.has(e.nom)) {
      s += ecrire(e.enfants, profondeur + 1);
      continue;
    }
    if (e.nom === 'img' && !/^https:\/\//i.test(String(e.attrs.src ?? '').replace(/[\u0000- \u007f]+/g, ''))) continue;
    const ouvre = `<${e.nom}${attributs(e)}`;
    s += VIDES.has(e.nom) ? `${ouvre}>` : `${ouvre}>${ecrire(e.enfants, profondeur + 1)}</${e.nom}>`;
  }
  return s;
}

/** Le HTML d'une signature, débarrassé de tout ce qui ne doit pas partir ; vide s'il ne reste rien de visible. */
export function htmlSignatureNet(html: string): string {
  const brut = (html ?? '').slice(0, MAX_HTML_SIGNATURE * 2);
  if (!brut.trim()) return '';
  const net = ecrire(arbreHtml(brut).enfants, 0).trim();
  if (net.length > MAX_HTML_SIGNATURE) return '';
  return /<img\s/i.test(net) || htmlEnTexte(net).trim() ? net : '';
}

/** La signature en texte simple : pour la partie texte du mail et pour les clients qui n'affichent pas le HTML. */
export const texteDeSignatureHtml = (html: string) => htmlEnTexte(html).trim().slice(0, 2000);

/** Ce que donnera un HTML collé : le code nettoyé, sa version texte, et la mise en forme que l'app affiche (comme un mail reçu). */
export function apercuSignatureHtml(html: string) {
  const net = htmlSignatureNet(html);
  if (!net) return { html: '', texte: '', riche: null };
  const lu = messageDuFil(net, true);
  return { html: net, texte: texteDeSignatureHtml(net), riche: lu?.riche ?? null };
}
