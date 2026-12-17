const URL_DB = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

async function redis(...cmd) {
  const r = await fetch(URL_DB, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const d = await r.json();
  if (d.error) throw new Error(d.error);
  return d.result;
}

const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const gerarCodigo = () =>
  Array.from({ length: 5 }, () => CHARS[Math.floor(Math.random() * CHARS.length)]).join('');

function validar(a) {
  if (!a || typeof a !== 'object') throw new Error('JSON inválido.');
  if (!a.titulo || !Array.isArray(a.questoes) || !a.questoes.length)
    throw new Error('O JSON precisa de "titulo" e "questoes".');
  a.questoes.forEach((q, i) => {
    const n = 'Questão ' + (i + 1) + ': ';
    if (!q.pergunta) throw new Error(n + 'falta "pergunta".');
    if (!q.alternativas || !['A', 'B', 'C', 'D'].every(l => q.alternativas[l]))
      throw new Error(n + 'faltam alternativas A, B, C e D.');
    if (!['A', 'B', 'C', 'D'].includes(q.correta)) throw new Error(n + '"correta" deve ser A, B, C ou D.');
    if (!q.explicacoes || !['A', 'B', 'C', 'D'].every(l => q.explicacoes[l]))
      throw new Error(n + 'faltam explicações A, B, C e D.');
  });
}

module.exports = async function handler(req, res) {
  try {
    if (!URL_DB || !TOKEN) return res.status(500).json({ erro: 'Banco não configurado (variáveis do Upstash).' });
    if (!process.env.ADMIN_PASSWORD) return res.status(500).json({ erro: 'ADMIN_PASSWORD não configurada.' });

    const codigo = String(req.query.codigo || '').toLowerCase();
    let senha = '';
    try { senha = decodeURIComponent(req.headers['x-senha'] || ''); } catch { senha = ''; }
    const admin = senha === process.env.ADMIN_PASSWORD;

    // GET público de uma atividade
    if (req.method === 'GET' && codigo) {
      const raw = await redis('GET', 'atv:' + codigo);
      if (!raw) return res.status(404).json({ erro: 'Atividade não encontrada.' });
      return res.status(200).json(JSON.parse(raw));
    }

    if (!admin) return res.status(401).json({ erro: 'Senha incorreta.' });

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
      if (req.query.q !== undefined) {
        const raw = await redis('GET', 'atv:' + codigo);
        if (!raw) return res.status(404).json({ erro: 'Atividade não encontrada.' });
        const a = JSON.parse(raw);
        a.questoes.splice(Number(req.query.q), 1);
        await redis('SET', 'atv:' + codigo, JSON.stringify(a));
        return res.status(200).json(a);
      }
      await redis('DEL', 'atv:' + codigo);
      await redis('SREM', 'atvs', codigo);
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ erro: 'Método não permitido.' });
  } catch (e) {
    return res.status(400).json({ erro: e.message || 'Erro no servidor.' });
  }
}
