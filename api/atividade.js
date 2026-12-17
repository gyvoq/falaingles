const crypto = require('crypto');

const URL_DB = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN_DB = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const MAX_TENTATIVAS = 5;
const JANELA = 900;
const SESSAO = 8 * 60 * 60;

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

const hash = s => crypto.createHash('sha256').update(String(s)).digest();
const hex = s => hash(s).toString('hex');
const igual = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));

const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const gerarCodigo = () =>
  Array.from({ length: 5 }, () => CHARS[crypto.randomInt(CHARS.length)]).join('');

function ipDe(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.headers['x-real-ip'] || 'desconhecido';
}

function validar(a) {
  if (!a || typeof a !== 'object') throw new Error('JSON inválido.');
  if (!a.titulo || !Array.isArray(a.questoes) || !a.questoes.length)
    throw new Error('O JSON precisa de "titulo" e "questoes".');
  a.questoes.forEach((q, i) => {
    const n = 'Questão ' + (i + 1) + ': ';
    if (!q.pergunta) throw new Error(n + 'falta "pergunta".');
    const ls = Object.keys(q.alternativas || {});
    if (ls.length < 2 || !ls.every(l => ['A', 'B', 'C', 'D'].includes(l)))
      throw new Error(n + 'use alternativas A, B, C (e D se quiser).');
    if (!ls.includes(q.correta)) throw new Error(n + '"correta" precisa ser uma das alternativas.');
    if (!q.explicacoes || !ls.every(l => q.explicacoes[l]))
      throw new Error(n + 'falta explicação para alguma alternativa.');
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (!URL_DB || !TOKEN_DB) return res.status(500).json({ erro: 'Banco não configurado (variáveis do Upstash).' });
    if (!process.env.ADMIN_PASSWORD) return res.status(500).json({ erro: 'ADMIN_PASSWORD não configurada.' });

    const codigo = String(req.query.codigo || '').toLowerCase();

    if (req.method === 'POST' && req.query.acao === 'login') {
      const chave = 'rl:' + hex(ipDe(req));
      const tentativas = await redis('INCR', chave);
      if (tentativas === 1) await redis('EXPIRE', chave, JANELA);
      if (tentativas > MAX_TENTATIVAS) {
        const ttl = await redis('TTL', chave);
        const min = Math.max(1, Math.ceil(ttl / 60));
        return res.status(429).json({ erro: 'Muitas tentativas. Tente novamente em ' + min + ' min.' });
      }
      let senha = '';
      try { senha = decodeURIComponent(req.headers['x-senha'] || ''); } catch { senha = ''; }
      if (!senha || !igual(senha, process.env.ADMIN_PASSWORD)) {
        await new Promise(r => setTimeout(r, 600));
        return res.status(401).json({ erro: 'Senha incorreta.' });
      }
      await redis('DEL', chave);
      const token = crypto.randomBytes(32).toString('hex');
      await redis('SET', 'sess:' + hex(token), '1', 'EX', SESSAO);
      return res.status(200).json({ token });
    }

    if (req.method === 'GET' && codigo) {
      const raw = await redis('GET', 'atv:' + codigo);
      if (!raw) return res.status(404).json({ erro: 'Atividade não encontrada.' });
      return res.status(200).json(JSON.parse(raw));
    }

    const token = String(req.headers['x-token'] || '');
    const admin = /^[a-f0-9]{64}$/.test(token) && (await redis('EXISTS', 'sess:' + hex(token))) === 1;
    if (!admin) return res.status(401).json({ erro: 'Sessão expirada. Entre novamente.' });

    if (req.method === 'GET') {
      const codigos = (await redis('SMEMBERS', 'atvs')) || [];
      const lista = [];
      for (const c of codigos) {
        const raw = await redis('GET', 'atv:' + c);
        if (raw) lista.push(JSON.parse(raw));
      }
      return res.status(200).json(lista);
    }

    if (req.method === 'POST') {
      const a = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      validar(a);
      let cod = String(a.codigo || '').toLowerCase();
      if (!cod) {
        do { cod = gerarCodigo(); } while (await redis('EXISTS', 'atv:' + cod));
      } else if (!/^[a-z0-9]{5}$/.test(cod)) {
        throw new Error('"codigo" deve ter 5 letras/números.');
      }
      a.codigo = cod;
      await redis('SET', 'atv:' + cod, JSON.stringify(a));
      await redis('SADD', 'atvs', cod);
      return res.status(200).json(a);
    }

    if (req.method === 'DELETE') {
      if (!codigo) return res.status(400).json({ erro: 'Falta o código.' });
      await redis('DEL', 'atv:' + codigo);
      await redis('SREM', 'atvs', codigo);
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ erro: 'Método não permitido.' });
  } catch (e) {
    return res.status(400).json({ erro: e.message || 'Erro no servidor.' });
  }
};
