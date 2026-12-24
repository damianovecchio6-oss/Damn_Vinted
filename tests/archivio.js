// L'archivio in Obsidian: la function che scrive le note sul repo del vault.
//
// Quello che conta: la nota nasce coi campi giusti, la foto si carica una volta
// sola, e soprattutto quello che scrivi a mano in Obsidian - lo stato, il link,
// le tue note - non viene mai cancellato dal sito.
const L = require('./lib');
const https = require('https');
const { EventEmitter } = require('events');

const repo = {};          // percorso -> { sha, testo }
let chiamate = [], ultimoAuth = '';

https.request = function (opts, cb) {
  const req = new EventEmitter();
  req.write = p => { req._p = p; };
  req.destroy = e => setImmediate(() => req.emit('error', e || new Error('x')));
  req.end = function () {
    const m = /^\/repos\/io\/vault\/contents\/([^?]+)/.exec(opts.path);
    const percorso = m ? decodeURIComponent(m[1]) : '';
    chiamate.push(`${opts.method} ${percorso}`);
    ultimoAuth = opts.headers.Authorization;
    setImmediate(() => {
      const res = new EventEmitter();
      res.setEncoding = () => {};
      let corpo = '';
      if (opts.method === 'GET') {
        const f = repo[percorso];
        const dentro = Object.keys(repo).filter(k => k.startsWith(percorso + '/') && !k.slice(percorso.length + 1).includes('/'));
        if (!f && dentro.length) {
          // Una cartella, come la elenca GitHub.
          res.statusCode = 200;
          corpo = JSON.stringify(dentro.map(k => ({ type: 'file', name: k.split('/').pop(), path: k, sha: repo[k].sha })));
        } else {
          res.statusCode = f ? 200 : 404;
          corpo = f ? JSON.stringify({ sha: f.sha, content: Buffer.from(f.testo).toString('base64') }) : '{"message":"Not Found"}';
        }
      } else {
        const p = JSON.parse(req._p);
        const f = repo[percorso];
        if (f && !p.sha) { res.statusCode = 422; corpo = '{"message":"sha wasn\'t supplied"}'; }
        else if (f && p.sha !== f.sha) { res.statusCode = 409; corpo = '{"message":"sha"}'; }
        else {
          repo[percorso] = { sha: 'sha' + Math.random(), testo: Buffer.from(p.content, 'base64').toString('utf8'), ramo: p.branch };
          res.statusCode = f ? 200 : 201; corpo = '{}';
        }
      }
      cb(res); res.emit('data', corpo); res.emit('end');
    });
    return req;
  };
  return req;
};

process.env.URL = 'https://damn-vinted.netlify.app';
process.env.GROQ_API_KEY = 'groq-finta';
process.env.RATE_LIMIT_PER_MIN = '0';
process.env.VAULT_GITHUB_TOKEN = 'ghp_finto';
process.env.VAULT_REPO = 'io/vault';

const claude = require(L.funzione('claude.js'));
const fn = require(L.funzione('archivio.js'));
const { check, fine } = L.contatore();
const SITE = 'https://damn-vinted.netlify.app', HOST = 'damn-vinted.netlify.app';
const H = { origin: SITE, host: HOST, 'x-nf-client-connection-ip': '8.0.0.3' };

const FOTO = 'data:image/jpeg;base64,' + Buffer.from('jpeg finto').toString('base64');
const VOCE = {
  id: 'item_1765540000000_abcde', nome: 'Giacca trucker', marca: "Levi's", taglia: 'M', condizione: 'Ottime condizioni',
  categoria: 'giacca di jeans', colore: 'blu', materiale: '100% cotone',
  titolo: "Giacca di jeans Levi's trucker M", descrizione: 'Denim blu, poco usata.', hashtag: '#levis #jeans',
  prezzoSuggerito: 35, rangeMin: 28, rangeMax: 42, consiglio: 'Fotografa l\'etichetta.',
  foto: FOTO, createdAt: Date.UTC(2026, 11, 12), updatedAt: Date.UTC(2026, 11, 12)
};

(async () => {
  const t = JSON.parse((await claude.handler({ httpMethod: 'GET', headers: H, body: '' })).body).token;
  const manda = async corpo => {
    const r = await fn.handler({ httpMethod: 'POST', headers: Object.assign({ 'x-session-token': t }, H), body: JSON.stringify(corpo) });
    return { r, b: JSON.parse(r.body) };
  };

  console.log('\n-- le porte --');
  let { r, b } = await manda({ azione: 'stato' });
  check('stato: configurato', r.statusCode === 200 && b.configurato === true, b);
  const senza = await fn.handler({ httpMethod: 'POST', headers: H, body: JSON.stringify({ azione: 'stato' }) });
  check('senza token di sessione non si entra', senza.statusCode === 401, senza.statusCode);
  ({ r } = await manda({ azione: 'salva', voce: { id: '../../etc' } }));
  check('un id strano viene rifiutato', r.statusCode === 400);
  ({ r } = await manda({ azione: 'salva', voce: Object.assign({}, VOCE, { nota: 'Capi/../.github/x.md' }) }));
  check('un percorso fuori dalla cartella viene rifiutato', r.statusCode === 400);
  check('e GitHub non viene nemmeno toccato', chiamate.length === 0, chiamate);

  console.log('\n-- la prima volta --');
  ({ r, b } = await manda({ azione: 'salva', voce: VOCE }));
  check('nota creata in Capi/', r.statusCode === 200 && /^Capi\/Giacca trucker - Levi's \(abcde\)\.md$/.test(b.nota), b);
  check('col token del vault', ultimoAuth === 'Bearer ghp_finto');
  const nota = repo[b.nota].testo;
  check('foto caricata in Foto/', !!repo['Foto/item_1765540000000_abcde.jpg'] && b.fotoNome === 'item_1765540000000_abcde.jpg');
  check('i campi del template Capo: tag capo, categoria, colore, stato in vendita',
    /^---\ntags: \["capo"\]\ncategoria: "giacca di jeans"\n/.test(nota) && /\ncolore: "blu"\n/.test(nota) && /\nstato: "in vendita"\n/.test(nota), nota);
  check('e quelli della vendita: stima e banda',
    true && /\nprezzo_stimato: 35\n/.test(nota) && /\nprezzo_min: 28\n/.test(nota), nota);
  check('la marca con l apostrofo resta YAML valido', /\nmarca: "Levi's"\n/.test(nota));
  check('annuncio e foto nel corpo', nota.includes("**Giacca di jeans Levi's trucker M**") && nota.includes('![[item_1765540000000_abcde.jpg|240]]'));
  check('e la sezione Note del template', nota.includes('\n## Note\n'));
  check('la foto come nel tuo archivio', nota.includes('foto: "[[item_1765540000000_abcde.jpg]]"'));
  const notaPath = b.nota;

  console.log('\n-- tu la modifichi in Obsidian --');
  repo[notaPath].testo = repo[notaPath].testo
    .replace('prezzo_acquisto:', 'prezzo_acquisto: 12')
    .replace('link_vinted:', 'link_vinted: "https://www.vinted.it/items/123"')
    .replace('tags: ["capo"]', 'tags:\n  - capo\n  - preferiti')
    .replace('## Note\n', '## Note\n\nSpedita col pacco grande.\n')
    .replace('aggiornato:', 'scaffale: B2\naggiornato:');

  console.log('\n-- il sito la aggiorna --');
  chiamate = [];
  const dopo = Object.assign({}, VOCE, { nota: notaPath, fotoNome: 'item_1765540000000_abcde.jpg', prezzoSuggerito: 37, updatedAt: Date.UTC(2026, 11, 13) });
  delete dopo.foto;
  ({ r, b } = await manda({ azione: 'salva', voce: dopo }));
  const agg = repo[notaPath].testo;
  check('stessa nota, nessun duplicato', r.statusCode === 200 && b.nota === notaPath
    && Object.keys(repo).filter(k => k.startsWith('Capi/')).length === 1, Object.keys(repo));
  check('la foto non si ricarica', !chiamate.some(c => c.includes('Foto')), chiamate);
  check('la stima nuova entra', /\nprezzo_stimato: 37\n/.test(agg), agg);
  check('link e prezzo di acquisto restano', agg.includes('link_vinted: "https://www.vinted.it/items/123"') && /\nprezzo_acquisto: 12\n/.test(agg), agg);
  check('i tuoi tag restano, scritti come lista', agg.includes('tags: ["capo", "preferiti"]'), agg);
  check('un campo aggiunto a mano resta', agg.includes('scaffale: "B2"'), agg);
  check('le tue note restano', agg.includes('Spedita col pacco grande.'));
  check('la foto resta nella nota', agg.includes('![[item_1765540000000_abcde.jpg|240]]'));

  console.log('\n-- venduto dal sito --');
  ({ r, b } = await manda({ azione: 'salva', voce: Object.assign({}, dopo, { esito: { venduto: true, prezzo: 33, giorni: 6, il: Date.UTC(2026, 11, 20) } }) }));
  const ven = repo[notaPath].testo;
  check('stato venduto, con prezzo, giorni e data', /\nstato: "venduto"\n/.test(ven) && /\nprezzo_vendita: 33\n/.test(ven)
    && /\ngiorni_vendita: 6\n/.test(ven) && ven.includes('data_vendita: "2026-12-20"'), ven);
  check('le tue note ancora li', ven.includes('Spedita col pacco grande.'));
  chiamate = [];
  ({ r, b } = await manda({ azione: 'salva', voce: Object.assign({}, dopo, { esito: { venduto: true, prezzo: 33, giorni: 6, il: Date.UTC(2026, 11, 20) } }) }));
  check('nulla di cambiato: non si scrive un commit vuoto', b.invariata === true && !chiamate.some(c => c.startsWith('PUT')), chiamate);

  console.log('\n-- regalato in Obsidian: il sito non lo tocca --');
  repo[notaPath].testo = repo[notaPath].testo.replace('stato: "venduto"', 'stato: regalato');
  ({ r, b } = await manda({ azione: 'salva', voce: Object.assign({}, dopo, { esito: { venduto: false, il: 1 } }) }));
  check('resta regalato', /\nstato: "regalato"\n/.test(repo[notaPath].testo), repo[notaPath].testo);

  console.log('\n-- "Non identificato" resta vuoto --');
  const ignota = { id: 'item_9_ignot', nome: 'giubbotto', marca: 'Supreme', taglia: 'Non identificato', colore: 'non visibile', updatedAt: 1 };
  ({ r, b } = await manda({ azione: 'salva', voce: ignota }));
  const ign = Object.keys(repo).find(k => k.includes('(ignot)'));
  check('taglia e colore ignoti diventano campi vuoti', ign && /\ntaglia:\n/.test(repo[ign].testo) && /\ncolore:\n/.test(repo[ign].testo), ign && repo[ign].testo);

  console.log('\n-- dal vault al sito --');
  const vend = Object.keys(repo).find(k => k.startsWith('Capi/') && repo[k].testo.includes('alba_id: "item_1765540000000_abcde"'));
  repo[vend].testo = repo[vend].testo.replace(/\nstato: [^\n]*/, '\nstato: venduto').replace(/\nprezzo_vendita:[^\n]*/, '\nprezzo_vendita: 41')
    .replace(/\nprezzo_acquisto:[^\n]*/, '\nprezzo_acquisto: 12').replace(/\ndata_vendita:[^\n]*/, '\ndata_vendita: 2026-12-22')
    .replace(/\nlink_vinted:[^\n]*/, '\nlink_vinted: https://www.vinted.it/items/123');
  repo[vend].sha = 'sha-mano';
  repo['Capi/Senza nome.md'] = { sha: 'sha-mia', testo: '---\ntags:\n  - capo\nstato: armadio\n---\n' };
  ({ r, b } = await manda({ azione: 'rileggi', viste: {} }));
  const mia = (b.note || []).find(n => n.path === vend);
  check('rilegge le note di Capi', r.statusCode === 200 && b.note.length >= 2 && b.resto === 0, b);
  check('e porta al sito venduto, prezzi, data e link', mia && mia.alba_id === 'item_1765540000000_abcde' && mia.stato === 'venduto'
    && mia.prezzo_vendita === 41 && mia.prezzo_acquisto === 12 && mia.data_vendita === '2026-12-22' && mia.link_vinted === 'https://www.vinted.it/items/123', mia);
  check('una nota tua senza alba_id torna senza id', (b.note || []).some(n => n.path === 'Capi/Senza nome.md' && n.alba_id === null), b.note);
  const viste = {}; for (const n of b.note) viste[n.path] = n.sha;
  chiamate = [];
  ({ r, b } = await manda({ azione: 'rileggi', viste }));
  check('la seconda volta non riapre le note gia\' viste', b.note.length === 0 && chiamate.length === 1, chiamate);
  delete repo['Capi/Senza nome.md'];

  console.log('\n-- le foto vere --');
  const g1 = 'data:image/jpeg;base64,' + Buffer.from('foto uno').toString('base64');
  const g2 = 'data:image/jpeg;base64,' + Buffer.from('foto due').toString('base64');
  const conFoto = { id: 'item_9_fotoo', nome: 'felpa', marca: 'Nike', updatedAt: 2, fotoGrandi: [g1, g2, 'data:text/html;base64,eA=='] };
  ({ r, b } = await manda({ azione: 'salva', voce: conFoto }));
  const nf = Object.keys(repo).find(k => k.includes('(fotoo)'));
  check('le foto vanno in Foto/ coi nomi del capo', r.statusCode === 200 && JSON.stringify(b.galleria) === '["item_9_fotoo-1.jpg","item_9_fotoo-2.jpg"]'
    && repo['Foto/item_9_fotoo-1.jpg'] && repo['Foto/item_9_fotoo-2.jpg'], b);
  check('la nota le mostra e la prima fa da copertina', nf && repo[nf].testo.includes('![[item_9_fotoo-1.jpg|240]] ![[item_9_fotoo-2.jpg|240]]')
    && repo[nf].testo.includes('foto: "[[item_9_fotoo-1.jpg]]"'), nf && repo[nf].testo);
  ({ r, b } = await manda({ azione: 'salva', voce: Object.assign({}, conFoto, { fotoGrandi: [g1] }) }));
  check('rimandate: gia\' li\' (422) non e\' un errore', r.statusCode === 200, b);
  ({ r, b } = await manda({ azione: 'salva', voce: { id: 'item_9_fotoo', nome: 'felpa', marca: 'Nike', updatedAt: 3, nota: nf, fotoGalleria: ['item_9_fotoo-1.jpg', '../x.jpg'] } }));
  check('dopo, bastano i nomi, e quelli strani no', r.statusCode === 200 && repo[nf].testo.includes('![[item_9_fotoo-1.jpg|240]]') && !repo[nf].testo.includes('x.jpg'), repo[nf].testo);

  console.log('\n-- vault nuovo: Base e template --');
  ({ r, b } = await manda({ azione: 'prepara' }));
  check('Armadio.base e Template/Capo creati', r.statusCode === 200 && b.creati.length === 2
    && repo['Armadio.base'].testo.includes('file.hasTag("capo")') && repo['Template/Capo.md'].testo.includes('stato: armadio'), b);
  ({ r, b } = await manda({ azione: 'prepara' }));
  check('la seconda volta non li riscrive', b.creati.length === 0, b);

  fine();
})().catch(e => { console.error(e); process.exit(1); });
