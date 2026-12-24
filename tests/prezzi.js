const L = require('./lib');
const { chromium } = require('playwright-core');
const { check, fine } = L.contatore();

// I conti sui prezzi, chiamati direttamente invece che attraverso un giro
// intero dello scanner. Non e' una doppia copia di scanner.js: li' si guarda
// che il rapporto dica la cosa giusta partendo da annunci finti, qui si guarda
// cosa succede ai casi che un giro normale non produce quasi mai - un annuncio
// solo, sei annunci allo stesso prezzo, un peso enorme, una voce di storico
// storta. Sono i casi in cui un conto sbagliato non si vede come un errore ma
// come un prezzo, e un prezzo sbagliato costruito su numeri veri e' la forma
// di guasto piu' difficile da riconoscere a occhio.
(async () => {
  const server = await L.serviSito(8892);
  const browser = await chromium.launch({ executablePath: L.chromium(), args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const errori = [];
  page.on('pageerror', e => errori.push(String(e)));
  await L.senzaGuida(page);
  await page.goto('http://127.0.0.1:8892/', { waitUntil: 'load' });

  const q = (valori, pesi, quantile) => page.evaluate(([v, p, qq]) =>
    sxQuantile(v.map((x, i) => ({ valore: x, peso: p[i], prova: {} })), qq), [valori, pesi, quantile]);

  // Un annuncio Vinted, un titolo, un prezzo: quello che serve per far
  // attraversare a una prova tutta la valutazione.
  const IDENTITA = { marca: { v: 'Carhartt', f: 'foto' }, tipo: { v: 'felpa', f: 'foto' }, condizione: { v: 'Ottimo', f: 'foto' } };
  const valuta = (prove) => page.evaluate(([pr, identita]) => {
    const p = pr.map(x => Object.assign({ fonte: 'Vinted', link: 'https://www.vinted.it/items/1', snippet: '' }, x,
      { prezzo: { valore: x.prezzo, valuta: '€' } }));
    sxValuta(p, identita);
    const m = sxMercato(p);
    return { usato: m.usato, pesi: p.map(x => x.peso), fiducia: m.usato ? sxFiducia(m) : null, margine: sxMargine(m.usato), composizione: sxComposizione(m.usato) };
  }, [prove, IDENTITA]);

  console.log('\n-- il quantile pesato --');
  // La promessa su cui poggia tutto il resto: se della data e della condizione
  // non si sa niente - e capita spesso - i conti devono restare quelli di
  // prima. Senza questa riga il peso sarebbe un cambio di prezzo mascherato.
  check('a pesi uguali da\' gli stessi numeri del quantile non pesato',
    await q([30, 35, 40, 45, 50, 55], [1, 1, 1, 1, 1, 1], 0.25) === 36.25, await q([30, 35, 40, 45, 50, 55], [1, 1, 1, 1, 1, 1], 0.25));
  check('e conta il rapporto fra i pesi, non la loro scala',
    await q([30, 35, 40, 45, 50, 55], [.3, .3, .3, .3, .3, .3], 0.25) === 36.25);
  check('un valore solo torna se stesso', await q([42], [1], 0.5) === 42);
  check('due valori si interpolano in mezzo', await q([10, 20], [1, 1], 0.5) === 15);
  check('lista vuota -> null, non NaN', await q([], [], 0.5) === null);
  check('pesi tutti a zero: torna un numero, non una divisione per zero',
    typeof (await q([10, 20, 30], [0, 0, 0], 0.5)) === 'number', await q([10, 20, 30], [0, 0, 0], 0.5));
  check('un quantile fuori scala resta dentro i valori',
    await q([10, 20, 30], [1, 1, 1], -1) === 10 && await q([10, 20, 30], [1, 1, 1], 2) === 30);

  // Il primo e l'ultimo valore restano ancorati a q=0 e q=1: e' quello che
  // rende il quantile identico a prima a pesi uguali, e vuol dire che un peso
  // gonfiato su un estremo non puo' portarsi via la mediana da solo. In mezzo
  // invece se la prende. Chi cambia questa funzione aspettandosi la media
  // pesata dei manuali deve trovare qui scritto che non lo e'.
  const bordo = await q([10, 20, 30], [1, 1, 50], 0.5);
  check('un peso enorme sul bordo tira il quantile verso di se\'', bordo > 20 && bordo < 30, bordo);
  check('e piu\' pesa piu\' tira', bordo > await q([10, 20, 30], [1, 1, 5], 0.5), [await q([10, 20, 30], [1, 1, 5], 0.5), bordo]);
  check('lo stesso peso in mezzo invece se lo prende tutto', await q([10, 20, 30], [1, 50, 1], 0.5) === 20, await q([10, 20, 30], [1, 50, 1], 0.5));

  console.log('\n-- la marca conta piu\' del tipo --');
  const pert = (prove) => page.evaluate((pr) => {
    const p = pr.map(t => ({ titolo: t, snippet: '', fonte: 'Vinted', link: 'https://www.vinted.it/items/1', prezzo: { valore: 30, valuta: '€' } }));
    sxValuta(p, { marca: { v: 'Supreme', f: 'tu' }, tipo: { v: 'giubbotto con cappuccio in pelliccia sintetica', f: 'tu' }, condizione: { v: 'Ottimo', f: 'tu' } });
    return p.map(x => x.pertinente);
  }, prove);
  const conMarca = await pert(['Giubbotto Supreme pelliccia', 'Giubbotto pelliccia sintetica donna', 'Giubbotto stile Supreme', 'Supreme jacket replica']);
  check('con la marca trovata, un giubbotto qualsiasi non conta', JSON.stringify(conMarca) === '[true,false,false,false]', conMarca);
  const senzaMarca = await pert(['Giubbotto pelliccia sintetica donna', 'Piumino nero']);
  check('una marca da resell che nessuno nomina: nessuna prova, invece di un giubbotto qualsiasi', JSON.stringify(senzaMarca) === '[false,false]', senzaMarca);
  const famiglia = await pert(['Giubbotto Supreme pelliccia', 'Supreme box logo t-shirt', 'Supreme cappellino', 'Supreme FW22 nero']);
  check('la marca giusta su un capo diverso non conta, un titolo senza tipo resta', JSON.stringify(famiglia) === '[true,false,false,true]', famiglia);
  const collab = await pert(['Giubbotto Supreme pelliccia nero', 'Supreme The North Face Faux Fur Nuptse Jacket', 'Supreme WTAPS giacca pelliccia sintetica']);
  check('una collaborazione e\' un altro capo', JSON.stringify(collab) === '[true,false,false]', collab);
  const jordan = await page.evaluate(() => {
    const p = ['Giacca Nike Air Jordan nera'].map(t => ({ titolo: t, snippet: '', fonte: 'Vinted', link: 'https://www.vinted.it/items/1', prezzo: { valore: 50, valuta: '€' } }));
    sxValuta(p, { marca: { v: 'Jordan', f: 'tu' }, tipo: { v: 'giacca', f: 'tu' }, condizione: { v: 'Ottimo', f: 'tu' } });
    return p[0].pertinente;
  });
  check('ma Nike su un Jordan non e\' una collaborazione', jordan === true, jordan);
  const resell = await page.evaluate(() => [sxDoveSta({ fonte: 'StockX', link: 'https://stockx.com/it-it/x' }), sxDoveSta({ fonte: 'Second Hand Di Fiore', link: 'https://secondhanddifiore.com/p' }), sxDoveSta({ fonte: 'Farfetch', link: 'https://www.farfetch.com/x' })]);
  check('StockX e i negozi di seconda mano sono usato, Farfetch e\' nuovo', JSON.stringify(resell) === '["usato","usato","nuovo"]', resell);
  const estratti = await page.evaluate(() => [
    sxDaElenco({ titolo: 'Giacche a vento Supreme', fonte: 'Vinted.it', link: 'https://www.vinted.it/catalog/2551-x/brand/14969-supreme',
      snippet: 'Supreme. M · Ottime. 65,00 €. 68,95 €incl. Giacca con cappuccio Supreme L, Brand: Supreme, Buone. 120,00 €. 126,70 €incl.' }),
    sxDaElenco({ titolo: 'Giacche Supreme', fonte: 'eBay', link: 'https://www.ebay.it/b/x/57988/bn_1', snippet: 'Giacca polartech Supreme spellout, taglia large · 327,10 EUR · EUR 10,16 di spedizione' }),
    sxDaElenco({ titolo: 'Giacca Supreme', fonte: 'Vinted.it', link: 'https://www.vinted.it/items/123', snippet: '65,00 €' })
  ].map((l, k) => k === 0 ? l.map(x => Object.assign({ fuoriElenco: !sxElenco(x) }, x)) : l));
  check('da una pagina elenco escono i singoli annunci, senza il prezzo "incl."',
    JSON.stringify(estratti[0].map(x => x.prezzo.valore)) === '[65,120]' && estratti[0].every(x => x.estratto && x.fuoriElenco), estratti[0]);
  check('il pezzo di testo resta con l annuncio (condizione e taglia)', /Buone/.test(estratti[0][1].snippet) && /Ottime/.test(estratti[0][0].snippet), estratti[0]);
  check('eBay: il prezzo si, la spedizione no', JSON.stringify(estratti[1].map(x => x.prezzo.valore)) === '[327.1]', estratti[1]);
  check('un annuncio singolo non si spezza', estratti[2].length === 0, estratti[2]);
  const daPagine = await page.evaluate(() => {
    const p = [].concat(
      sxDaElenco({ titolo: 'Giacche trapuntate Supreme', fonte: 'Vinted.it', link: 'https://www.vinted.it/catalog/2596-x/brand/14969-supreme', snippet: 'M · Ottime. 25,00 €' }),
      sxDaElenco({ titolo: 'Cappotti in pellicce sintetiche Supreme', fonte: 'Vinted.it', link: 'https://www.vinted.it/catalog/1090-x/brand/14969-supreme', snippet: 'L · Ottime. 400,00 €' }));
    sxValuta(p, { marca: { v: 'Supreme', f: 'tu' }, tipo: { v: 'giubbotto con cappuccio in pelliccia sintetica', f: 'tu' }, condizione: { v: 'Ottimo', f: 'tu' } });
    return p.map(x => x.pertinente);
  });
  check('un annuncio di una pagina elenco conta se la pagina e\' del tuo tipo di capo, non solo della famiglia', JSON.stringify(daPagine) === '[false,true]', daPagine);
  const piani = await page.evaluate(() => [
    conResell([{ q: 'a', tipo: 'web' }, { q: 'b', tipo: 'web' }, { q: 'c', tipo: 'web' }], 'Supreme', 'Faux Fur giubbotto', 3),
    conResell([{ q: 'a', tipo: 'web' }], 'Zara', 'giacca', 3),
    conResell([{ q: 'supreme stockx', tipo: 'web' }], 'Supreme', 'x', 3)
  ]);
  check('per una marca da resell c\'e\' sempre una ricerca Shopping (dove StockX ha il prezzo), senza sforare',
    piani[0].length === 3 && piani[0][2].q === 'Supreme Faux Fur giubbotto' && piani[0][2].tipo === 'shopping', piani[0]);
  check('per le altre marche il piano non cambia, e non si raddoppia', piani[1].length === 1 && piani[2].length === 1, piani);
  const eb = await page.evaluate(() => conEbay([{ q: 'Supreme giubbotto pelliccia venduto eBay Italia', tipo: 'web' }, { q: 'Supreme usato vinted', tipo: 'web' }]));
  check('"... ebay" su Google diventa una ricerca su eBay, senza le parole per Google', eb[0].tipo === 'ebay' && eb[0].q === 'Supreme giubbotto pelliccia' && eb[1].tipo === 'web', eb);
  const ds = await page.evaluate(() => {
    const p = [{ titolo: 'Supreme Faux Fur Hooded Jacket', fonte: 'StockX', link: 'https://stockx.com/x', snippet: '', prezzo: { valore: 1400, valuta: '€' } },
      { titolo: 'Giubbotto Supreme pelliccia ottime condizioni', fonte: 'Vinted', link: 'https://www.vinted.it/items/1', snippet: '', prezzo: { valore: 500, valuta: '€' } },
      { titolo: 'Supreme Faux Fur Hooded Coat', fonte: 'Hype Clothinga', link: '', snippet: '', prezzo: { valore: 1200, valuta: '€' } }];
    sxValuta(p, { marca: { v: 'Supreme', f: 'tu' }, tipo: { v: 'giubbotto pelliccia', f: 'tu' }, condizione: { v: 'Ottimo', f: 'tu' } });
    return p.map(x => ({ c: x.condScala, peso: x.peso, m: x.mercato }));
  });
  check('StockX senza condizione e\' nuovo con etichetta, e pesa meno del tuo usato', ds[0].c === 4 && ds[0].peso < ds[1].peso, ds);
  check('i negozi di resell come Hype Clothinga contano, come deadstock', ds[2].m === 'usato' && ds[2].c === 4, ds[2]);
  const normale = await page.evaluate(() => {
    const p = ['Giacca jeans donna', 'Pantaloni neri'].map(t => ({ titolo: t, snippet: '', fonte: 'Vinted', link: 'https://www.vinted.it/items/1', prezzo: { valore: 20, valuta: '€' } }));
    sxValuta(p, { marca: { v: 'Zara', f: 'tu' }, tipo: { v: 'giacca', f: 'tu' }, condizione: { v: 'Ottimo', f: 'tu' } });
    return { pert: p.map(x => x.pertinente), senza: p.senzaMarca };
  });
  check('una marca normale che nessuno nomina: resta il tipo', JSON.stringify(normale.pert) === '[true,false]' && !normale.senza, normale);
  const ag = await page.evaluate(() => {
    const p = ['Giubbotto pelliccia donna', 'Giubbotto nero uomo'].map(t => ({ titolo: t, snippet: '', fonte: 'Vinted', link: 'https://www.vinted.it/items/1', prezzo: { valore: 22, valuta: '€' } }));
    const r = agMercato({ nome: 'giubbotto', marca: 'Supreme', modello: 'Faux Fur', condizione: 'Ottimo' }, p);
    return { senza: r.senzaMarca, largo: r.largo, usato: !!r.mercato.usato, descr: descriviCapo({ nome: 'giubbotto', marca: 'Supreme', modello: 'Faux Fur' }) };
  });
  check('la Ricerca su un Supreme senza annunci Supreme non da\' un prezzo largo', ag.senza === true && ag.largo === false && ag.usato === false, ag);
  check('e il modello arriva al prompt', ag.descr.includes('Modello: Faux Fur'), ag.descr);
  const pertDi = (marca, prove) => page.evaluate(([mc, pr]) => {
    const p = pr.map(t => ({ titolo: t, snippet: '', fonte: 'Vinted', link: 'https://www.vinted.it/items/1', prezzo: { valore: 300, valuta: '€' } }));
    sxValuta(p, { marca: { v: mc, f: 'tu' }, tipo: { v: 'giacca', f: 'tu' }, condizione: { v: 'Ottimo', f: 'tu' } });
    return p.map(x => x.pertinente);
  }, [marca, prove]);
  const stone = await pertDi('Stone Island', ['Giacca Stone Island', 'Giacca Stone-Island', 'Giacca StoneIsland', 'Giacca stile Stone Island', 'Giacca nera']);
  check('la marca conta comunque sia scritta', JSON.stringify(stone) === '[true,true,true,false,false]', stone);
  const arc = await pertDi("Arc'teryx", ['Giacca Arcteryx Beta', 'Giacca Arc’teryx Beta', 'Giacca impermeabile']);
  check('apostrofi diversi sono la stessa marca', JSON.stringify(arc) === '[true,true,false]', arc);
  const dg = await pertDi('Dolce & Gabbana', ['Giacca Dolce e Gabbana', 'Giacca Dolce&Gabbana', 'Giacca bianca']);
  check('"&" ed "e" sono la stessa marca', JSON.stringify(dg) === '[true,true,false]', dg);
  const lv = await pertDi('Louis Vuitton', ['Giacca Louis Vuitton non replica, originale', 'Giacca Louis Vuitton replica']);
  check('"non replica" non e\' una replica', JSON.stringify(lv) === '[true,false]', lv);

  console.log('\n-- pagine elenco, modello, capi ricercati --');
  const conLink = (marca, modello, righe) => page.evaluate(([mc, md, rr]) => {
    const p = rr.map(([titolo, link, valore]) => ({ titolo, link, snippet: '', fonte: '', prezzo: { valore, valuta: '€' } }));
    sxValuta(p, { marca: { v: mc, f: 'tu' }, modello: md ? { v: md, f: 'lente' } : null, tipo: { v: 'piumino', f: 'tu' }, condizione: { v: 'Ottimo', f: 'tu' } });
    return { conta: p.map(x => x.pertinente && !x.elenco), m: sxMercato(p) };
  }, [marca, modello, righe]);
  const el = await conLink('Moncler', null, [
    ['Piumino Moncler Maya', 'https://www.vinted.it/items/1-moncler-maya', 400],
    ['Piumini Moncler', 'https://www.vinted.it/catalog/2536/brand/6539-moncler', 85],
    ['The North Face nuptse | Acquisti Online su eBay', 'https://www.ebay.it/b/x/57988', 160],
    ['Moncler in tutta Italia', 'https://www.subito.it/annunci-italia/vendita/usato/?q=moncler', 90],
    ['Piumino Moncler', 'https://www.ebay.it/itm/1234', 350]]);
  check('le pagine elenco non entrano nella stima', JSON.stringify(el.conta) === '[true,false,false,false,true]', el.conta);
  const mod = await conLink('Moncler', 'Moncler Maya piumino', [
    ['Moncler Maya nero', 'https://www.vinted.it/items/1', 450],
    ['Moncler Maya blu', 'https://www.vinted.it/items/2', 500],
    ['Moncler Maya grigio', 'https://www.vinted.it/items/4', 480],
    ['Moncler gilet', 'https://www.vinted.it/items/3', 120]]);
  check('col modello confermato, un altro Moncler non conta', JSON.stringify(mod.conta) === '[true,true,true,false]', mod.conta);
  const modRaro = await conLink('Moncler', 'Moncler Grenoble Xyz', [
    ['Moncler Maya nero', 'https://www.vinted.it/items/1', 450],
    ['Moncler gilet', 'https://www.vinted.it/items/3', 120]]);
  check('un modello che nessuno nomina non svuota la stima', JSON.stringify(modRaro.conta) === '[true,true]', modRaro.conta);
  const hype = await page.evaluate(() => [
    sxRicercato('Supreme', { mediana: 380 }, { mediana: 500 }),
    sxRicercato('Zara', { mediana: 380 }, { mediana: 500 }),
    sxRicercato('Nike', { mediana: 700 }, { mediana: 500 }),
    sxRicercato('Moncler', { mediana: 266 }, { mediana: 1670 }),
    /NON e' un tetto/.test(sxNotaNuovo({ ricercato: true })) && /tetto/.test(sxNotaNuovo({ ricercato: false }))]);
  check('Supreme che tiene il prezzo e\' ricercato', hype[0] === true, hype);
  check('Zara allo stesso rapporto no', hype[1] === false, hype);
  check('qualunque marca sopra il nuovo e\' ricercata', hype[2] === true, hype);
  check('un usato molto sotto il nuovo non lo e\'', hype[3] === false, hype);
  check('per i ricercati il nuovo non e\' piu\' un tetto', hype[4] === true, hype);

  console.log('\n-- quanto vale una prova --');
  const condizioni = await valuta([
    { titolo: 'Felpa Carhartt nuovo con cartellino', prezzo: 70 },
    { titolo: 'Felpa Carhartt ottime condizioni', prezzo: 40 },
    { titolo: 'Felpa Carhartt buone condizioni', prezzo: 35 },
    { titolo: 'Felpa Carhartt soddisfacente', prezzo: 25 }
  ]);
  check('il peso scende man mano che la condizione si allontana dalla tua',
    condizioni.pesi[1] > condizioni.pesi[2] && condizioni.pesi[2] > condizioni.pesi[0] && condizioni.pesi[0] === condizioni.pesi[3],
    condizioni.pesi);
  check('e conta quanti hanno davvero la stessa condizione', condizioni.usato.stessaCond === 1, condizioni.usato.stessaCond);

  const eta = await valuta([
    { titolo: 'Felpa Carhartt A', prezzo: 40, eta: { testo: '5 giorni fa', giorni: 5 } },
    { titolo: 'Felpa Carhartt B', prezzo: 41, eta: { testo: '2 mesi fa', giorni: 60 } },
    { titolo: 'Felpa Carhartt C', prezzo: 42, eta: { testo: '10 mesi fa', giorni: 300 } },
    { titolo: 'Felpa Carhartt D', prezzo: 43, eta: { testo: '3 anni fa', giorni: 1100 } }
  ]);
  check('un annuncio pesa meno man mano che invecchia',
    eta.pesi[0] > eta.pesi[1] && eta.pesi[1] > eta.pesi[2] && eta.pesi[2] > eta.pesi[3], eta.pesi);
  check('e una data che manca non vale come una data vecchia',
    (await valuta([{ titolo: 'Felpa Carhartt A', prezzo: 40 }])).pesi[0] > eta.pesi[3]);

  const venduto = await valuta([
    { titolo: 'Felpa Carhartt A', prezzo: 40 },
    { titolo: 'Felpa Carhartt B venduto', prezzo: 40, link: 'https://www.ebay.it/itm/1' }
  ]);
  check('un prezzo di venduto pesa piu\' di uno chiesto', venduto.pesi[1] > venduto.pesi[0], venduto.pesi);
  check('e viene contato', venduto.usato.venduti === 1, venduto.usato.venduti);
  // "venduto da Marco" sotto un annuncio ancora aperto non e' un esito: e' il
  // nome di chi vende. Contarlo come vendita conclusa gli darebbe il peso
  // della prova migliore che abbiamo.
  const daChi = await valuta([
    { titolo: 'Felpa Carhartt A', prezzo: 40, snippet: 'venduto da Marco, spedizione inclusa' },
    { titolo: 'Felpa Carhartt B', prezzo: 40, snippet: 'spedizione inclusa' }
  ]);
  check('"venduto da" e\' chi vende, non un esito: nessun bonus',
    daChi.usato.venduti === 0 && daChi.pesi[0] === daChi.pesi[1], { venduti: daChi.usato.venduti, pesi: daChi.pesi });

  console.log('\n-- i casi che un giro normale non produce quasi mai --');
  const solo = await valuta([{ titolo: 'Felpa Carhartt A', prezzo: 40 }]);
  check('un annuncio solo: le statistiche ci sono ma non basta per un numero',
    solo.usato.n === 1 && solo.fiducia.livello === 'bassa' && solo.fiducia.numero === false, solo.fiducia);
  check('e il margine resta un numero', Number.isFinite(solo.margine), solo.margine);

  const identici = await valuta([1, 2, 3, 4, 5, 6].map(i => ({ titolo: 'Felpa Carhartt ' + i, prezzo: 40 })));
  check('sei annunci allo stesso prezzo: nessuna divisione per zero',
    identici.usato.mediana === 40 && identici.margine === 0 && identici.fiducia.livello === 'media',
    { mediana: identici.usato.mediana, margine: identici.margine, fiducia: identici.fiducia.livello });

  const meta = await valuta([40, 41, 42, 60, 61, 62].map((prezzo, i) => ({
    titolo: 'Felpa Carhartt ' + i, prezzo,
    eta: i < 3 ? { testo: '5 giorni fa', giorni: 5 } : { testo: '10 mesi fa', giorni: 300 }
  })));
  check('sei annunci di cui tre svalutati non valgono sei prove',
    meta.usato.n === 6 && meta.usato.nEff < 6 && meta.usato.nEff > 3, { n: meta.usato.n, nEff: meta.usato.nEff });
  check('e la mediana pende verso quelli ancora caldi', meta.usato.mediana < 45, meta.usato.mediana);
  check('la composizione lo dice a lettere', /3 sono annunci più vecchi/.test(meta.composizione), meta.composizione);
  check('quando non si sa niente di niente, lo dice pure quello',
    /non so né la data né la condizione/.test(identici.composizione), identici.composizione);

  console.log('\n-- la calibrazione: solo vendite vere, o niente --');
  const cal = (voci) => page.evaluate(v => {
    localStorage.clear();
    v.forEach((x, i) => upsertHistoryItem('c' + i, x));
    return calibrazioneStorico();
  }, voci);
  const VENDUTO = (suggerito, prezzo, giorni) => ({ nome: 'Capo', prezzoSuggerito: suggerito, esito: { venduto: true, prezzo, giorni } });

  check('due esiti non fanno una media', await cal([VENDUTO(40, 34, 10), VENDUTO(50, 40, 12)]) === null);
  check('un "non ancora" non conta come vendita',
    await cal([VENDUTO(40, 34, 10), VENDUTO(50, 40, 12), { nome: 'C', prezzoSuggerito: 20, esito: { venduto: false } }]) === null);
  check('senza prezzo suggerito non c\'e\' niente da confrontare',
    await cal([VENDUTO(40, 34, 10), VENDUTO(50, 40, 12), { nome: 'C', esito: { venduto: true, prezzo: 18, giorni: 9 } }]) === null);
  // Un suggerito a 0 darebbe Infinity, un prezzo scritto a parole NaN: una
  // riga sola cosi' avvelenerebbe la mediana di tutte le altre.
  check('voci storte (suggerito 0, prezzo scritto a parole) restano fuori',
    await cal([{ nome: 'A', prezzoSuggerito: 0, esito: { venduto: true, prezzo: 30, giorni: 3 } },
               { nome: 'B', prezzoSuggerito: 50, esito: { venduto: true, prezzo: 'quaranta', giorni: 12 } },
               VENDUTO(20, 18, 20)]) === null);

  const sotto = await cal([VENDUTO(40, 34, 10), VENDUTO(50, 40, 12), VENDUTO(20, 18, 20)]);
  check('tre vendite vere: scarto e giorni sono mediane, non medie',
    sotto.n === 3 && sotto.scarto === -15 && sotto.giorni === 12, sotto);
  const sopra = await cal([VENDUTO(40, 44), VENDUTO(50, 55), VENDUTO(20, 22)]);
  check('chi vende sopra il suggerito lo vede scritto sopra', sopra.scarto === 10, sopra);
  check('e senza i giorni non se li inventa', sopra.giorni === null, sopra.giorni);

  console.log('\n-- la calibrazione stretta: i capi che somigliano a questo --');
  // Uno storico dice due cose: come questa persona sbaglia in generale, e come
  // sbaglia su questa famiglia di capi. Qui si guarda che la seconda vinca
  // quando c'e', e che quando non c'e' si torni esattamente a prima.
  const conStorico = (voci, quale, capo) => page.evaluate(([v, q, c]) => {
    localStorage.clear();
    v.forEach((x, i) => upsertHistoryItem('c' + i, x));
    return q === 'famiglia' ? calibrazioneFamiglia(null, c) : esperienzaPerPrompt(c);
  }, [voci, quale, capo || null]);

  const CAPO = (marca, nome, suggerito, prezzo, giorni) =>
    ({ nome, marca, condizione: 'Buono', prezzoSuggerito: suggerito, esito: { venduto: true, prezzo, giorni, il: Date.now() } });
  // Tre Nike che vanno molto sotto, tre camicie che vanno appena sotto: le due
  // famiglie hanno scarti diversi apposta, o non si vedrebbe quale ha vinto.
  const MISTO = [
    CAPO('Nike', 'Felpa tech', 40, 28, 9), CAPO('Nike', 'Felpa vintage', 50, 35, 11), CAPO('Nike', 'Giacca', 30, 21, 7),
    CAPO('Zara', 'Camicia', 20, 19, 20), CAPO('Zara', 'Camicia lino', 30, 28, 22), CAPO('Zara', 'Blazer', 40, 38, 25)
  ];

  const fam = await conStorico(MISTO, 'famiglia', { nome: 'Felpa', marca: 'Nike' });
  check('i capi della stessa marca fanno una calibrazione loro',
    fam.famiglia && fam.famiglia.n === 3 && fam.famiglia.scarto === -30, fam.famiglia);
  check('e non e\' quella di tutto lo storico', fam.tutti.scarto !== fam.famiglia.scarto, [fam.tutti.scarto, fam.famiglia.scarto]);
  check('la famiglia dice anche di chi e\'', /Nike/.test(fam.famiglia.etichetta), fam.famiglia.etichetta);

  const pochi = await conStorico(MISTO, 'famiglia', { nome: 'Scarponi', marca: 'Timberland' });
  check('un capo senza simili nello storico ricade sul totale',
    pochi.famiglia === null && pochi.tutti.n === 6, [pochi.famiglia, pochi.tutti && pochi.tutti.n]);

  // Due soli capi della marca non fanno una famiglia: sotto CALIBRA_MIN si
  // ricade sul totale, com'era prima. Una regola su due capi non e' una regola.
  const duePerMarca = await conStorico(
    [CAPO('Nike', 'Felpa', 40, 28, 9), CAPO('Nike', 'Giacca', 30, 21, 7),
     CAPO('Zara', 'Camicia', 20, 19, 20), CAPO('Zara', 'Blazer', 40, 38, 25)],
    'famiglia', { nome: 'Felpa', marca: 'Nike' });
  check('due capi della stessa marca non fanno ancora una famiglia',
    duePerMarca.famiglia === null, duePerMarca.famiglia);

  console.log('\n-- gli esempi veri che finiscono nel prompt --');
  const testo = await conStorico(MISTO, 'prompt', { nome: 'Felpa', marca: 'Nike' });
  check('il prompt riceve la riga della famiglia', /capi di marca Nike \(3 venduti\)/.test(testo), testo);
  check('e anche quella di tutto lo storico, che dice un\'altra cosa',
    /tutto il suo storico \(6 venduti\)/.test(testo), testo);
  check('gli esempi sono capi veri, col suggerito e l\'incassato',
    /Nike Felpa tech, buono: suggerito 40€ -> venduto 28€ in 9 giorni/.test(testo), testo);
  // Quattro righe al massimo: il prompt ha 8000 caratteri in tutto, e i dati
  // di mercato valgono almeno quanto lo storico.
  check('gli esempi sono al massimo quattro', (testo.match(/-> venduto/g) || []).length === 4,
    (testo.match(/-> venduto/g) || []).length);
  check('e i piu\' vicini al capo vengono per primi',
    testo.indexOf('Nike Felpa tech') < testo.indexOf('Zara'), testo);
  check('il blocco resta corto: sotto i 700 caratteri', testo.length < 700, testo.length);

  const vuoto = await conStorico([], 'prompt', { nome: 'Felpa', marca: 'Nike' });
  check('senza storico il prompt non annuncia dati che non ha', vuoto === '', vuoto);

  // Un solo capo venduto non fa una media, ma resta un fatto vero: si mostra
  // come esempio, dicendo che di media non ce n'e' ancora una.
  const unoSolo = await conStorico([CAPO('Nike', 'Felpa tech', 40, 28, 9)], 'prompt', { nome: 'Felpa', marca: 'Nike' });
  check('un solo esito diventa un esempio, non una regola',
    /pochi esiti per una media/.test(unoSolo) && /venduto 28€/.test(unoSolo), unoSolo);

  check('nessun errore JS in tutta la sessione', errori.length === 0, errori);

  await browser.close();
  server.close();
  fine();
})().catch(e => { console.error(e); process.exit(1); });
