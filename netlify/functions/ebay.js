const S = require('./lib/shared');

// Gli annunci veri di eBay Italia, dall'API ufficiale (Browse API).
// Perche' non bastava SerpApi: Google restituisce soprattutto pagine elenco
// ("Piumini Moncler", "Acquisti online su eBay") con un prezzo solo, quello
// del capo piu' economico della pagina. L'API di eBay restituisce invece un
// annuncio alla volta, col suo prezzo, la sua condizione e il suo link, ed e'
// gratuita: non consuma le 250 ricerche al mese di SerpApi.
//
// Su Vercel: Settings > Environment Variables > EBAY_CLIENT_ID e
// EBAY_CLIENT_SECRET (le chiavi "Production" dell'app su developer.ebay.com).
// Senza chiavi risponde 501 e la pagina va avanti con le ricerche di sempre.
const CLIENT_ID = (process.env.EBAY_CLIENT_ID || '').trim();
const CLIENT_SECRET = (process.env.EBAY_CLIENT_SECRET || '').trim();

const HOST = 'api.ebay.com';
const SCOPE = 'https://api.ebay.com/oauth/api_scope';
const MARKETPLACE = 'EBAY_IT';
const TIMEOUT_MS = Number(process.env.EBAY_TIMEOUT_MS || S.TEMPO_MASSIMO);
const MAX_BODY = 8 * 1024;
const MAX_QUERY = 120;
const MAX_RISULTATI = 20;
const CACHE_TTL_MS = 10 * 60 * 1000;
// Il token vale due ore: lo si tiene un po' meno, per non usarlo scaduto.
const TOKEN_MARGINE_MS = 5 * 60 * 1000;

exports.handler = async (event) => {
  const g = S.checkRequest(event, { metodi: ['POST'], richiediToken: true });
  if (g.risposta) return g.risposta;
  const cors = g.cors;

  if (!CLIENT_ID || !CLIENT_SECRET) {
    return S.json(501, cors, { error: 'eBay non configurato sul server (EBAY_CLIENT_ID / EBAY_CLIENT_SECRET)' });
  }

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : (event.body || '');
  if (Buffer.byteLength(rawBody) > MAX_BODY) return S.json(413, cors, { error: 'Richiesta troppo lunga' });

  const deadline = Date.now() + TIMEOUT_MS;
  try {
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch { return S.json(400, cors, { error: 'Richiesta non valida' }); }
    const query = String(body.query == null ? '' : body.query)
      .replace(/[\r\n\t"]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, MAX_QUERY);
    if (!query) return S.json(400, cors, { error: 'Query mancante' });

    const chiave = `ebay:${query.toLowerCase()}`;
    const inCache = S.cacheGet(chiave, CACHE_TTL_MS);
    if (inCache) return S.json(200, cors, Object.assign({}, inCache, { cache: true }));

    const token = await tokenApp(deadline);
    if (!token.ok) return S.json(502, cors, { error: token.error });

    const esito = await cerca(query, token.valore, deadline);
    if (!esito.ok) return S.json(esito.status || 502, cors, { error: esito.error });

    S.cacheSet(chiave, esito.dati);
    return S.json(200, cors, esito.dati);
  } catch (e) {
    console.error('ebay fn error:', e);
    if (e && e.code === 'AI_TIMEOUT') return S.json(504, cors, { error: 'eBay ci ha messo troppo. Riprova.' });
    return S.json(500, cors, { error: 'Errore interno del server' });
  }
};

// Token "applicazione" (client credentials): non e' legato a nessun utente
// eBay, serve solo a leggere gli annunci pubblici.
async function tokenApp(deadline) {
  const salvato = S.cacheGet('ebay:token', 3 * 60 * 60 * 1000);
  if (salvato && salvato.scade > Date.now()) return { ok: true, valore: salvato.valore };

  const corpo = `grant_type=client_credentials&scope=${encodeURIComponent(SCOPE)}`;
  const res = await S.inviaHttp({
    hostname: HOST,
    path: '/identity/v1/oauth2/token',
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(corpo),
      Authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')
    }
  }, corpo, deadline).catch(e => {
    if (e && e.code === 'AI_TIMEOUT') throw e;
    return { status: 0, body: String(e && e.message || e) };
  });

  let data = null;
  try { data = JSON.parse(res.body); } catch { data = null; }
  if (res.status !== 200 || !data || !data.access_token) {
    console.error(`eBay token ${res.status}: ${String((data && (data.error_description || data.error)) || res.body || '').slice(0, 200)}`);
    return { ok: false, error: res.status === 401 ? 'Chiavi eBay rifiutate: controlla EBAY_CLIENT_ID / EBAY_CLIENT_SECRET' : 'eBay non risponde. Riprova.' };
  }
  const durata = (Number(data.expires_in) || 7200) * 1000;
  S.cacheSet('ebay:token', { valore: data.access_token, scade: Date.now() + durata - TOKEN_MARGINE_MS });
  return { ok: true, valore: data.access_token };
}

async function cerca(query, token, deadline) {
  // Solo usato e solo euro: e' il mercato su cui si vende su Vinted.
  const filtro = 'conditions:{USED},priceCurrency:EUR,buyingOptions:{FIXED_PRICE|AUCTION|BEST_OFFER}';
  const path = `/buy/browse/v1/item_summary/search?q=${encodeURIComponent(query)}`
    + `&limit=${MAX_RISULTATI}&filter=${encodeURIComponent(filtro)}`;
  const res = await S.inviaHttp({
    hostname: HOST,
    path,
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': MARKETPLACE,
      'Accept-Language': 'it-IT'
    }
  }, null, deadline).catch(e => {
    if (e && e.code === 'AI_TIMEOUT') throw e;
    return { status: 0, body: String(e && e.message || e) };
  });

  let data = null;
  try { data = JSON.parse(res.body); } catch { data = null; }
  if (res.status === 401) S.cacheSet('ebay:token', null);
  if (res.status >= 400 || !data) {
    console.error(`eBay ricerca ${res.status}: ${String(res.body || '').slice(0, 300)}`);
    return { ok: false, status: res.status === 429 ? 429 : 502, error: res.status === 429 ? 'Troppe ricerche su eBay, riprova fra poco' : 'eBay non risponde. Riprova.' };
  }
  return { ok: true, dati: normalizza(data, query) };
}

// Stessa forma dei risultati di /api/ricerca, cosi' la pagina li tratta allo
// stesso modo: titolo, fonte, link, snippet, prezzo, eta'.
function normalizza(data, query) {
  const risultati = [];
  for (const it of (Array.isArray(data.itemSummaries) ? data.itemSummaries : [])) {
    if (!it || !it.title || !it.price) continue;
    const valore = Number(it.price.value);
    if (!(valore > 0) || it.price.currency !== 'EUR') continue;
    const link = typeof it.itemWebUrl === 'string' && /^https:\/\//.test(it.itemWebUrl)
      ? it.itemWebUrl.split('?')[0] : '';
    const condizione = String(it.condition || '').trim();
    risultati.push({
      titolo: String(it.title).trim().slice(0, 200),
      fonte: 'eBay',
      link,
      // La condizione nello snippet la legge la pagina per pesare la prova.
      snippet: ['annuncio eBay', condizione].filter(Boolean).join(' · ').slice(0, 200),
      prezzo: { valore: Math.round(valore * 100) / 100, valuta: '€' },
      eta: etaDi(it.itemCreationDate)
    });
  }
  return {
    query,
    tipo: 'ebay',
    risultati,
    prezzi: S.statistichePrezzi(risultati.map(r => r.prezzo.valore)),
    correlate: []
  };
}

function etaDi(data) {
  const t = Date.parse(data || '');
  if (!isFinite(t)) return null;
  const il = new Date(t).toISOString().slice(0, 10);
  const giorni = Math.max(0, Math.round((Date.now() - t) / 86400000));
  return { testo: giorni === 0 ? 'oggi' : `${giorni} giorni fa`, giorni, il };
}

module.exports.normalizza = normalizza;
