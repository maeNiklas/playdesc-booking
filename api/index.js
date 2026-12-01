// Vercel-funktion: alla /api/*-anrop skickas hit (se vercel.json).
const { createApp } = require('../src/app');
const { readConfig, makeContextFactory } = require('../src/config');

let handler;
try {
  const config = readConfig();
  handler = createApp({ ...config, getCtx: makeContextFactory(config), serveStatic: false });
} catch (err) {
  // Saknade inställningar: visa ett begripligt fel i stället för en krasch.
  console.error(err);
  handler = (req, res) => {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: `Appen är inte konfigurerad: ${err.message} Lägg till det under Settings → Environment Variables i Vercel och gör en ny deploy.` }));
  };
}

module.exports = handler;
