// Vercel function: all /api/* requests are routed here (see vercel.json).
const { createApp } = require('../src/app');
const { readConfig, makeContextFactory } = require('../src/config');

let handler;
try {
  const config = readConfig();
  handler = createApp({ ...config, getCtx: makeContextFactory(config), serveStatic: false });
} catch (err) {
  // Missing settings: show a clear error instead of crashing.
  console.error(err);
  handler = (req, res) => {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: `The app is not configured: ${err.message} Add it under Settings → Environment Variables in Vercel and redeploy.` }));
  };
}

module.exports = handler;
