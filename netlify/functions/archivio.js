// L'archivio in Obsidian: ogni capo dello storico diventa una nota nel vault.
//
// Il vault e' un repo GitHub privato (Obsidian lo tiene in pari col plugin
// Obsidian Git): la function scrive li', quindi la nota si salva anche a PC
// spento, e il telefono la vede al primo pull.
//
// Azioni, tutte dietro al token di sessione come le altre function:
//   stato    - "l'archivio c'e'?", per far comparire o no i tasti
//   salva    - una voce dello storico -> la sua nota (creata o aggiornata)
//   prepara  - la Base "Armadio" e il template "Capo", se non ci sono ancora
//
// La nota appartiene a due mani: il sito scrive la parte fra i due segni
// alba:inizio / alba:fine, tu scrivi il resto. E nei campi in cima, quelli che
// si decidono in Obsidian (stato, link, prezzo pubblicato...) il sito non
// cancella mai quello che hai scritto: aggiunge, non toglie.
const S = require('./lib/shared');

const TOKEN = process.env.VAULT_GITHUB_TOKEN || '';
const REPO = process.env.VAULT_REPO || '';
const RAMO = process.env.VAULT_BRANCH || 'main';
// Le note stanno in Capi/ e le foto in Foto/, alla radice del vault: e' la
// forma del tuo archivio "Armadio". VAULT_DIR le sposta tutte sotto una cartella.
const CARTELLA = (process.env.VAULT_DIR || '').replace(/^\/+|\/+$/g, '');
const PREFISSO = CARTELLA ? CARTELLA + '/' : '';
const GITHUB = 'api.github.com';

const MAX_BODY = 1600 * 1024;    // una voce, la miniatura e fino a 4 foto
const MAX_GRANDE = 340 * 1024;  // base64 di una foto per il vault
const MAX_GRANDI = 4;
const MAX_FOTO = 400 * 1024;     // base64 della miniatura
const MAX_TESTO = 4000;

function configurato() {
  return !!TOKEN && /^[\w.-]+\/[\w.-]+$/.test(REPO);
}

exports.handler = async (event) => {
  const g = S.checkRequest(event, { metodi: ['POST'], richiediToken: true });
  if (g.risposta) return g.risposta;
  const cors = g.cors;

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : (event.body || '');
  if (Buffer.byteLength(rawBody) > MAX_BODY) return S.json(413, cors, { error: 'Voce troppo grande' });

  let body;
  try { body = JSON.parse(rawBody || '{}'); }
  catch { return S.json(400, cors, { error: 'Richiesta non valida' }); }

  if (body.azione === 'stato') return S.json(200, cors, { configurato: configurato(), cartella: CARTELLA });
  if (!configurato()) {
    return S.json(501, cors, { error: 'Archivio Obsidian non configurato sul server (VAULT_GITHUB_TOKEN, VAULT_REPO)' });
  }

  const deadline = Date.now() + S.TEMPO_MASSIMO;
  try {
    if (body.azione === 'salva') return await salva(body.voce, cors, deadline);
    if (body.azione === 'prepara') return await prepara(cors, deadline);
    if (body.azione === 'rileggi') return await rileggi(body.viste, cors, deadline);
    return S.json(400, cors, { error: 'Azione sconosciuta' });
  } catch (e) {
    console.error('archivio fn error:', e);
    if (e && e.code === 'AI_TIMEOUT') return S.json(504, cors, { error: 'GitHub ci ha messo troppo. Riprovo dopo.' });
    return S.json(502, cors, { error: 'Archivio non raggiungibile in questo momento.' });
  }
};

/* ============================ GITHUB ============================ */

function percorsoApi(percorso) {
  return `/repos/${REPO}/contents/${percorso.split('/').map(encodeURIComponent).join('/')}`;
}

function chiamata(metodo, path, payload, deadline) {
  return S.inviaHttp({
    hostname: GITHUB,
    path,
    method: metodo,
    headers: {
      'Authorization': `Bearer ${TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'alba-archivio',
      'Content-Type': 'application/json'
    }
  }, payload ? JSON.stringify(payload) : null, deadline);
}

// { sha, testo } se il file c'e', null se no. Qualunque altra risposta e' un
// guasto, e va detto: scrivere "alla cieca" sopra una nota che non abbiamo
// letto vorrebbe dire cancellarti le note a mano.
async function leggi(percorso, deadline) {
  const res = await chiamata('GET', `${percorsoApi(percorso)}?ref=${encodeURIComponent(RAMO)}`, null, deadline);
  if (res.status === 404) return null;
  if (res.status !== 200) throw erroreGithub(res, 'lettura');
  const d = JSON.parse(res.body);
  return { sha: d.sha, testo: Buffer.from(d.content || '', 'base64').toString('utf8') };
}

async function scrivi(percorso, contenutoB64, sha, messaggio, deadline) {
  const payload = { message: messaggio, content: contenutoB64, branch: RAMO };
  if (sha) payload.sha = sha;
  const res = await chiamata('PUT', percorsoApi(percorso), payload, deadline);
  if (res.status !== 200 && res.status !== 201) throw erroreGithub(res, 'scrittura');
}

function erroreGithub(res, cosa) {
  // Il corpo di GitHub resta nei log: puo' nominare il repo, non il token.
  console.error(`GitHub ${res.status} in ${cosa}: ${String(res.body || '').slice(0, 300)}`);
  const e = new Error(`GitHub ${res.status}`);
  e.status = res.status;
  return e;
}

/* ============================= NOTA ============================= */

const INIZIO = '<!-- alba:inizio -->';
const FINE = '<!-- alba:fine -->';

// Gli stati del tuo armadio. Vanno solo avanti: il sito sa dire "armadio",
// "in vendita" (annuncio scritto, o "non ancora venduto") e "venduto"; se in
// Obsidian hai gia' scritto qualcosa di piu' avanti, resta il tuo. "regalato"
// e' una fine anche lui, e il sito non lo tocca mai.
const STATI = ['armadio', 'in vendita', 'venduto'];
const FINALI = ['venduto', 'regalato'];
// Campi che si decidono in Obsidian: il sito li riempie se sono vuoti, non li
// sovrascrive mai. prezzo_vendita fa eccezione solo quando segni "venduto" dal
// sito: e' quello che hai incassato.
const TUOI = ['prezzo_acquisto', 'data_acquisto', 'link_vinted', 'prezzo_vendita', 'stagione'];

function testo(v, tetto) {
  if (typeof v !== 'string') return '';
  const t = v.replace(/\r/g, '').trim();
  // "Non identificato" e' l'analisi che non sa: in Obsidian e' un campo vuoto,
  // che poi riempi tu, non un valore da filtrare in Armadio.
  if (/^(non (identificat[oa]|visibile|indicat[oa])|n\/?d|sconosciut[oa]|-+)$/i.test(t)) return '';
  return t.slice(0, tetto || 120);
}
function numero(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e6 ? Math.round(n * 100) / 100 : null;
}
function data(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString().slice(0, 10);
}

function statoDi(v) {
  if (v.esito && v.esito.venduto) return 'venduto';
  if (v.esito || testo(v.titolo)) return 'in vendita';
  return 'armadio';
}

function idValido(id) {
  return typeof id === 'string' && /^item_[A-Za-z0-9_]{4,60}$/.test(id);
}

// Il nome del file lo decide la prima scrittura e poi non cambia piu' (la
// pagina lo ricorda e lo rimanda): rinominare il capo non deve lasciare due
// note dello stesso capo nel vault.
function nomeFile(v) {
  const base = `${testo(v.nome, 60) || 'Capo'}${testo(v.marca, 30) ? ' - ' + testo(v.marca, 30) : ''}`
    .replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  return `${PREFISSO}Capi/${base} (${v.id.slice(-5)}).md`;
}

function percorsoValido(p) {
  return typeof p === 'string' && p.startsWith(`${PREFISSO}Capi/`) && p.endsWith('.md')
    && !p.includes('..') && !/[\\\0]/.test(p) && p.length < 300;
}

// YAML minimo, quello che scriviamo noi: "chiave: valore" su una riga. Le
// stringhe vanno fra virgolette doppie in stile JSON, che YAML legge uguale.
function leggiCampi(nota) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec((nota || '').replace(/\r/g, ''));
  const campi = {};
  if (!m) return { campi, resto: nota || '' };
  let ultima = null;
  for (const riga of m[1].replace(/\r/g, '').split('\n')) {
    // Le liste come le scrive Obsidian: "tags:" e sotto "  - capo".
    const voce = /^\s+-\s*(.*)$/.exec(riga);
    if (voce && ultima) {
      if (!Array.isArray(campi[ultima])) campi[ultima] = [];
      campi[ultima].push(voce[1].trim().replace(/^"(.*)"$/, '$1'));
      continue;
    }
    const r = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(riga);
    if (!r) continue;
    ultima = r[1];
    let val = r[2].trim();
    if (/^\[.*\]$/.test(val) && !/^\[\[/.test(val)) {
      campi[r[1]] = val.slice(1, -1).split(',').map(x => x.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
      continue;
    }
    if (/^".*"$/.test(val)) { try { val = JSON.parse(val); } catch { val = val.slice(1, -1); } }
    else if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
    campi[r[1]] = val;
  }
  return { campi, resto: (nota || '').replace(/\r/g, '').slice(m[0].length) };
}

function yaml(campi) {
  return Object.keys(campi).map(k => {
    const v = campi[k];
    if (v === null || v === undefined || v === '') return `${k}:`;
    if (typeof v === 'number') return `${k}: ${v}`;
    if (Array.isArray(v)) return `${k}: [${v.map(x => JSON.stringify(x)).join(', ')}]`;
    return `${k}: ${JSON.stringify(String(v))}`;
  }).join('\n');
}

function campiDi(v, vecchi, fotoNome) {
  const e = v.esito && typeof v.esito === 'object' ? v.esito : null;
  const venduto = !!(e && e.venduto);
  // Nell'ordine del tuo template Capo, poi i campi della vendita.
  const nuovi = {
    tags: ['capo'],
    categoria: testo(v.categoria, 60),
    marca: testo(v.marca, 60),
    taglia: testo(v.taglia, 20),
    colore: testo(v.colore, 40),
    materiale: testo(v.materiale, 80),
    condizione: testo(v.condizione, 40),
    stato: statoDi(v),
    stagione: testo(v.stagione, 40),
    prezzo_acquisto: null,
    prezzo_vendita: venduto ? numero(e.prezzo) : null,
    data_acquisto: '',
    foto: fotoNome ? `[[${fotoNome}]]` : '',
    prezzo_stimato: numero(v.prezzoSuggerito),
    prezzo_min: numero(v.rangeMin),
    prezzo_max: numero(v.rangeMax),
    fiducia: testo(v.fiducia, 20),
    link_vinted: '',
    giorni_vendita: venduto ? numero(e.giorni) : null,
    data_vendita: venduto ? data(e.il) : '',
    alba_id: v.id,
    aggiornato: data(v.updatedAt || Date.now())
  };
  // Lo stato va solo avanti, e una fine (venduto, regalato) resta tale.
  if (FINALI.includes(vecchi.stato) || STATI.indexOf(vecchi.stato) > STATI.indexOf(nuovi.stato)) nuovi.stato = vecchi.stato;
  // I campi tuoi restano tuoi; e un campo che il sito non sa (vuoto) non
  // cancella quello che c'era - per esempio un venduto segnato in Obsidian.
  for (const k of Object.keys(nuovi)) {
    if (k === 'tags') continue;
    if (k === 'prezzo_vendita' && venduto) continue;
    const vuoto = nuovi[k] === null || nuovi[k] === '';
    if ((TUOI.includes(k) || vuoto) && vecchi[k] !== undefined && vecchi[k] !== '' && vecchi[k] !== null) nuovi[k] = vecchi[k];
  }
  // I tag tuoi restano, e "capo" c'e' sempre: e' quello che la Base filtra.
  const tuoiTag = Array.isArray(vecchi.tags) ? vecchi.tags : (vecchi.tags ? [String(vecchi.tags)] : []);
  nuovi.tags = ['capo', ...tuoiTag.filter(t => t && t !== 'capo')];
  // Ogni altro campo che hai aggiunto tu a mano resta, in fondo.
  for (const k of Object.keys(vecchi)) if (!(k in nuovi)) nuovi[k] = vecchi[k];
  return nuovi;
}

function parteDelSito(v, campi, fotoNome, galleria) {
  const righe = [INIZIO, `# ${testo(v.nome, 80) || 'Capo'}${testo(v.marca, 60) ? ' · ' + testo(v.marca, 60) : ''}`, ''];
  if (galleria && galleria.length) righe.push(galleria.map(n => `![[${n}|240]]`).join(' '), '');
  else if (fotoNome) righe.push(`![[${fotoNome}|240]]`, '');
  const det = [testo(v.condizione, 40), testo(v.taglia, 20) ? 'Taglia ' + testo(v.taglia, 20) : ''].filter(Boolean).join(' · ');
  if (det) righe.push(det, '');
  if (campi.prezzo_stimato !== null && campi.prezzo_stimato !== undefined && campi.prezzo_stimato !== '') {
    righe.push(`**Prezzo stimato:** ${campi.prezzo_stimato}€` + (campi.prezzo_min ? ` (banda ${campi.prezzo_min}–${campi.prezzo_max}€)` : ''), '');
  } else if (campi.prezzo_min) {
    righe.push(`**Banda di mercato:** ${campi.prezzo_min}–${campi.prezzo_max}€`, '');
  }
  if (testo(v.titolo)) righe.push('## Annuncio', '', `**${testo(v.titolo, 200)}**`, '');
  if (testo(v.descrizione, MAX_TESTO)) righe.push(testo(v.descrizione, MAX_TESTO), '');
  if (testo(v.hashtag, 400)) righe.push(testo(v.hashtag, 400), '');
  if (testo(v.consiglio, 600)) righe.push(`> [!tip] Consiglio`, `> ${testo(v.consiglio, 600).replace(/\n/g, '\n> ')}`, '');
  if (v.esito && v.esito.venduto && campi.prezzo_vendita) {
    righe.push(`**Venduto a ${campi.prezzo_vendita}€**` + (campi.giorni_vendita !== null && campi.giorni_vendita !== '' ? ` in ${campi.giorni_vendita} giorni` : ''), '');
  }
  righe.push(FINE);
  return righe.join('\n');
}

function componiNota(v, vecchia, fotoNome, galleria) {
  const { campi: vecchi, resto } = leggiCampi(vecchia);
  // In copertina (la Galleria di Armadio) la prima foto vera, se c'e':
  // la miniatura da 160px e' buona per il telefono, non per una scheda.
  const campi = campiDi(v, vecchi, (galleria && galleria[0]) || fotoNome);
  const sito = parteDelSito(v, campi, fotoNome, galleria);
  let corpo;
  const i = resto.indexOf(INIZIO), f = resto.indexOf(FINE);
  if (vecchia && i >= 0 && f > i) corpo = resto.slice(0, i) + sito + resto.slice(f + FINE.length);
  else if (vecchia) corpo = sito + '\n\n' + resto.trim() + '\n';
  else corpo = sito + '\n\n## Note\n\n';
  return `---\n${yaml(campi)}\n---\n${corpo.startsWith('\n') ? '' : '\n'}${corpo}`;
}

/* ============================ AZIONI ============================ */

async function salva(v, cors, deadline) {
  if (!v || typeof v !== 'object' || !idValido(v.id)) return S.json(400, cors, { error: 'Voce non valida' });
  const percorso = v.nota !== undefined ? v.nota : nomeFile(v);
  if (!percorsoValido(percorso)) return S.json(400, cors, { error: 'Percorso della nota non valido' });

  // La miniatura una volta sola: la pagina smette di mandarla quando le diciamo
  // che e' a posto.
  let fotoNome = '', fotoSalvata = false;
  const m = typeof v.foto === 'string' ? /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(v.foto) : null;
  if (m && m[2].length <= MAX_FOTO) {
    fotoNome = `${v.id}.${m[1] === 'png' ? 'png' : 'jpg'}`;
    const pf = `${PREFISSO}Foto/${fotoNome}`;
    if (!(await leggi(pf, deadline))) await scrivi(pf, m[2], null, `ALBA: foto di ${testo(v.nome, 60) || v.id}`, deadline);
    fotoSalvata = true;
  } else if (v.fotoNome && /^item_[\w]+\.(jpg|png)$/.test(v.fotoNome)) {
    fotoNome = v.fotoNome;
  }

  // Le foto vere, quelle che la pagina tiene solo in memoria: viaggiano una
  // volta, poi la voce ricorda solo i nomi. Niente lettura prima: se il file
  // c'e' gia' GitHub dice 422, ed e' quello che volevamo.
  let galleria = (Array.isArray(v.fotoGalleria) ? v.fotoGalleria : [])
    .filter(n => typeof n === 'string' && new RegExp(`^${v.id}-[1-4]\\.jpg$`).test(n)).slice(0, MAX_GRANDI);
  const grandi = (Array.isArray(v.fotoGrandi) ? v.fotoGrandi : []).slice(0, MAX_GRANDI);
  if (grandi.length) {
    const nuove = [];
    for (let k = 0; k < grandi.length; k++) {
      const g = typeof grandi[k] === 'string' ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(grandi[k]) : null;
      if (!g || g[1].length > MAX_GRANDE) continue;
      if (Date.now() > deadline - 3000) break;
      const nome = `${v.id}-${k + 1}.jpg`;
      const res = await chiamata('PUT', percorsoApi(`${PREFISSO}Foto/${nome}`),
        { message: `ALBA: foto ${k + 1} di ${testo(v.nome, 60) || v.id}`, content: g[1], branch: RAMO }, deadline);
      if (res.status !== 200 && res.status !== 201 && res.status !== 422) throw erroreGithub(res, 'foto');
      nuove.push(nome);
    }
    if (nuove.length) galleria = nuove;
  }

  const esistente = await leggi(percorso, deadline);
  const nota = componiNota(v, esistente && esistente.testo, fotoNome, galleria);
  if (esistente && esistente.testo === nota) return S.json(200, cors, { nota: percorso, fotoNome, galleria, invariata: true });
  await scrivi(percorso, Buffer.from(nota, 'utf8').toString('base64'), esistente && esistente.sha,
    `ALBA: ${esistente ? 'aggiorna' : 'nuovo'} ${testo(v.nome, 60) || v.id}`, deadline);
  return S.json(200, cors, { nota: percorso, fotoNome, galleria, fotoSalvata });
}

// Per un vault che parte da zero: la Base "Armadio" e il template "Capo",
// gli stessi del tuo archivio. Se ci sono gia', non si toccano.
const ARMADIO = `filters:
  and:
    - file.hasTag("capo")
formulas:
  margine: if(prezzo_vendita && prezzo_acquisto, prezzo_vendita - prezzo_acquisto, "")
  giorni_posseduto: if(data_acquisto, (today() - date(data_acquisto)).days, "")
  scarto_stima: 'if(prezzo_vendita && prezzo_stimato, ((prezzo_vendita - prezzo_stimato) / prezzo_stimato * 100).round(0).toString() + "%", "")'
  banda: 'if(prezzo_min && prezzo_max, prezzo_min.toString() + "–" + prezzo_max.toString() + " €", "")'
properties:
  note.categoria:
    displayName: Categoria
  note.marca:
    displayName: Marca
  note.taglia:
    displayName: Taglia
  note.stato:
    displayName: Stato
  note.prezzo_vendita:
    displayName: Prezzo vendita
  note.prezzo_stimato:
    displayName: Stima ALBA
  note.link_vinted:
    displayName: Vinted
  note.giorni_vendita:
    displayName: Giorni per vendere
  note.data_vendita:
    displayName: Venduto il
  formula.margine:
    displayName: Margine
  formula.giorni_posseduto:
    displayName: Giorni posseduto
  formula.scarto_stima:
    displayName: Rispetto alla stima
  formula.banda:
    displayName: Banda di mercato
views:
  - type: cards
    name: Galleria
    order:
      - foto
      - file.name
      - marca
      - taglia
      - stato
  - type: table
    name: Tutti i capi
    groupBy:
      property: categoria
      direction: ASC
    order:
      - file.name
      - marca
      - taglia
      - colore
      - condizione
      - stato
      - prezzo_vendita
      - formula.margine
    sort:
      - property: file.name
        direction: ASC
  - type: table
    name: Vendite
    groupBy:
      property: stato
      direction: ASC
    groupOrder:
      - armadio
      - in vendita
      - venduto
      - regalato
    order:
      - file.name
      - marca
      - prezzo_stimato
      - prezzo_vendita
  - type: kanban
    name: Bacheca
    groupBy:
      property: note.stato
      direction: ASC
    groupOrder:
      - armadio
      - in vendita
      - venduto
      - regalato
    order:
      - file.name
      - marca
      - prezzo_stimato
  - type: table
    name: In vendita
    filters:
      and:
        - stato == "in vendita"
    order:
      - file.name
      - marca
      - taglia
      - prezzo_stimato
      - formula.banda
      - link_vinted
    sort:
      - property: aggiornato
        direction: DESC
  - type: table
    name: Venduti
    filters:
      and:
        - stato == "venduto"
    order:
      - file.name
      - prezzo_acquisto
      - prezzo_stimato
      - prezzo_vendita
      - formula.scarto_stima
      - formula.margine
      - giorni_vendita
      - data_vendita
    sort:
      - property: data_vendita
        direction: DESC
    summaries:
      prezzo_vendita: Sum
      formula.margine: Sum
      giorni_vendita: Average
`;

const TEMPLATE_CAPO = `---
tags: [capo]
categoria:
marca:
taglia:
colore:
materiale:
condizione:
stato: armadio
stagione:
prezzo_acquisto:
prezzo_vendita:
data_acquisto:
foto:
---
## Note
`;

async function prepara(cors, deadline) {
  const fatti = [];
  for (const [nome, contenuto] of [['Armadio.base', ARMADIO], ['Template/Capo.md', TEMPLATE_CAPO]]) {
    const p = PREFISSO + nome;
    if (await leggi(p, deadline)) continue;
    await scrivi(p, Buffer.from(contenuto, 'utf8').toString('base64'), null, `ALBA: ${nome}`, deadline);
    fatti.push(nome);
  }
  return S.json(200, cors, { creati: fatti });
}

/* ========================= DAL VAULT AL SITO ========================= */
// Quello che scrivi tu in Obsidian torna nel sito: una vendita segnata nel
// vault deve contare nella calibrazione come una segnata dal telefono. La
// pagina manda lo sha delle note che ha gia' letto, e qui si aprono solo
// quelle cambiate, a gruppi, finche' c'e' tempo; il resto al giro dopo.
const MAX_RILETTURE = 40;
const MAX_VISTE = 2000;

function dalVault(campi) {
  const id = typeof campi.alba_id === 'string' && idValido(campi.alba_id) ? campi.alba_id : null;
  const giorno = x => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.trim()) ? x.trim() : null);
  const link = typeof campi.link_vinted === 'string' && /^https:\/\/[^\s"<>]{4,300}$/.test(campi.link_vinted.trim())
    ? campi.link_vinted.trim() : null;
  return {
    alba_id: id,
    stato: typeof campi.stato === 'string' ? campi.stato.trim().toLowerCase().slice(0, 20) : null,
    prezzo_vendita: numero(campi.prezzo_vendita === '' ? null : campi.prezzo_vendita),
    giorni_vendita: numero(campi.giorni_vendita === '' ? null : campi.giorni_vendita),
    data_vendita: giorno(campi.data_vendita),
    prezzo_acquisto: numero(campi.prezzo_acquisto === '' ? null : campi.prezzo_acquisto),
    data_acquisto: giorno(campi.data_acquisto),
    link_vinted: link
  };
}

async function rileggi(viste, cors, deadline) {
  const res = await chiamata('GET', `${percorsoApi(PREFISSO + 'Capi')}?ref=${encodeURIComponent(RAMO)}`, null, deadline);
  if (res.status === 404) return S.json(200, cors, { note: [], resto: 0 });
  if (res.status !== 200) throw erroreGithub(res, 'elenco');
  const lista = JSON.parse(res.body);
  const files = (Array.isArray(lista) ? lista : []).filter(f => f && f.type === 'file' && /\.md$/.test(f.name || ''));
  const visto = viste && typeof viste === 'object' && !Array.isArray(viste) && Object.keys(viste).length <= MAX_VISTE ? viste : {};
  const cambiate = files.filter(f => visto[f.path] !== f.sha);
  const note = [];
  const daFare = cambiate.slice(0, MAX_RILETTURE);
  for (let i = 0; i < daFare.length; i += 5) {
    // Un margine per rispondere: meglio meta' delle note che un 504.
    if (Date.now() > deadline - 2000) break;
    const gruppo = await Promise.all(daFare.slice(i, i + 5).map(f => leggi(f.path, deadline).then(n => n && { f, n })));
    for (const g of gruppo) {
      if (!g) continue;
      note.push(Object.assign({ path: g.f.path, sha: g.n.sha }, dalVault(leggiCampi(g.n.testo).campi)));
    }
  }
  return S.json(200, cors, { note, resto: cambiate.length - note.length });
}

exports._interni = { componiNota, leggiCampi, nomeFile, percorsoValido, dalVault };
