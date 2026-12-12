const S = require('./lib/shared');

// Le chiavi NON stanno nel codice.
// Su Netlify: Site settings > Environment variables.
//   GROQ_API_KEY   - obbligatoria (accettata anche col vecchio nome GROQ_KEY)
//   GEMINI_API_KEY - opzionale. Se c'e', le foto le guarda Gemini invece di
//                    Groq: legge molto meglio il testo piccolo di un'etichetta,
//                    che e' da dove arrivano marca, composizione e taglia.
const GROQ_KEY = S.GROQ_KEY;
const GEMINI_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_KEY;

// Il proprio Ollama, se c'e': un PC di casa raggiunto da un tunnel HTTPS
// (Cloudflare Tunnel), oppure Ollama Cloud. Si prova per primo, e se non
// risponde - PC spento, tunnel giu', modello lento - si passa a Gemini/Groq
// come prima. E' la function a chiamarlo, non la pagina: cosi' funziona anche
// dal telefono fuori casa, e la CSP resta com'e'.
const OLLAMA = configOllama(process.env.OLLAMA_URL);

const MAX_BODY = 6 * 1024 * 1024;   // 6MB, limite Netlify
const MAX_PROMPT = 8000;            // caratteri
const MAX_IMAGES = 4;

// Il budget di tempo per tutta la richiesta, tentativi di ripiego inclusi. Lo
// decide la piattaforma (vedi S.TEMPO_MASSIMO): 9s dentro i 10 che Netlify
// concede, 22 su Vercel dove il tetto lo scriviamo noi in vercel.json.
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || S.TEMPO_MASSIMO);

// Punto di partenza, non una certezza: i provider ritirano i modelli senza
// preavviso. Se non esistono piu', la function chiede il catalogo e ripiega
// da sola. Le env var, se impostate, hanno la precedenza.
const MODEL_TEXT = process.env.GROQ_MODEL_TEXT || 'openai/gpt-oss-120b';
// llama-4-scout, che stava qui, Groq l'ha spento il 17 luglio 2026 (e maverick
// ancora prima). Il ripiego ora lo riconosce e cambia modello da solo, ma
// partire da un modello morto costa comunque un giro: e con 3.6MB di foto da
// caricare due volte, dentro i 9s di budget, quel giro puo' essere la
// differenza fra una risposta e un timeout. Il default va tenuto vivo anche
// se il ripiego esiste.
const MODEL_VISION = process.env.GROQ_MODEL_VISION || 'qwen/qwen3.6-27b';
const GEMINI_MODEL = process.env.GEMINI_MODEL || '';

// Ordine di gradimento, applicato a quello che il provider dichiara
// disponibile. Sono preferenze, non certezze: il pool da ordinare arriva dal
// catalogo dell'account, quindi un nome che qui e' rimasto indietro non fa
// danno - semplicemente non trovera' niente da ordinare. Ma tenerli aggiornati
// fa trovare prima quello giusto, e ogni tentativo in meno e' un secondo in
// piu' dentro il budget.
const MODEL_PREFERENCES = {
  image: [/qwen3\.\d/i, /qwen/i, /llama-4/i, /vision|multimodal/i],
  text: [/^openai\/gpt-oss/i, /llama-3\.3-70b/i, /llama-3/i]
};

// Quanto ci si ricorda che un modello era pieno. Il 503 di Gemini e' quasi
// sempre passeggero - e' la capacita' del piano gratuito, non un guasto - ma
// finche' dura ripartire ogni volta dal modello piu' nuovo costa un tentativo
// lungo per niente: con le foto da ricaricare, quel tentativo e' il grosso del
// budget. Quattro minuti sono abbastanza da non ripetere l'errore a ogni foto
// e abbastanza pochi da non restare indietro di una generazione per un blip.
const PIENO_TTL_MS = 4 * 60 * 1000;

const POSITIVE_TTL_MS = 30 * 60 * 1000;  // "questo modello funziona"
const NEGATIVE_TTL_MS = 5 * 60 * 1000;   // "nessun modello funziona"
const CATALOG_TTL_MS = 10 * 60 * 1000;   // elenco modelli dell'account

// Quanti modelli provare al massimo. Un modello sbagliato viene rifiutato in
// poche centinaia di ms, quindi possiamo permetterci di provarne diversi;
// e' il budget di tempo a fermarci davvero (vedi la deadline unica).
const MAX_MODEL_ATTEMPTS = 8;
// Sotto questo margine non ha senso iniziare un altro tentativo: non farebbe
// in tempo a rispondere prima che Netlify chiuda la function.
const MIN_ATTEMPT_MS = 1200;

// Un modello che funziona lo teniamo a lungo, un "non ce n'e' nessuno" poco:
// il secondo e' molto piu' spesso una condizione temporanea.
function resolvedModel(key) {
  const hit = S.cachePeek(key);
  if (!hit) return undefined;
  return S.cacheGet(key, hit.value === false ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS);
}

exports.handler = async (event) => {
  const g = S.checkRequest(event, { metodi: ['GET', 'POST'], richiediToken: event.httpMethod === 'POST' });
  if (g.risposta) return g.risposta;
  const cors = g.cors;

  if (!GROQ_KEY && !GEMINI_KEY) {
    return S.json(500, cors, { error: 'Nessuna chiave AI configurata sul server (GROQ_API_KEY o GEMINI_API_KEY)' });
  }

  // GET = "dammi un token per le prossime richieste".
  if (event.httpMethod === 'GET') {
    // Il codice di accesso si chiede una volta, qui: le POST che seguono
    // portano il token e non hanno bisogno di riportarselo dietro.
    const chiuso = await S.controllaPin(event.headers, cors);
    if (chiuso) return chiuso;
    return S.json(200, cors, { token: S.issueToken(g.ip), expiresIn: S.SESSION_TTL_MS });
  }

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : (event.body || '');
  if (Buffer.byteLength(rawBody) > MAX_BODY) {
    return S.json(413, cors, { error: 'Immagini troppo pesanti', pesante: 'byte' });
  }

  // Una sola deadline per tutta la richiesta, tentativi di fallback inclusi.
  const deadline = Date.now() + TIMEOUT_MS;

  try {
    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return S.json(400, cors, { error: 'Richiesta non valida' });
    }

    const { type, prompt } = body;

    if (typeof prompt !== 'string' || !prompt.trim()) {
      return S.json(400, cors, { error: 'Prompt mancante' });
    }
    if (prompt.length > MAX_PROMPT) {
      return S.json(400, cors, { error: 'Prompt troppo lungo' });
    }

    // Accetta sia il formato nuovo (images: [...]) sia quello vecchio (imageBase64)
    let images = Array.isArray(body.images) ? body.images : [];
    if (!images.length && body.imageBase64) {
      images = [{ base64: body.imageBase64, mime: body.imageMime }];
    }
    images = images.slice(0, MAX_IMAGES)
      .filter(img => img && typeof img.base64 === 'string' && img.base64)
      .map(img => ({ base64: img.base64, mime: img.mime === 'image/png' ? 'image/png' : 'image/jpeg' }));

    const kind = type === 'image' ? 'image' : 'text';
    if (kind === 'image' && !images.length) {
      return S.json(400, cors, { error: 'Nessuna immagine valida ricevuta' });
    }

    const richiesta = {
      prompt,
      images: kind === 'image' ? images : [],
      temperature: kind === 'image' ? 0.2 : (body.creative ? 0.85 : 0.6),
      // Il JSON dell'analisi foto ha molti campi con testo libero: a 1024
      // token rischiava di troncarsi a meta' e diventare impossibile da
      // interpretare, il che si vede come "analisi imprecisa". E i modelli
      // con visione rimasti su Groq sono modelli che ragionano ad alta voce:
      // il ragionamento si mangia una fetta del budget PRIMA di arrivare al
      // JSON, quindi 2048 rischiava di far finire i token a meta' risposta.
      maxTokens: kind === 'image' ? 3072 : 1024,
      json: body.json === true
    };

    // Gemini guarda le foto meglio di quello che offre Groq, quindi quando la
    // chiave c'e' le immagini vanno li'. Il testo resta su Groq, che e' piu'
    // veloce e ha limiti piu' larghi: cosi' non bruciamo la quota gratuita di
    // Gemini con le stime di prezzo.
    const usaGemini = GEMINI_KEY && (kind === 'image' || !GROQ_KEY);

    // Prima il proprio Ollama, dentro una fetta sua: il resto del budget e'
    // del ripiego, che non deve mai restare a secco perche' il PC e' lento.
    let notaOllama = '';
    if (OLLAMA) {
      const fetta = Math.min(OLLAMA.massimo, Math.round(TIMEOUT_MS * OLLAMA.quota));
      const tuo = await tentaOllama(richiesta, kind, Math.min(deadline, Date.now() + fetta));
      if (tuo.ok) return S.json(200, cors, { text: tuo.text, model: tuo.model, provider: 'ollama' });
      notaOllama = tuo.motivo;
      console.error(`Ollama non utilizzabile (${tuo.motivo}), ripiego sui modelli del sito`);
    }

    // Il ripiego su Groq funziona, ma finora era muto: chi guardava vedeva
    // solo "groq" e non poteva distinguere "la chiave Gemini non c'e'" da
    // "Gemini ha risposto male". Due cose con rimedi opposti - metterla, o
    // aspettare che la quota si ricarichi - e nessun modo di sapere quale.
    // Il motivo lo scriviamo, e sono parole nostre: i motivi che tentaGemini
    // restituisce non contengono niente del provider.
    // Una fetta del budget resta a Groq, e Gemini non la puo' toccare. Senza
    // questa riserva il ripiego era una promessa che si mantiene solo quando
    // avanza tempo: sul sito vero un Gemini sovraccarico si mangiava tutti i
    // secondi provando modelli, e chi analizzava un capo si prendeva l'errore
    // di Gemini invece della risposta di Groq che era li' a portata. Con piu'
    // budget il guasto sarebbe solo arrivato piu' tardi.
    const riserva = (usaGemini && GROQ_KEY) ? Math.min(8000, Math.round(TIMEOUT_MS * 0.35)) : 0;

    let esito, notaGemini = '';
    if (usaGemini) {
      // Quando la fetta di Gemini finisce con un tentativo ancora in volo, la
      // deadline arriva come ECCEZIONE: unTentativoGemini rilancia AI_TIMEOUT.
      // Era giusto finche' quella deadline era una sola, la vera - non restava
      // niente da fare. Da quando ne esiste una piu' corta apposta per lasciare
      // spazio al ripiego non lo e' piu': l'eccezione scavalcava il ripiego e
      // arrivava al catch qui sotto, che risponde "L'AI ci ha messo troppo" con
      // la riserva di Groq ancora intera. E' il 504 che si leggeva nei log del
      // sito, con sopra un "Gemini 503 ... provo il prossimo" e nessuna riga di
      // Groq. Qui il tempo di Gemini che finisce torna a essere quello che e':
      // un motivo per ripiegare, come tutti gli altri.
      esito = await tentaGemini(richiesta, kind, deadline - riserva).catch(e => {
        if (riserva && e && e.code === 'AI_TIMEOUT')
          return { ok: false, motivo: 'non ha risposto in tempo', error: messaggioGemini('lento', kind) };
        throw e;
      });
      // Quota giornaliera finita o modello sparito: se abbiamo anche Groq e
      // resta tempo, meglio una risposta di Groq che un errore.
      if (!esito.ok) {
        notaGemini = esito.motivo || 'motivo ignoto';
        if (GROQ_KEY && deadline - Date.now() >= MIN_ATTEMPT_MS) {
          console.error(`Gemini non utilizzabile (${esito.motivo}), ripiego su Groq`);
          esito = await tentaGroq(richiesta, kind, deadline);
        }
      }
    } else {
      if (kind === 'image' && !GEMINI_KEY) notaGemini = 'chiave non configurata';
      esito = await tentaGroq(richiesta, kind, deadline);
    }

    if (!esito.ok) {
      const corpo = { error: esito.error };
      if (notaOllama) corpo.ollama = notaOllama;
      if (esito.pesante) corpo.pesante = esito.pesante;
      if (esito.dettaglio) corpo.dettaglio = esito.dettaglio;
      return S.json(esito.status || 502, cors, corpo);
    }

    // Rimandiamo anche chi ha risposto: serve a capire da cosa dipende la
    // qualita' dell'analisi e quale modello conviene fissare a mano. E se
    // Gemini era la scelta giusta ma non e' stato usato, il perche'.
    const risposta = { text: esito.text, model: esito.model, provider: esito.provider };
    if (notaGemini && esito.provider !== 'gemini') risposta.gemini = notaGemini;
    if (notaOllama) risposta.ollama = notaOllama;
    return S.json(200, cors, risposta);

  } catch (e) {
    console.error('claude fn error:', e);
    if (e && e.code === 'AI_TIMEOUT') {
      return S.json(504, cors, { error: 'L\'AI ci ha messo troppo. Riprova.' });
    }
    // Non rimandiamo mai stack o dettagli interni al client
    return S.json(500, cors, { error: 'Errore interno del server' });
  }
};

/* ============================ OLLAMA ============================ */

// Quale modello usare lo decide quello che hai installato: si chiede a Ollama
// l'elenco (/api/tags) e si prende il primo che compare in quest'ordine. Uno
// solo per foto e testo: su un PC di casa cambiare modello vuol dire toglierne
// uno dalla memoria e caricarne un altro, e sono secondi che la fetta non ha.
// Le env var scavalcano la scelta.
const OLLAMA_FISSI = {
  image: process.env.OLLAMA_MODEL_VISION || process.env.OLLAMA_MODEL || '',
  text: process.env.OLLAMA_MODEL_TEXT || process.env.OLLAMA_MODEL || ''
};
const OLLAMA_PREFERITI = [/qwen3[.\d]*-vl/i, /gemma-?4/i, /qwen[\d.]*-?vl/i, /gemma-?3/i, /mimo/i, /llava|minicpm-v|moondream|vision|-vl\b/i];
const OLLAMA_DEFAULT = 'qwen3-vl:8b';
const OLLAMA_TAGS_TTL_MS = 10 * 60 * 1000;

function sceltaOllama(installati, kind) {
  for (const p of OLLAMA_PREFERITI) {
    const trovato = installati.find(n => p.test(n));
    if (trovato) return trovato;
  }
  // Senza un modello con visione le foto non si possono fare; il testo si',
  // con qualunque modello ci sia.
  if (kind === 'text' && installati.length) return installati[0];
  return '';
}

async function modelloOllama(kind, deadline) {
  if (OLLAMA_FISSI[kind]) return OLLAMA_FISSI[kind];
  let installati = S.cacheGet('ollama:tags', OLLAMA_TAGS_TTL_MS);
  if (!installati) {
    const res = await richiestaHttp({
      hostname: OLLAMA.hostname, port: OLLAMA.port, path: `${OLLAMA.base}/api/tags`,
      method: 'GET', headers: OLLAMA.headers
    }, null, Math.min(deadline, Date.now() + 2500));
    if (res.status !== 200) return { status: res.status, body: res.body };
    try { installati = (JSON.parse(res.body).models || []).map(m => m.name || m.model).filter(Boolean); }
    catch { installati = []; }
    if (installati.length) S.cacheSet('ollama:tags', installati);
  }
  return sceltaOllama(installati, kind);
}

// PC spento o tunnel giu': ce lo si ricorda per un po', o ogni foto pagherebbe
// di nuovo l'attesa prima di arrivare al ripiego.
const OLLAMA_SPENTO_TTL_MS = 2 * 60 * 1000;

function configOllama(url) {
  if (!url) return null;
  let u;
  try { u = new URL(url); } catch { console.error('OLLAMA_URL non e\' un indirizzo valido'); return null; }
  // Solo HTTPS: la chiamata attraversa internet, e in chiaro porterebbe foto
  // e token a chiunque stia in mezzo. Il tunnel l'HTTPS lo da' gratis.
  if (u.protocol !== 'https:') { console.error('OLLAMA_URL deve essere https:// (usa un tunnel)'); return null; }
  const headers = { 'Content-Type': 'application/json' };
  // Ollama Cloud vuole la chiave come Bearer; un Ollama di casa dietro
  // Cloudflare Access vuole il token di servizio. Ollama da solo non ha
  // nessuna serratura: senza una delle due, chi trova l'indirizzo usa il PC.
  if (process.env.OLLAMA_API_KEY) headers.Authorization = `Bearer ${process.env.OLLAMA_API_KEY}`;
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    headers['CF-Access-Client-Id'] = process.env.CF_ACCESS_CLIENT_ID;
    headers['CF-Access-Client-Secret'] = process.env.CF_ACCESS_CLIENT_SECRET;
  }
  return {
    hostname: u.hostname,
    port: u.port || undefined,
    base: u.pathname.replace(/\/+$/, ''),
    headers,
    quota: Math.min(0.8, Math.max(0.1, Number(process.env.OLLAMA_QUOTA) || 0.55)),
    massimo: Number(process.env.OLLAMA_TIMEOUT_MS) || 15000
  };
}

function corpoOllama(richiesta, modello, conThink) {
  const msg = { role: 'user', content: richiesta.prompt };
  if (richiesta.images.length) msg.images = richiesta.images.map(i => i.base64);
  const out = {
    model: modello,
    messages: [msg],
    stream: false,
    options: { temperature: richiesta.temperature, num_predict: richiesta.maxTokens },
    // Resta in memoria piu' dei 5 minuti di default: fra una foto e l'annuncio
    // passa tempo, e ricaricarlo costa piu' della risposta.
    keep_alive: '30m'
  };
  // Qui il JSON e' garantito anche con le foto, come su Gemini.
  if (richiesta.json) out.format = 'json';
  // Il ragionamento ad alta voce si mangia la fetta: spento.
  if (conThink) out.think = false;
  return out;
}

function chiamataOllama(richiesta, modello, deadline, conThink = true) {
  return richiestaHttp({
    hostname: OLLAMA.hostname,
    port: OLLAMA.port,
    path: `${OLLAMA.base}/api/chat`,
    method: 'POST',
    headers: OLLAMA.headers
  }, JSON.stringify(corpoOllama(richiesta, modello, conThink)), deadline);
}

// Non lancia mai: qualunque cosa vada storta e' solo un motivo per ripiegare.
async function tentaOllama(richiesta, kind, deadline) {
  if (S.cacheGet('ollama:spento', OLLAMA_SPENTO_TTL_MS)) return { ok: false, motivo: 'non raggiungibile (in cache)' };
  const spento = motivo => { S.cacheSet('ollama:spento', true); return { ok: false, motivo }; };
  let res, modello;
  try {
    modello = await modelloOllama(kind, deadline);
    // L'elenco non e' arrivato: la risposta di /api/tags passa dagli stessi
    // controlli di quella vera, qui sotto.
    if (typeof modello === 'object') { res = modello; modello = '?'; }
    else if (!modello) {
      console.error(`Ollama: nessun modello con visione installato (ollama pull ${OLLAMA_DEFAULT})`);
      return { ok: false, motivo: 'nessun modello con visione installato' };
    }
    if (!res) res = await chiamataOllama(richiesta, modello, deadline);
    // Un modello che non sa ragionare puo' rifiutare il campo think.
    if (modello !== '?' && res.status === 400 && /think/i.test(res.body || '') && deadline - Date.now() >= MIN_ATTEMPT_MS) {
      res = await chiamataOllama(richiesta, modello, deadline, false);
    }
  } catch (e) {
    // Lento non e' spento: il PC risponde, e' solo il modello che pensa. Non
    // lo si chiude fuori, ma intanto si ripiega.
    if (e && e.code === 'AI_TIMEOUT') return { ok: false, motivo: 'non ha risposto in tempo' };
    return spento('non raggiungibile');
  }
  // 502/530/1033: e' Cloudflare che dice "il tunnel c'e', il PC no".
  if (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 530) return spento(`HTTP ${res.status}: PC o tunnel giu'`);
  if (res.status === 401 || res.status === 403) {
    console.error(`Ollama ${res.status}: credenziali (OLLAMA_API_KEY / CF_ACCESS_*) rifiutate`);
    return spento('credenziali rifiutate');
  }
  if (res.status === 404 && /model/i.test(res.body || '')) {
    console.error(`Ollama: modello ${modello} non installato (ollama pull ${modello})`);
    S.cacheSet('ollama:tags', null);
    return { ok: false, motivo: `modello ${modello} non installato` };
  }
  if (res.status >= 400) {
    console.error(`Ollama ${res.status} su ${modello}: ${(res.body || '').slice(0, 300)}`);
    return { ok: false, motivo: `HTTP ${res.status}` };
  }
  let data;
  try { data = JSON.parse(res.body); } catch { return { ok: false, motivo: 'risposta non JSON' }; }
  const text = data && data.message && typeof data.message.content === 'string' ? data.message.content.trim() : '';
  if (!text) return { ok: false, motivo: 'risposta vuota' };
  return { ok: true, text, model: modello };
}

/* ============================ GEMINI ============================ */

const GEMINI_HOST = 'generativelanguage.googleapis.com';

// I nomi dei modelli Gemini cambiano spesso (2.5, 3.5, 3.7 flash...), e per
// questo il catalogo resta: chiediamolo, e prendiamo il flash piu' recente che
// sappia fare generateContent. GEMINI_MODEL scavalca tutto.
//
// Ma chiederlo PRIMA di ogni analisi costava caro. La cache del catalogo vive
// in memoria e muore col deploy, quindi ogni istanza fredda pagava un giro a
// Google - fino a 4s dei 9 di budget - prima di mandare un solo byte delle
// foto. La stessa richiesta che a caldo aveva 8.7s per rispondere, a freddo ne
// aveva 5, e il sintomo era "L'AI ci ha messo troppo. Riprova." subito dopo un
// deploy. Groq questo problema non l'ha mai avuto: parte da un default e chiede
// il catalogo solo se quel modello non va. Ora fanno la stessa cosa.
//
// Il rimedio non e' smettere di chiedere il catalogo: e' smettere di
// aspettarlo senza un tetto. La lista di Google normalmente arriva in poche
// centinaia di ms, e i 4s erano il caso peggiore travestito da caso normale.
// Con un tetto basso il catalogo continua a decidere quasi sempre - quindi la
// regola "prendi il flash piu' recente" resta viva - e quando non ce la fa si
// riparte da un nome noto invece di rispondere "nessun modello", che e' un
// errore dove bastava un tentativo.
const CATALOG_WAIT_MS = 1200;
const MODEL_GEMINI = 'gemini-3.8-flash';

const NON_TESTUALI = /embedding|aqa|imagen|veo|tts|native-audio|live-|image-generation/i;

function punteggioGemini(name) {
  const versione = (name.match(/gemini-(\d+(?:\.\d+)?)/i) || [])[1];
  let p = versione ? Number(versione) * 100 : 0;
  // Flash: veloce e con limiti gratuiti piu' generosi. Pro: piu' bravo ma
  // molto piu' lento, e i 10s di Netlify non lo perdonano.
  if (/flash/i.test(name)) p += 50;
  if (/pro/i.test(name)) p += 20;
  // Il lite va in fondo: e' proprio sul testo piccolo di un'etichetta che
  // perde, ed e' l'unica cosa per cui siamo qui. Penalita' abbastanza grossa
  // da non pareggiare mai con un pro o un preview della stessa generazione.
  if (/lite/i.test(name)) p -= 80;
  if (/preview|exp/i.test(name)) p -= 10;
  return p;
}

function listaGemini(deadline) {
  const cached = S.cacheGet('gemini:catalog', CATALOG_TTL_MS);
  if (cached) return Promise.resolve(cached);

  const budget = Math.min(CATALOG_WAIT_MS, deadline - Date.now());
  if (budget < 500) return Promise.resolve([]);

  return richiestaHttp({
    hostname: GEMINI_HOST,
    path: '/v1beta/models?pageSize=200',
    method: 'GET',
    headers: { 'x-goog-api-key': GEMINI_KEY }
  }, null, Date.now() + budget).then(res => {
    let lista = [];
    try {
      const parsed = JSON.parse(res.body);
      lista = (parsed.models || [])
        .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map(m => String(m.name || '').replace(/^models\//, ''))
        .filter(id => id && !NON_TESTUALI.test(id))
        .sort((a, b) => punteggioGemini(b) - punteggioGemini(a));
    } catch {
      lista = [];
    }
    if (lista.length) S.cacheSet('gemini:catalog', lista);
    return lista;
  }).catch(() => []);
}

// Il formato di Gemini non e' quello di OpenAI: contents/parts invece di
// messages, e le immagini vanno in inline_data gia' decodificate dal data URL.
function corpoGemini(richiesta) {
  const parts = [{ text: richiesta.prompt }];
  for (const img of richiesta.images) {
    parts.push({ inline_data: { mime_type: img.mime, data: img.base64 } });
  }
  const generationConfig = {
    temperature: richiesta.temperature,
    maxOutputTokens: richiesta.maxTokens
  };
  // Qui sta un guadagno che con Groq non avevamo: Gemini garantisce il JSON
  // anche sulle richieste con immagini, quindi l'analisi foto smette di
  // dipendere dal parsing tollerante lato client.
  if (richiesta.json) generationConfig.responseMimeType = 'application/json';
  return { contents: [{ role: 'user', parts }], generationConfig };
}

function testoGemini(data) {
  const cand = data && data.candidates && data.candidates[0];
  if (!cand) return null;
  const parts = (cand.content && cand.content.parts) || [];
  const testo = parts.map(p => p.text || '').join('').trim();
  return testo || null;
}

// Un tentativo solo, su un modello solo. Torna null quando quel modello non
// esiste piu' e ha senso passare al prossimo; in ogni altro caso torna l'esito
// definitivo, che sia una risposta o un errore su cui cambiare modello non
// aiuterebbe.
async function unTentativoGemini(richiesta, modello, kind, deadline) {
  const res = await richiestaHttp({
    hostname: GEMINI_HOST,
    path: `/v1beta/models/${encodeURIComponent(modello)}:generateContent`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY }
  }, JSON.stringify(corpoGemini(richiesta)), deadline).catch(e => {
    if (e && e.code === 'AI_TIMEOUT') throw e;
    return { status: 0, body: String(e && e.message || e) };
  });

  // Modello inesistente o ritirato: si prova il prossimo. Vale anche qui la
  // lezione di Groq - il ritiro non arriva sempre come 404.
  if (res.status === 404 || modelloSparito(res)) return null;
  // Pieno, non rotto: il prossimo del catalogo probabilmente risponde.
  if (sovraccarico(res)) {
    console.error(`Gemini ${res.status} su ${modello}: sovraccarico, provo il prossimo`);
    return { pieno: true };
  }
  if (res.status === 429) {
    return { ok: false, motivo: 'quota giornaliera esaurita', error: messaggioGemini('quota', kind) };
  }
  if (res.status >= 400 || res.status === 0) {
    console.error(`Gemini ${res.status} su ${modello}: ${(res.body || '').slice(0, 300)}`);
    return { ok: false, motivo: `HTTP ${res.status}`, error: messaggioGemini('altro', kind) };
  }

  let data;
  try { data = JSON.parse(res.body); }
  catch { return { ok: false, motivo: 'risposta non JSON', error: messaggioGemini('altro', kind) }; }
  const text = testoGemini(data);
  if (!text) {
    // Succede quando il filtro di sicurezza blocca la risposta: e' un caso
    // reale su foto di persone, e cambiare modello non lo risolve.
    const stop = data.candidates && data.candidates[0] && data.candidates[0].finishReason;
    console.error(`Gemini ha risposto vuoto su ${modello} (finishReason: ${stop})`);
    return { ok: false, motivo: `risposta vuota (${stop || 'ignoto'})`, error: messaggioGemini('vuota', kind) };
  }
  return { ok: true, text, model: modello, provider: 'gemini' };
}

function segnaPieno(modello) {
  S.cacheSet(`gemini:pieno:${modello}`, true);
}
function ancoraPieno(modello) {
  return S.cacheGet(`gemini:pieno:${modello}`, PIENO_TTL_MS) === true;
}

async function tentaGemini(richiesta, kind, deadline) {
  const cacheKey = `gemini:model:${kind}`;
  const noto = resolvedModel(cacheKey);
  if (noto === false) {
    return { ok: false, motivo: 'nessun modello (in cache)', error: messaggioNessunModello(kind) };
  }

  const provati = [];
  let pieni = false;
  // memorizza dice se il nome che ha funzionato vale la pena ricordarlo. Sta
  // qui e non dentro il tentativo perche' e' una proprieta' di DOVE viene il
  // nome, non di come e' andata la chiamata: il tentativo non ha modo di
  // saperlo, e passarglielo lo obbligava a portarsi dietro un flag e la chiave
  // di cache che non usava per altro.
  const prova = async (lista, memorizza = true, ignoraPieni = false) => {
    for (const modello of lista) {
      if (!modello || provati.includes(modello)) continue;
      if (provati.length >= MAX_MODEL_ATTEMPTS) break;
      if (deadline - Date.now() < MIN_ATTEMPT_MS) break;
      // Era pieno pochi minuti fa: si salta senza chiedere. Conta come "pieno"
      // anche adesso, perche' e' esattamente quello che diremmo dopo averlo
      // chiesto - solo senza spenderci un tentativo.
      if (!ignoraPieni && ancoraPieno(modello)) { pieni = true; continue; }
      provati.push(modello);
      const esito = await unTentativoGemini(richiesta, modello, kind, deadline);
      // Pieno: non e' un esito, e' un "prova il prossimo" che pero' va
      // ricordato, perche' cambia cosa diremo se finiscono tutti.
      if (esito && esito.pieno) { segnaPieno(modello); pieni = true; continue; }
      if (esito) {
        if (esito.ok && memorizza) S.cacheSet(cacheKey, modello);
        return esito;
      }
    }
    return null;
  };

  // Prima quello che sappiamo gia' senza chiedere niente a nessuno: su
  // un'istanza calda il catalogo non si tocca proprio.
  let esito = await prova([GEMINI_MODEL, noto]);
  // Poi il catalogo, che resta chi sceglie: ma con un tetto sull'attesa, non
  // con mezzo budget in mano.
  if (!esito) esito = await prova(await listaGemini(deadline));
  // E se il catalogo tace - Google oltre il tetto, o una lista vuota - si prova
  // comunque il nome noto: meglio un tentativo che un errore. Ma non si
  // memorizza, o resteremmo su un nome cablato per mezz'ora anche quando il
  // catalogo, un secondo dopo, risponderebbe subito.
  if (!esito) esito = await prova([MODEL_GEMINI], false);

  // Se il ricordo li ha saltati TUTTI - cioe' non abbiamo nemmeno provato - si
  // prova lo stesso, ignorandolo. Quel ricordo serve a non sprecare un
  // tentativo quando c'e' un'alternativa, non a tenere Gemini chiuso fuori per
  // quattro minuti: la capacita' del piano gratuito torna quando torna, e
  // l'unico modo di saperlo e' chiedere.
  if (!esito && !provati.length && pieni) {
    esito = await prova([GEMINI_MODEL, noto, ...(await listaGemini(deadline)), MODEL_GEMINI], true, true);
  }
  if (esito) return esito;

  // Se erano pieni, non si scrive in cache che non esiste nessun modello: fra
  // cinque minuti sara' falso, e intanto ogni richiesta si prenderebbe quella
  // bugia senza nemmeno provare. Un sovraccarico dura quanto dura.
  if (provati.length && !pieni) S.cacheSet(cacheKey, false);
  console.error(`Nessun modello Gemini utilizzabile per "${kind}"${pieni ? ' (erano tutti sovraccarichi)' : ''}. Provati: ${provati.join(', ') || 'nessuno'}`);
  return pieni
    ? { ok: false, motivo: 'tutti i modelli sovraccarichi', error: messaggioGemini('pieno', kind) }
    : { ok: false, motivo: 'nessun modello utilizzabile', error: messaggioNessunModello(kind) };
}

/* ============================= GROQ ============================= */

const GROQ_HOST = 'api.groq.com';

// I modelli che ragionano ad alta voce si mangiano il budget di token PRIMA
// di arrivare alla risposta: con due foto il blocco <think> non si chiudeva
// nemmeno, e il JSON non usciva mai. Con una foto sola ci stava - ed e'
// esattamente il sintomo che si vedeva sul sito.
//
// Su Groq il ragionamento si spegne, ma il parametro e' specifico per
// famiglia e sbagliarlo costa un 400:
//   qwen3   -> reasoning_effort 'none' lo spegne davvero
//   gpt-oss -> accetta solo low|medium|high, 'none' e' un 400
//   altri   -> non si manda niente, l'unica cosa sempre sicura
//
// Di gpt-oss sapevamo tutto questo e non gli mandavamo comunque niente, cioe'
// lo lasciavamo ragionare al suo default su OGNI chiamata di testo - il piano
// dell'agente, il raffinamento, la stima prezzo e soprattutto il rapporto
// finale, che e' la chiamata piu' esposta ai 9s della function. 'low' e' il
// minimo che accetta, e su un compito dove il ragionamento serve poco - leggere
// una lista di annunci e riassumerla - e' tempo tolto all'attesa, non qualita'
// tolta alla risposta.
//
// Se un giorno smettesse di accettarlo, la rete c'e' gia': un 400 che nomina
// reasoning_effort fa ripartire la richiesta senza.
// reasoning_format:'hidden' non servirebbe: nasconde il ragionamento ma il
// modello lo fa lo stesso, e i token se li prende comunque.
const QWEN3 = /qwen3/i;
const GPT_OSS = /gpt-oss/i;

function corpoGroq(richiesta, modello) {
  let content;
  if (richiesta.images.length) {
    content = [{ type: 'text', text: richiesta.prompt }];
    for (const img of richiesta.images) {
      content.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } });
    }
  } else {
    content = richiesta.prompt;
  }
  const out = {
    model: modello,
    messages: [{ role: 'user', content }],
    temperature: richiesta.temperature,
    max_tokens: richiesta.maxTokens
  };
  // JSON mode: solo per il testo. Sul multimodale di Groq non e' garantito,
  // li' ci affidiamo al parsing tollerante lato client.
  if (richiesta.json && !richiesta.images.length) out.response_format = { type: 'json_object' };
  if (!richiesta.senzaRagionamento) {
    if (QWEN3.test(modello)) out.reasoning_effort = 'none';
    else if (GPT_OSS.test(modello)) out.reasoning_effort = 'low';
  }
  return out;
}

function chiamataGroq(richiesta, modello, deadline) {
  return richiestaHttp({
    hostname: GROQ_HOST,
    path: '/openai/v1/chat/completions',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_KEY}` }
  }, JSON.stringify(corpoGroq(richiesta, modello)), deadline);
}

async function tentaGroq(richiesta, kind, deadline) {
  const cacheKey = `groq:model:${kind}`;
  const noto = resolvedModel(cacheKey);

  // Se poco fa abbiamo scoperto che nessun modello va bene, non rifacciamo
  // tutto il giro di tentativi a ogni foto: rispondiamo subito. Passata la
  // scadenza della cache negativa, invece, si riprova da capo.
  if (noto === false) {
    return { ok: false, status: 502, error: messaggioNessunModello(kind), motivo: 'nessun modello (in cache)' };
  }

  let modello = noto || (kind === 'image' ? MODEL_VISION : MODEL_TEXT);
  let res = await chiamataGroq(richiesta, modello, deadline);

  // Il catalogo di Groq non dice quali modelli accettano immagini, e i nomi
  // non bastano a indovinarlo. Se il modello e' stato ritirato o rifiuta le
  // foto, proviamo i candidati successivi finche' uno risponde davvero.
  if (serveUnAltroModello(res, kind)) {
    const provati = [modello];
    const candidati = await candidatiGroq(kind, provati, deadline);
    // Distinguiamo "provati tutti" da "finito il tempo": solo nel primo caso
    // possiamo concludere che non esiste un modello adatto.
    let esauriti = true;
    for (const candidato of candidati) {
      if (deadline - Date.now() < MIN_ATTEMPT_MS) { esauriti = false; break; }
      modello = candidato;
      provati.push(candidato);
      res = await chiamataGroq(richiesta, candidato, deadline);
      if (!serveUnAltroModello(res, kind)) {
        console.log(`Modello ${provati[0]} non utilizzabile, passo a ${candidato}`);
        S.cacheSet(cacheKey, candidato);
        break;
      }
    }
    if (serveUnAltroModello(res, kind)) {
      if (esauriti) S.cacheSet(cacheKey, false);
      // Il dettaglio (cosa abbiamo provato, cosa offre l'account) serve a chi
      // gestisce il sito e sta nei log: al client non diciamo com'e' fatto
      // dentro. Le env var sono GROQ_MODEL_TEXT / GROQ_MODEL_VISION.
      console.error(dettaglioNessunModello(kind, provati));
      return { ok: false, status: 502, error: messaggioNessunModello(kind), motivo: 'nessun modello utilizzabile' };
    }
  }

  // Se il modello non digerisce response_format, riprova una volta senza.
  if (richiesta.json && !richiesta.images.length && res.status >= 400
      && /response_format|json/i.test(res.body || '')
      && deadline - Date.now() >= MIN_ATTEMPT_MS) {
    res = await chiamataGroq(Object.assign({}, richiesta, { json: false }), modello, deadline);
  }

  // Stessa rete di sicurezza per reasoning_effort: e' un parametro che i
  // provider spostano da un modello all'altro, e non deve poter rompere
  // tutta l'analisi foto se un giorno questo modello smette di accettarlo.
  if (res.status >= 400 && /reasoning_effort|reasoning/i.test(res.body || '')
      && !richiesta.senzaRagionamento
      && deadline - Date.now() >= MIN_ATTEMPT_MS) {
    console.error(`reasoning_effort rifiutato da ${modello}, riprovo senza`);
    res = await chiamataGroq(Object.assign({}, richiesta, { senzaRagionamento: true }), modello, deadline);
  }

  // Il piano gratuito di Groq ha un tetto ai token in USCITA al minuto, e per
  // le foto ne chiediamo 3072: il rifiuto arriva prima ancora che il modello
  // guardi le immagini, e nel messaggio c'e' scritto quanti ne accetta. Si
  // riprova una volta chiedendone meno - una risposta piu' corta e' meglio di
  // nessuna risposta, ed e' esattamente il caso in cui il ripiego su Groq
  // serviva davvero: Gemini aveva finito la quota del giorno.
  const tetto = limiteTokenUscita(res);
  if (tetto && richiesta.maxTokens > tetto && deadline - Date.now() >= MIN_ATTEMPT_MS) {
    console.error(`Groq accetta al massimo ${tetto} token in uscita: riprovo chiedendone ${tetto}`);
    res = await chiamataGroq(Object.assign({}, richiesta, { maxTokens: tetto }), modello, deadline);
  }

  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    console.error(`Risposta non JSON da Groq (HTTP ${res.status}): ${(res.body || '').slice(0, 300)}`);
    return { ok: false, status: 502, error: 'Il servizio AI ha risposto in modo inatteso. Riprova.', motivo: 'risposta non JSON' };
  }

  if (res.status >= 400 || data.error) {
    const dettaglio = typeof data.error === 'string'
      ? data.error
      : (data.error && data.error.message) || `HTTP ${res.status}`;
    // Il testo di Groq puo' contenere id di organizzazione, nomi di modello e
    // dettagli di quota: resta nei log, al client va un messaggio nostro.
    console.error(`Groq ${res.status} su ${modello}: ${dettaglio}`);
    return {
      ok: false,
      status: statusPerIlClient(res.status),
      error: erroreLeggibile(res.status, dettaglio),
      // Il client su questo non deve leggere un messaggio: deve poterci
      // reagire, e la reazione giusta dipende da QUALE dei due rifiuti e'.
      pesante: pesaTroppo(res.status, dettaglio),
      dettaglio: redigi(dettaglio),
      motivo: `HTTP ${res.status}`
    };
  }

  const text = data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : null;
  if (!text) return { ok: false, status: 502, error: 'Il modello ha restituito una risposta vuota', motivo: 'risposta vuota' };

  return { ok: true, text, model: modello, provider: 'groq' };
}

// "Limit 1000, Requested 1039": quando il rifiuto e' per i token in uscita al
// minuto, Groq dice anche il tetto. Serve il numero, non il messaggio - e un
// margine sotto, perche' la stima la fa lui e la fa per eccesso.
function limiteTokenUscita(res) {
  if (!res || res.status !== 429) return 0;
  const testo = String(res.body || '');
  if (!/output tokens per minute|OTPM/i.test(testo)) return 0;
  const tetto = Number((testo.match(/Limit\s+(\d+)/i) || [])[1]);
  if (!Number.isFinite(tetto) || tetto < 320) return 0;
  return tetto - 100;
}

// Lo status del provider non va rimandato tale e quale: un 401 upstream
// (chiave nostra scaduta) davanti al client significherebbe "token di sessione
// non valido" e lo manderebbe a rinnovarlo per niente.
function statusPerIlClient(status) {
  if (status === 429) return 429;
  if (status === 408 || status === 504) return 504;
  return 502;
}

// Il limite di peso lo decide il provider, cambia col modello e non e' scritto
// da nessuna parte su cui si possa fare affidamento: qui si riconosce che il
// rifiuto E' per peso, e sara' il client a scendere di qualita' e riprovare.
function pesaTroppo(status, dettaglio) {
  if (status === 413) return 'byte';
  return status === 400 ? tipoDiRifiuto(dettaglio) : '';
}

// Il testo di Groq puo' contenere l'id dell'organizzazione e - in teoria -
// pezzi di chiave: quelli non escono di qui. Il resto invece serve, e serve
// a chi il sito ce l'ha: senza, ogni rifiuto nuovo del provider costa un
// giro di ipotesi. E' finito nel diario dello scanner, non nel messaggio
// grande, che resta nostro.
function redigi(dettaglio) {
  return String(dettaglio || '')
    .replace(/\b(?:sk|gsk|org)[-_][A-Za-z0-9]+/gi, '[omesso]')
    .replace(/\b[0-9a-f]{24,}\b/gi, '[omesso]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

// "Please try again in 46.68s": quando il rifiuto e' un limite al minuto - non
// una quota finita - il provider dice anche quanto manca. E' l'unica cosa che
// chi sta guardando lo schermo puo' davvero usare: "riprova fra qualche
// secondo" con 47 secondi davanti fa premere il bottone sei volte per niente.
function secondiDiAttesa(dettaglio) {
  const s = Number((String(dettaglio || '').match(/try again in\s+([\d.]+)\s*s/i) || [])[1]);
  if (!Number.isFinite(s) || s <= 0) return 0;
  return Math.min(600, Math.ceil(s));
}

function erroreLeggibile(status, dettaglio) {
  if (status === 429) {
    const attesa = secondiDiAttesa(dettaglio);
    // I limiti al minuto del piano gratuito si misurano sui token, e le foto
    // sono token: una sola analisi puo' riempire il minuto da sola. Dirlo per
    // quello che e' - un'attesa che finisce - vale piu' di un "riprova" secco.
    if (attesa) return `Il servizio AI ha finito i gettoni di questo minuto. Riprova fra ${attesa} second${attesa === 1 ? 'o' : 'i'}.`;
    return 'Troppe richieste, riprova tra qualche secondo.';
  }
  if (status === 401 || status === 403) return 'Il servizio AI ha rifiutato le credenziali del sito.';
  // Groq risponde 400, non 413, quando la richiesta supera i suoi 4MB: dire
  // "riprova" mandava a ripetere identica una richiesta che non poteva
  // passare. Qui si dice cosa fare davvero.
  const tipo = pesaTroppo(status, dettaglio);
  if (tipo === 'byte') return 'Le foto sono troppo pesanti per il modello. Sto riprovando piu\' leggero.';
  if (tipo === 'token') return 'Le foto sono troppe per questo modello. Sto riprovando con meno foto.';
  if (status === 400) return 'Il modello ha rifiutato la richiesta. Riprova.';
  return 'Servizio AI non disponibile al momento. Riprova tra poco.';
}

// Al client basta sapere che ora non si puo' fare e che vale la pena riprovare.
// I due percorsi tornavano forme diverse: tentaGroq riempiva esito.error,
// tentaGemini solo esito.motivo. Il chiamante non trovava un messaggio e
// cadeva sul ramo generico del 502 - "L'AI ci ha messo troppo" - che dice una
// cosa falsa. La cura non e' tradurre il motivo a valle con delle regex sulle
// nostre stesse stringhe (basta riscrivere un motivo e la traduzione si stacca
// in silenzio): e' che chi conosce la causa scriva subito tutte e due le cose.
// motivo resta la nota tecnica per il log e per notaGemini, error e' la frase
// che legge l'utente.
//
// Sono parole nostre e non del provider: il testo grezzo di Google non esce.
function messaggioGemini(caso, kind) {
  if (caso === 'quota') {
    return 'La quota giornaliera del servizio AI \u00e8 esaurita. Riprova domani, oppure configura una seconda chiave come riserva.';
  }
  // Il filtro di sicurezza scatta davvero sulle foto con delle persone, e
  // cambiare modello non lo aggira: l'unica mossa utile e' un'altra foto.
  if (caso === 'pieno') {
    return 'Il servizio AI \u00e8 sovraccarico in questo momento. Riprova fra un minuto: non \u00e8 un problema del sito.';
  }
  // Lento non e' rotto: e' lo stesso sovraccarico di 'pieno' visto da un'altra
  // parte - invece di rispondere "sono pieno" non risponde affatto. Il rimedio
  // per chi legge e' lo stesso, e questo messaggio si vede solo se anche il
  // ripiego non ce l'ha fatta.
  if (caso === 'lento') {
    return kind === 'image'
      ? 'L\'AI ci ha messo troppo a guardare le foto. Riprova fra un minuto.'
      : 'L\'AI ci ha messo troppo a rispondere. Riprova fra un minuto.';
  }
  if (caso === 'vuota') {
    return kind === 'image'
      ? 'L\'AI non ha voluto rispondere su questa foto. Prova con un\'altra immagine, magari senza persone inquadrate.'
      : 'L\'AI ha risposto a vuoto. Riprova.';
  }
  return kind === 'image'
    ? 'Analisi foto non disponibile in questo momento. Riprova tra qualche minuto.'
    : 'Servizio AI non disponibile in questo momento. Riprova tra qualche minuto.';
}

function messaggioNessunModello(kind) {
  return kind === 'image'
    ? 'Nessun modello disponibile per l\'analisi foto in questo momento. Riprova tra qualche minuto.'
    : 'Nessun modello di testo disponibile in questo momento. Riprova tra qualche minuto.';
}

// Questo invece finisce solo nei log della function.
function dettaglioNessunModello(kind, provati) {
  const tutti = S.cacheGet('groq:catalog', CATALOG_TTL_MS) || [];
  return `Nessun modello Groq utilizzabile per "${kind}". `
       + (provati.length ? `Provati: ${provati.join(', ')}. ` : '')
       + `Imposta ${kind === 'image' ? 'GROQ_MODEL_VISION' : 'GROQ_MODEL_TEXT'} `
       + `con uno di questi ${tutti.length} modelli: ${tutti.join(', ')}`;
}

// Groq risponde 404 con "does not exist or you do not have access to it"
// quando il modello e' stato ritirato dal catalogo.
// Un modello ritirato Groq lo annuncia con un 400, non con un 404:
//   model_decommissioned: 400 The model `X` has been decommissioned...
//   model_not_supported:  400 The requested model 'X' is not supported...
// Guardando solo il 404 - com'era prima - quel 400 non veniva riconosciuto,
// il giro dei candidati non partiva mai, e ogni analisi foto finiva con "Il
// modello ha rifiutato la richiesta. Riprova.", che invitava a ripetere una
// richiesta destinata a fallire identica finche' non si cambiava modello a
// mano. E' esattamente il caso per cui esiste tutto il meccanismo di
// ripiego: era il codice di stato a tenerlo spento.
const MODELLO_SPARITO = /does not exist|model_not_found|model_decommissioned|decommissioned|model_not_supported|not supported by provider|no longer supported|has been deprecated/i;

// Un modello sovraccarico non e' un modello sparito, e non e' nemmeno un
// guasto nostro: e' il provider che dice "questo adesso e' pieno, riprova".
// Gemini lo manda come 503 UNAVAILABLE ("This model is currently experiencing
// high demand"), Groq allo stesso modo quando una famiglia e' satura.
//
// Finiva nel ramo generico degli errori, che smette di provare: bastava che il
// flash piu' recente fosse pieno per far abbandonare Gemini intero e ripiegare
// su Groq, quando nel catalogo c'erano altri tre modelli liberi. Ed e' proprio
// il caso in cui cambiare modello funziona - e' l'unica cosa che funziona.
function sovraccarico(res) {
  if (!res) return false;
  if (res.status === 503) return true;
  if (res.status !== 500 && res.status !== 502) return false;
  return /overload|high demand|unavailable|capacity|try again later/i.test(res.body || '');
}

function modelloSparito(res) {
  if (!res) return false;
  if (res.status !== 404 && res.status !== 400) return false;
  return MODELLO_SPARITO.test(res.body || '');
}

// Vale la pena provare un altro modello? Sia se questo non esiste piu', sia
// se esiste ma rifiuta le immagini: Groq lo segnala con un 400 che parla di
// image/vision/multimodal.
// Groq rifiuta con un 400 le richieste sopra i 4MB di base64. Il messaggio
// nomina spesso l'immagine, quindi senza questo controllo finiva nel ramo
// "prova un altro modello": otto tentativi con lo stesso payload da 4MB, il
// budget di 9s bruciato, e lo stesso errore alla fine.
// Due rifiuti diversi che finivano nello stesso secchio, e la cura e'
// opposta. BYTE: la richiesta pesa troppo, si rimpicciolisce e passa.
// TOKEN: le immagini occupano troppo contesto o troppa quota al minuto -
// rimpicciolire aiuta poco, quello che serve e' mandare MENO foto.
// "exceed" da solo prendeva dentro anche i secondi, e il client scendeva di
// qualita' all'infinito su un problema che la qualita' non risolve.
const TROPPI_BYTE = /too large|too big|maximum (?:allowed )?size|size limit|entity too large|payload too/i;
const TROPPI_TOKEN = /token|context length|context window|reduce the length|tokens per minute|tpm/i;

// L'ordine conta: "Request too large ... on tokens per minute" parla di
// token, non di byte, e la parola "large" non deve trarre in inganno.
function tipoDiRifiuto(dettaglio) {
  const testo = dettaglio || '';
  if (TROPPI_TOKEN.test(testo)) return 'token';
  if (TROPPI_BYTE.test(testo)) return 'byte';
  return '';
}

const TROPPO_GRANDE = /too large|too big|maximum (?:allowed )?size|size limit|entity too large|payload too|token|context length|reduce the length/i;

function serveUnAltroModello(res, kind) {
  if (modelloSparito(res)) return true;
  if (sovraccarico(res)) return true;
  if (kind !== 'image' || !res || res.status !== 400) return false;
  if (TROPPO_GRANDE.test(res.body || '')) return false;
  return /image|vision|multimodal|modality/i.test(res.body || '');
}

// Modelli che non sono chat completion: sintesi vocale, trascrizione,
// classificatori di sicurezza, embedding. Provarli e' solo tempo perso.
const NOT_CHAT = /orpheus|whisper|tts|prompt-guard|guard|embed|rerank|distil/i;

// Famiglie che sappiamo essere di solo testo: le proviamo comunque, ma per
// ultime, per non bruciare i tentativi prima di arrivare a un multimodale.
const TEXT_ONLY_HINT = /gpt-oss|allam|compound/i;

// Dentro la stessa famiglia il numero piu' alto e' il modello piu' recente
// (qwen3.8 batte qwen3.6) o il piu' grande (gpt-oss-120b batte gpt-oss-20b).
// In ordine alfabetico finivano prima i piu' vecchi, e la ricerca si fermava li'.
function familyKey(id) { return id.replace(/\d+(\.\d+)?/g, '#'); }
function versionScore(id) {
  const nums = id.match(/\d+(?:\.\d+)?/g);
  return nums ? Number(nums[0]) : 0;
}
function newestFirst(ids) {
  return ids.slice().sort((a, b) => {
    const fa = familyKey(a), fb = familyKey(b);
    if (fa !== fb) return fa < fb ? -1 : 1;
    return versionScore(b) - versionScore(a);
  });
}

async function candidatiGroq(kind, escludi, deadline) {
  const modelli = await listaGroq(deadline);
  const pool = newestFirst(modelli.filter(id => !escludi.includes(id) && !NOT_CHAT.test(id)));
  const ordinati = [];
  const push = id => { if (!ordinati.includes(id)) ordinati.push(id); };

  for (const pattern of MODEL_PREFERENCES[kind] || []) {
    for (const id of pool) if (pattern.test(id)) push(id);
  }
  if (kind === 'image') {
    for (const id of pool) if (!TEXT_ONLY_HINT.test(id)) push(id);
  }
  for (const id of pool) push(id);
  return ordinati.slice(0, MAX_MODEL_ATTEMPTS);
}

function listaGroq(deadline) {
  const cached = S.cacheGet('groq:catalog', CATALOG_TTL_MS);
  if (cached) return Promise.resolve(cached);

  // Anche la lista deve stare dentro la deadline: se non c'e' piu' tempo,
  // tanto vale non chiederla.
  const budget = Math.min(4000, deadline - Date.now());
  if (budget < 500) return Promise.resolve([]);

  return richiestaHttp({
    hostname: GROQ_HOST,
    path: '/openai/v1/models',
    method: 'GET',
    headers: { 'Authorization': `Bearer ${GROQ_KEY}` }
  }, null, Date.now() + budget).then(res => {
    let lista = [];
    try {
      const parsed = JSON.parse(res.body);
      lista = Array.isArray(parsed.data) ? parsed.data.map(m => m.id).filter(Boolean).sort() : [];
    } catch {
      lista = [];
    }
    // Un elenco vuoto non lo mettiamo in cache: e' quasi sempre un errore di
    // rete, e ricordarselo per dieci minuti servirebbe solo a peggiorare.
    if (lista.length) S.cacheSet('groq:catalog', lista);
    return lista;
  }).catch(() => []);
}

/* ============================== HTTP ============================== */

async function richiestaHttp(opzioni, payload, deadline) {
  try {
    return await S.inviaHttp(opzioni, payload, deadline);
  } catch (e) {
    // Un socket riusato puo' essere stato chiuso dal server mentre la function
    // era congelata. In quel caso ritentiamo una volta, col tempo che resta.
    const socketMorto = e && (e.code === 'ECONNRESET' || e.code === 'EPIPE');
    if (!socketMorto || deadline - Date.now() < MIN_ATTEMPT_MS) throw e;
    return S.inviaHttp(opzioni, payload, deadline);
  }
}
