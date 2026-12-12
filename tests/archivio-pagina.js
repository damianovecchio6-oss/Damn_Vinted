// L'archivio Obsidian visto dalla pagina: i tasti compaiono solo se il server
// ha l'archivio, lo storico si porta in pari da solo, e una voce salvata due
// volte resta UNA nota (la pagina rimanda il percorso che il server le ha dato).
const L = require('./lib');
const { chromium } = require('playwright-core');
const { check, fine } = L.contatore();

(async () => {
  const server = await L.serviSito(8917);
  const browser = await chromium.launch({ executablePath: L.chromium(), args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const errori = [];
  page.on('pageerror', e => errori.push(String(e)));
  await L.senzaGuida(page);

  let configurato = true, mandati = [];
  await page.route('**/api/claude', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ token: 'finto.token', expiresIn: 900000 }) }));
  await page.route('**/api/mercato', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"pinDisponibile":false}' }));
  await page.route('**/api/archivio', route => {
    const b = JSON.parse(route.request().postData() || '{}');
    mandati.push(b);
    const ok = corpo => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(corpo) });
    if (b.azione === 'stato') return ok({ configurato });
    if (b.azione === 'prepara') return ok({ creati: ['Dashboard.md'] });
    return ok({ nota: b.voce.nota || `ALBA/Capi/${b.voce.id}.md`, fotoNome: b.voce.foto ? b.voce.id + '.jpg' : b.voce.fotoNome });
  });

  await page.goto('http://127.0.0.1:8917/', { waitUntil: 'load' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('vintedAiHistory', JSON.stringify([
      { id: 'item_1_aaaaa', nome: 'Felpa', marca: 'Carhartt', prezzoSuggerito: 40, foto: 'data:image/jpeg;base64,AAAA', createdAt: 1, updatedAt: 2 },
      { id: 'item_2_bbbbb', nome: 'Jeans', marca: 'Levi\'s', createdAt: 1, updatedAt: 2 }
    ]));
    sw('storico');
  });

  console.log('\n-- aprendo lo storico --');
  await page.waitForSelector('#btnArchivio:not([hidden])', { timeout: 5000 });
  check('il tasto compare se il server ha l archivio', true);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('vintedAiHistory')).every(v => v.archiviataIl), null, { timeout: 8000 });
  const salvate = mandati.filter(m => m.azione === 'salva');
  check('le due voci arretrate partono da sole', salvate.length === 2, salvate.length);
  check('con la miniatura, la prima volta', salvate.find(m => m.voce.id === 'item_1_aaaaa').voce.foto === 'data:image/jpeg;base64,AAAA');
  const voci = await page.evaluate(() => JSON.parse(localStorage.getItem('vintedAiHistory')));
  check('la voce ricorda dove sta la nota', voci.find(v => v.id === 'item_1_aaaaa').nota === 'ALBA/Capi/item_1_aaaaa.md', voci);
  check('segnarla non la rende "modificata"', voci.every(v => v.updatedAt === 2), voci.map(v => v.updatedAt));
  await page.waitForFunction(() => /in pari/.test(document.getElementById('archivioStato').textContent), null, { timeout: 3000 });
  check('e lo storico dice che Obsidian e in pari', true);

  console.log('\n-- il capo cambia --');
  mandati = [];
  await page.evaluate(() => upsertHistoryItem('item_1_aaaaa', { prezzoSuggerito: 45 }));
  await page.waitForFunction(() => { const v = JSON.parse(localStorage.getItem('vintedAiHistory')).find(x => x.id === 'item_1_aaaaa'); return v.archiviataIl >= v.updatedAt; }, null, { timeout: 8000 });
  const agg = mandati.find(m => m.azione === 'salva');
  check('parte da solo dopo il salvataggio', !!agg && agg.voce.prezzoSuggerito === 45, agg);
  check('verso la stessa nota', agg && agg.voce.nota === 'ALBA/Capi/item_1_aaaaa.md');
  check('e senza rimandare la foto', agg && agg.voce.foto === undefined);

  console.log('\n-- Archivia tutto --');
  mandati = [];
  await page.click('#btnArchivio');
  await page.waitForFunction(() => document.getElementById('toast').textContent.length > 0, null, { timeout: 3000 });
  check('la prima volta prepara la dashboard', mandati.some(m => m.azione === 'prepara'));

  console.log('\n-- senza archivio sul server --');
  const p2 = await browser.newPage();
  await L.senzaGuida(p2);
  configurato = false;
  for (const [u, h] of [['**/api/claude', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"token":"t","expiresIn":900000}' })],
    ['**/api/mercato', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' })],
    ['**/api/archivio', r => { mandati.push(JSON.parse(r.request().postData())); r.fulfill({ status: 200, contentType: 'application/json', body: '{"configurato":false}' }); }]]) await p2.route(u, h);
  await p2.goto('http://127.0.0.1:8917/', { waitUntil: 'load' });
  mandati = [];
  await p2.evaluate(() => { localStorage.clear(); upsertHistoryItem('item_3_ccccc', { nome: 'Gonna' }); sw('storico'); });
  await p2.waitForTimeout(2500);
  check('i tasti restano nascosti', await p2.locator('#btnArchivio').isHidden() && await p2.locator('#archivioStato').isHidden());
  check('e nessuna voce viene mandata', !mandati.some(m => m.azione === 'salva'), mandati);

  check('nessun errore in pagina', errori.length === 0, errori);
  await browser.close(); server.close();
  fine();
})().catch(e => { console.error(e); process.exit(1); });
