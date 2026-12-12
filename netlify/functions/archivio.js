// L'archivio in Obsidian: ogni capo dello storico diventa una nota nel vault.
//
// Il vault e' un repo GitHub privato (Obsidian lo tiene in pari col plugin
// Obsidian Git): la function scrive li', quindi la nota si salva anche a PC
// spento, e il telefono la vede al primo pull.
//
// Azioni, tutte dietro al token di sessione come le altre function:
//   stato    - "l'archivio c'e'?", per far comparire o no i tasti
//   salva    - una voce dello storico -> la sua nota (creata o aggiornata)
//   prepara  - la Dashboard e il modello della nota, se non ci sono ancora
//
// La nota appartiene a due mani: il sito scrive la parte fra i due segni
// alba:inizio / alba:fine, tu scrivi il resto. E nei campi in cima, quelli che
// si decidono in Obsidian (stato, link, prezzo pubblicato...) il sito non
// cancella mai quello che hai scritto: aggiunge, non toglie.
const S = require('./lib/shared');

const TOKEN = process.env.VAULT_GITHUB_TOKEN || '';
const REPO = process.env.VAULT_REPO || '';
const RAMO = process.env.VAULT_BRANCH || 'main';
const CARTELLA = (process.env.VAULT_DIR || 'ALBA').replace(/^\/+|\/+$/g, '');
const GITHUB = 'api.github.com';

const MAX_BODY = 600 * 1024;     // una voce e la sua miniatura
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

// Lo stato va solo avanti. Il sito sa dire "bozza", "annuncio pronto", "in
// vendita" (quando segni "non ancora venduto") e "venduto"; se in Obsidian hai
// gia' scritto qualcosa di piu' avanti, resta il tuo.
const STATI = ['bozza', 'annuncio', 'in vendita', 'venduto'];
// Campi che si decidono in Obsidian: il sito li riempie se sono vuoti, non li
// sovrascrive mai.
const TUOI = ['link_vinted', 'prezzo_pubblicato', 'data_pubblicazione'];

function testo(v, tetto) {
  if (typeof v !== 'string') return '';
  return v.replace(/\r/g, '').trim().slice(0, tetto || 120);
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
  if (v.esito) return 'in vendita';
  if (testo(v.titolo)) return 'annuncio';
  return 'bozza';
}

function idValido(id) {
  return typeof id === 'string' && /^item_[A-Za-z0-9_]{4,60}$/.test(id);
}

// Il nome del file lo decide la prima scrittura e poi non cambia piu' (la
// pagina lo ricorda e lo rimanda): rinominare il capo non deve lasciare due
// note dello stesso capo nel vault.
function nomeFile(v) {
  const base = `${data(v.createdAt) || new Date().toISOString().slice(0, 10)} ${testo(v.nome, 60) || 'Capo'}${testo(v.marca, 30) ? ' - ' + testo(v.marca, 30) : ''}`
    .replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  return `${CARTELLA}/Capi/${base} (${v.id.slice(-5)}).md`;
}

function percorsoValido(p) {
  return typeof p === 'string' && p.startsWith(`${CARTELLA}/Capi/`) && p.endsWith('.md')
    && !p.includes('..') && !/[\\\0]/.test(p) && p.length < 300;
}

// YAML minimo, quello che scriviamo noi: "chiave: valore" su una riga. Le
// stringhe vanno fra virgolette doppie in stile JSON, che YAML legge uguale.
function leggiCampi(nota) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(nota || '');
  const campi = {};
  if (!m) return { campi, resto: nota || '' };
  for (const riga of m[1].split('\n')) {
    const r = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(riga);
    if (!r) continue;
    let val = r[2].trim();
    if (/^".*"$/.test(val)) { try { val = JSON.parse(val); } catch { val = val.slice(1, -1); } }
    else if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
    campi[r[1]] = val;
  }
  return { campi, resto: (nota || '').slice(m[0].length) };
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
  const nuovi = {
    id: v.id,
    nome: testo(v.nome, 80),
    marca: testo(v.marca, 60),
    taglia: testo(v.taglia, 20),
    condizione: testo(v.condizione, 40),
    stato: statoDi(v),
    prezzo_stimato: numero(v.prezzoSuggerito),
    prezzo_min: numero(v.rangeMin),
    prezzo_max: numero(v.rangeMax),
    fiducia: testo(v.fiducia, 20),
    link_vinted: '',
    prezzo_pubblicato: null,
    data_pubblicazione: '',
    prezzo_venduto: e && e.venduto ? numero(e.prezzo) : null,
    giorni_vendita: e && e.venduto ? numero(e.giorni) : null,
    data_vendita: e && e.venduto ? data(e.il) : '',
    foto: fotoNome ? `[[${fotoNome}]]` : '',
    creato: data(v.createdAt),
    aggiornato: data(v.updatedAt || Date.now()),
    tags: ['alba']
  };
  // Lo stato va solo avanti.
  const prima = STATI.indexOf(vecchi.stato);
  if (prima > STATI.indexOf(nuovi.stato)) nuovi.stato = vecchi.stato;
  // I campi tuoi restano tuoi; e un campo che il sito non sa (vuoto) non
  // cancella quello che c'era - per esempio un venduto segnato in Obsidian.
  for (const k of Object.keys(nuovi)) {
    const vuoto = nuovi[k] === null || nuovi[k] === '';
    if ((TUOI.includes(k) || vuoto) && vecchi[k] !== undefined && vecchi[k] !== '') nuovi[k] = vecchi[k];
  }
  // Ogni altro campo che hai aggiunto tu a mano resta, in fondo.
  for (const k of Object.keys(vecchi)) if (!(k in nuovi)) nuovi[k] = vecchi[k];
  return nuovi;
}

function parteDelSito(v, campi, fotoNome) {
  const righe = [INIZIO, `# ${testo(v.nome, 80) || 'Capo'}${testo(v.marca, 60) ? ' · ' + testo(v.marca, 60) : ''}`, ''];
  if (fotoNome) righe.push(`![[${fotoNome}|240]]`, '');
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
  if (v.esito && v.esito.venduto && campi.prezzo_venduto) {
    righe.push(`**Venduto a ${campi.prezzo_venduto}€**` + (campi.giorni_vendita !== null && campi.giorni_vendita !== '' ? ` in ${campi.giorni_vendita} giorni` : ''), '');
  }
  righe.push(FINE);
  return righe.join('\n');
}

function componiNota(v, vecchia, fotoNome) {
  const { campi: vecchi, resto } = leggiCampi(vecchia);
  const campi = campiDi(v, vecchi, fotoNome);
  const sito = parteDelSito(v, campi, fotoNome);
  let corpo;
  const i = resto.indexOf(INIZIO), f = resto.indexOf(FINE);
  if (vecchia && i >= 0 && f > i) corpo = resto.slice(0, i) + sito + resto.slice(f + FINE.length);
  else if (vecchia) corpo = sito + '\n\n' + resto.trim() + '\n';
  else corpo = sito + '\n\n## Note mie\n\n';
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
    const pf = `${CARTELLA}/Foto/${fotoNome}`;
    if (!(await leggi(pf, deadline))) await scrivi(pf, m[2], null, `ALBA: foto di ${testo(v.nome, 60) || v.id}`, deadline);
    fotoSalvata = true;
  } else if (v.fotoNome && /^item_[\w]+\.(jpg|png)$/.test(v.fotoNome)) {
    fotoNome = v.fotoNome;
  }

  const esistente = await leggi(percorso, deadline);
  const nota = componiNota(v, esistente && esistente.testo, fotoNome);
  if (esistente && esistente.testo === nota) return S.json(200, cors, { nota: percorso, fotoNome, invariata: true });
  await scrivi(percorso, Buffer.from(nota, 'utf8').toString('base64'), esistente && esistente.sha,
    `ALBA: ${esistente ? 'aggiorna' : 'nuovo'} ${testo(v.nome, 60) || v.id}`, deadline);
  return S.json(200, cors, { nota: percorso, fotoNome, fotoSalvata });
}

const DASHBOARD = `# ALBA · Dashboard

> Serve il plugin **Dataview**. Le note arrivano da sole dal sito; stato, link e
> prezzo pubblicato li puoi cambiare qui, il sito non li sovrascrive.

## In vendita
\`\`\`dataview
TABLE marca, taglia, prezzo_stimato AS "Stima €", prezzo_pubblicato AS "Pubblicato €", link_vinted AS "Link"
FROM "${CARTELLA}/Capi"
WHERE stato = "in vendita" OR stato = "annuncio"
SORT aggiornato DESC
\`\`\`

## Bozze
\`\`\`dataview
LIST FROM "${CARTELLA}/Capi" WHERE stato = "bozza" SORT creato DESC
\`\`\`

## Venduti
\`\`\`dataview
TABLE marca, prezzo_stimato AS "Stima €", prezzo_venduto AS "Venduto €", round((prezzo_venduto - prezzo_stimato) / prezzo_stimato * 100) + "%" AS "Scarto", giorni_vendita AS "Giorni", data_vendita AS "Il"
FROM "${CARTELLA}/Capi"
WHERE stato = "venduto"
SORT data_vendita DESC
\`\`\`

## Incasso per mese
\`\`\`dataview
TABLE WITHOUT ID mese AS "Mese", length(rows) AS "Capi", sum(rows.prezzo_venduto) AS "Incasso €"
FROM "${CARTELLA}/Capi"
WHERE stato = "venduto" AND data_vendita
GROUP BY substring(string(data_vendita), 0, 7) AS mese
SORT mese DESC
\`\`\`

## Per marca
\`\`\`dataview
TABLE WITHOUT ID marca AS "Marca", length(rows) AS "Capi", length(filter(rows, (r) => r.stato = "venduto")) AS "Venduti", round(average(filter(rows.prezzo_venduto, (p) => p))) AS "Media venduto €"
FROM "${CARTELLA}/Capi"
GROUP BY marca
SORT length(rows) DESC
\`\`\`
`;

const MODELLO = `---
id:
nome: ""
marca: ""
taglia: ""
condizione: ""
stato: "bozza"
prezzo_stimato:
prezzo_min:
prezzo_max:
link_vinted: ""
prezzo_pubblicato:
data_pubblicazione: ""
prezzo_venduto:
giorni_vendita:
data_vendita: ""
tags: ["alba"]
---

${INIZIO}
# Capo aggiunto a mano
${FINE}

## Note mie

`;

async function prepara(cors, deadline) {
  const fatti = [];
  for (const [nome, contenuto] of [['Dashboard.md', DASHBOARD], ['Modello capo.md', MODELLO]]) {
    const p = `${CARTELLA}/${nome}`;
    if (await leggi(p, deadline)) continue;
    await scrivi(p, Buffer.from(contenuto, 'utf8').toString('base64'), null, `ALBA: ${nome}`, deadline);
    fatti.push(nome);
  }
  return S.json(200, cors, { creati: fatti });
}

exports._interni = { componiNota, leggiCampi, nomeFile, percorsoValido };
