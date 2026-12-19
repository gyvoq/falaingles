const URL_DB = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN_DB = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

async function redis(...cmd) {
  const r = await fetch(URL_DB, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN_DB, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const d = await r.json();
  if (d.error) throw new Error(d.error);
  return d.result;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!URL_DB || !TOKEN_DB) return res.status(500).json({ erro: 'Banco não configurado.' });
    const c = String(req.query.c || '');
    if (c !== '1' && c !== '2') return res.status(400).json({ erro: 'Celular inválido.' });
    const key = 'pnl:vistos:c' + c;

    if (req.method === 'GET') {
      return res.status(200).json({ vistos: (await redis('SMEMBERS', key)) || [] });
    }
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const us = (Array.isArray(b.us) ? b.us : [])
        .filter(u => typeof u === 'string' && /^@[A-Za-z0-9._]{1,60}$/.test(u))
        .slice(0, 500);
      if (us.length) await redis(b.on ? 'SADD' : 'SREM', key, ...us);
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ erro: 'Método não permitido.' });
  } catch (e) {
    return res.status(500).json({ erro: 'Erro ao salvar.' });
  }
};
