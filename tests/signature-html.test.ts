import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { corpsAvecSignatureHtml, messageNouveau, messageRfc822, signaturesValides } from '../src/services/integrations/ecriture.js';
import { apercuSignatureHtml, htmlSignatureNet, texteDeSignatureHtml } from '../src/services/integrations/signature-html.js';

describe('nettoyage du HTML d’une signature', () => {
  it('garde la mise en forme, les liens et les images https', () => {
    const net = htmlSignatureNet('<div style="color:#333"><b>Paul</b> <a href="https://x.fr">site</a><img src="https://x.fr/l.png" width="80"></div>');
    assert.match(net, /<b>Paul<\/b>/);
    assert.match(net, /<a href="https:\/\/x\.fr" target="_blank" rel="noopener noreferrer">site<\/a>/);
    assert.match(net, /<img src="https:\/\/x\.fr\/l\.png"/);
    assert.match(net, /color: ?#333/);
  });
  it('retire scripts, gestionnaires d’événements et liens javascript', () => {
    const net = htmlSignatureNet('<p onclick="x()">Salut</p><script>alert(1)</script><a href="javascript:alert(1)">piège</a><iframe src="https://e.fr"></iframe>');
    assert.ok(!/script|onclick|javascript|iframe|alert/i.test(net), net);
    assert.match(net, /Salut/);
  });
  it('refuse les images qui ne sont pas en https', () => {
    const net = htmlSignatureNet('<p>Ok</p><img src="http://x.fr/a.png"><img src="data:image/png;base64,AAAA">');
    assert.ok(!/<img/i.test(net), net);
  });
  it('rend vide ce qui n’a rien de visible, ou qui est trop gros', () => {
    assert.equal(htmlSignatureNet('   '), '');
    assert.equal(htmlSignatureNet('<script>x</script>'), '');
    assert.equal(htmlSignatureNet(`<p>${'a'.repeat(30_000)}</p>`), '');
  });
  it('en tire une version texte', () => {
    assert.match(texteDeSignatureHtml('<p>Paul Mbuyi</p><p>Directeur</p>'), /Paul Mbuyi\s+Directeur/);
  });
  it('prépare l’aperçu : code propre, texte et mise en forme', () => {
    const a = apercuSignatureHtml('<p><b>Paul</b></p>');
    assert.match(a.html, /<b>Paul<\/b>/);
    assert.match(a.texte, /Paul/);
    assert.ok(a.riche);
    assert.deepEqual(apercuSignatureHtml(''), { html: '', texte: '', riche: null });
  });
});

describe('signatures enregistrées', () => {
  it('relit le HTML et en tire le texte quand il manque', () => {
    const [s] = signaturesValides([{ id: 'a', nom: 'Pro', html: '<p>Paul</p><script>x</script>' }]);
    assert.equal(s.texte, 'Paul');
    assert.ok(s.html && !/script/.test(s.html));
  });
  it('garde une signature en texte simple telle quelle', () => {
    assert.deepEqual(signaturesValides([{ id: 'a', nom: 'Pro', texte: 'Paul' }]), [{ id: 'a', nom: 'Pro', texte: 'Paul' }]);
  });
  it('ignore une signature sans rien de lisible', () => {
    assert.deepEqual(signaturesValides([{ id: 'a', nom: 'Vide', html: '<script>x</script>' }]), []);
  });
});

describe('message avec une signature HTML', () => {
  const sig = signaturesValides([{ id: 'a', nom: 'Pro', html: '<p><b>Paul</b></p>' }])[0];
  it('met le texte puis la signature mise en forme', () => {
    const h = corpsAvecSignatureHtml('Bonjour,\nÀ bientôt', sig)!;
    assert.match(h, /^Bonjour,<br>À bientôt<br><br><p><b>Paul<\/b><\/p>$/);
  });
  it('ne répète pas la signature déjà écrite à la fin du texte', () => {
    const h = corpsAvecSignatureHtml('Bonjour\n\nPaul', sig)!;
    assert.equal(h.match(/Paul/g)?.length, 1);
  });
  it('ne fait rien sans signature HTML', () => {
    assert.equal(corpsAvecSignatureHtml('Bonjour', { id: 'a', nom: 'x', texte: 'Paul' }), undefined);
    assert.equal(corpsAvecSignatureHtml('Bonjour', undefined), undefined);
  });
  it('part en multipart/alternative avec le HTML en base64', () => {
    const html = corpsAvecSignatureHtml('Bonjour', sig)!;
    const m = messageRfc822({ a: 'marie@exemple.fr', sujet: 'Devis', texte: 'Bonjour\n\nPaul', html });
    assert.match(m, /Content-Type: multipart\/alternative/);
    assert.match(m, /Content-Type: text\/plain; charset="UTF-8"/);
    assert.match(m, /Content-Type: text\/html; charset="UTF-8"/);
    assert.match(m, /Content-Transfer-Encoding: base64/);
    const b64 = m.split(/text\/html[^\r\n]*\r\n(?:[^\r\n]+\r\n)*\r\n/)[1].split(/\r\n--/)[0].replace(/\s+/g, '');
    assert.match(Buffer.from(b64, 'base64').toString('utf8'), /<b>Paul<\/b>/);
  });
  it('un nouveau mail aussi, et reste en texte simple sans HTML', () => {
    const html = corpsAvecSignatureHtml('Bonjour', sig)!;
    assert.match(messageNouveau({ a: ['m@e.fr'], sujet: 'S', texte: 'Bonjour', html }), /multipart\/alternative/);
    assert.ok(!/multipart/.test(messageNouveau({ a: ['m@e.fr'], sujet: 'S', texte: 'Bonjour' })));
  });
});
