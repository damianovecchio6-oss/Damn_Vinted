// La function su Vercel: il codice vero sta in netlify/functions/archivio.js.
const { handler } = require('../netlify/functions/archivio');
const adatta = require('../netlify/functions/lib/vercel');

module.exports = adatta(handler);
