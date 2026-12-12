// Il proprio Ollama prima di tutto, e i modelli del sito come ripiego.
//
// Tre scene: il PC risponde (vince Ollama, e Groq non si tocca), il PC e'
// spento (si ripiega, e per un po' non lo si richiama), il PC e' lento (la sua
// fetta finisce e il ripiego risponde dentro al budget).
const L = require('./lib');
const https = require('https');
const { EventEmitter } = require('events');

let scena = 'ok', partite = [], ultimoCorpo = null, ultimiHeader = null;
let installati = ['mimo-v2.6:9b', 'qwen3-vl:8b', 'llama3.3:70b'];
const OK_GROQ = JSON.stringify({ choices: [{ message: { content: '{"tipo":"da groq"}' } }] });
const OK_OLLAMA = JSON.stringify({ model: 'qwen3-vl:8b', message: { role: 'assistant', content: '{"tipo":"da ollama"}' }, done: true });

https.request = function (opts, cb) {
  const req = new EventEmitter();
  req.write = p => { req._p = p; };
  let morto = false;
  req.destroy = e => { morto = true; setImmediate(() => req.emit('error', e || new Error('x'))); };
  req.end = function () {
    const ollama = opts.hostname === 'ollama.esempio.it';
    partite.push(ollama ? 'ollama' : 'groq');
    if (ollama && req._p) { ultimoCorpo = JSON.parse(req._p); ultimiHeader = opts.headers; }
    const rispondi = (status, corpo) => {
      if (morto) return;
      const res = new EventEmitter();
      res.statusCode = status; res.setEncoding = () => {};
      cb(res); res.emit('data', corpo); res.emit('end');
    };
    if (ollama && opts.path === '/api/tags') {
      if (scena === 'ok') setImmediate(() => rispondi(200, JSON.stringify({ models: installati.map(name => ({ name })) })));
      else if (scena === 'spento') setImmediate(() => rispondi(530, 'error code: 1033'));
      return req;
    }
    if (!ollama) {
      setImmediate(() => opts.path === '/openai/v1/models'
        ? rispondi(200, JSON.stringify({ data: [{ id: 'openai/gpt-oss-120b' }] }))
        : rispondi(200, OK_GROQ));
    } else if (scena === 'ok') setImmediate(() => rispondi(200, OK_OLLAMA));
    else if (scena === 'spento') setImmediate(() => rispondi(530, 'error code: 1033'));
    // lento: non risponde mai, e' la deadline a chiudere
    return req;
  };
  return req;
};

const BUDGET_MS = 3000;
process.env.AI_TIMEOUT_MS = String(BUDGET_MS);
process.env.URL = 'https://damn-vinted.netlify.app';
process.env.GROQ_API_KEY = 'groq-finta';
delete process.env.GEMINI_API_KEY;
process.env.RATE_LIMIT_PER_MIN = '0';
process.env.OLLAMA_URL = 'https://ollama.esempio.it/';
process.env.CF_ACCESS_CLIENT_ID = 'id-finto';
process.env.CF_ACCESS_CLIENT_SECRET = 'segreto-finto';
process.env.OLLAMA_QUOTA = '0.5';

const fn = require(L.funzione('claude.js'));
const { check, fine } = L.contatore();

const SITE = 'https://damn-vinted.netlify.app', HOST = 'damn-vinted.netlify.app';
const FOTO = { type: 'image', prompt: 'guarda', images: [{ base64: 'AAA', mime: 'image/jpeg' }], json: true };

(async () => {
  const H = { origin: SITE, host: HOST, 'x-nf-client-connection-ip': '8.0.0.2' };
  const t = JSON.parse((await fn.handler({ httpMethod: 'GET', headers: H, body: '' })).body).token;
  const manda = async () => {
    partite = [];
    const t0 = Date.now();
    const r = await fn.handler({ httpMethod: 'POST', headers: Object.assign({ 'x-session-token': t }, H), body: JSON.stringify(FOTO) });
    return { r, b: JSON.parse(r.body), durata: Date.now() - t0 };
  };

  console.log('\n-- il PC risponde --');
  let { r, b } = await manda();
  check('risponde Ollama', r.statusCode === 200 && b.provider === 'ollama', b);
  check('e Groq non viene chiamato', !partite.includes('groq'), partite);
  check('fra quelli installati sceglie qwen3-vl, non mimo', b.model === 'qwen3-vl:8b' && ultimoCorpo.model === 'qwen3-vl:8b', b.model);
  check('le foto arrivano come base64 nel messaggio', ultimoCorpo.messages[0].images[0] === 'AAA', ultimoCorpo);
  check('JSON chiesto, ragionamento spento, niente stream',
    ultimoCorpo.format === 'json' && ultimoCorpo.think === false && ultimoCorpo.stream === false, ultimoCorpo);
  check('porta il token di Cloudflare Access',
    ultimiHeader['CF-Access-Client-Id'] === 'id-finto' && ultimiHeader['CF-Access-Client-Secret'] === 'segreto-finto');

  console.log('\n-- quello che c e installato --');
  const S = require(L.funzione('lib/shared.js'));
  S.cacheSet('ollama:tags', null); installati = ['mimo-v2.6:9b', 'llama3.3:70b'];
  ({ r, b } = await manda());
  check('con solo mimo, usa mimo', b.provider === 'ollama' && b.model === 'mimo-v2.6:9b', b);
  S.cacheSet('ollama:tags', null); installati = ['llama3.3:70b'];
  ({ r, b } = await manda());
  check('senza un modello con visione, le foto vanno al ripiego', b.provider === 'groq' && /visione/.test(b.ollama || ''), b);
  S.cacheSet('ollama:tags', null); installati = ['qwen3-vl:8b'];

  console.log('\n-- il PC e spento --');
  scena = 'spento';
  ({ r, b } = await manda());
  check('si ripiega su Groq', r.statusCode === 200 && b.provider === 'groq', b);
  check('e si dice perche', /giu|530/i.test(b.ollama || ''), b.ollama);
  ({ r, b } = await manda());
  check('la volta dopo non lo si richiama', !partite.includes('ollama') && b.provider === 'groq', partite);

  console.log('\n-- il PC e lento --');
  S.cacheSet('ollama:spento', false);
  scena = 'lento';
  let durata;
  ({ r, b, durata } = await manda());
  check('la fetta finisce e risponde Groq', r.statusCode === 200 && b.provider === 'groq', b);
  check('dentro al budget', durata < BUDGET_MS, durata);
  check('lento non vuol dire spento: la prossima lo si riprova', (await manda()).r && partite.includes('ollama'), partite);

  fine();
})().catch(e => { console.error(e); process.exit(1); });
