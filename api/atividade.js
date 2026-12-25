const crypto = require('crypto');

const URL_DB = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN_DB = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const MAX_TENTATIVAS = 5;
const JANELA = 900;
const SESSAO = 8 * 60 * 60;
const MAX_ENVIOS = 30;        // envios de resultado por IP na janela (sala de aula divide o mesmo IP)
const JANELA_ENVIO = 600;     // 10 min
const MAX_RESULTADOS = 500;   // por atividade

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

async function ehAdmin(req) {
  const token = String(req.headers['x-token'] || '');
  return /^[a-f0-9]{64}$/.test(token) && (await redis('EXISTS', 'sess:' + hex(token))) === 1;
}

const CODIGO_OK = c => /^[a-z0-9]{5}$/.test(c);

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

    if (req.method === 'POST' && req.query.acao === 'resultado') {
      if (!CODIGO_OK(codigo)) return res.status(400).json({ erro: 'Código inválido.' });
      const chave = 'rs:' + hex(ipDe(req));
      const n = await redis('INCR', chave);
      if (n === 1) await redis('EXPIRE', chave, JANELA_ENVIO);
      if (n > MAX_ENVIOS) return res.status(429).json({ erro: 'Muitos envios. Aguarde alguns minutos.' });

      const rawAtv = await redis('GET', 'atv:' + codigo);
      if (!rawAtv) return res.status(404).json({ erro: 'Atividade não encontrada.' });
      const atv = JSON.parse(rawAtv);

      const b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const nome = String(b.nome || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!nome) return res.status(400).json({ erro: 'Digite seu nome.' });

      const r = b.respostas;
      const okResp = Array.isArray(r) && r.length === atv.questoes.length &&
        atv.questoes.every((q, i) => typeof r[i] === 'string' && Object.keys(q.alternativas).includes(r[i]));
      if (!okResp) return res.status(400).json({ erro: 'Respostas inválidas.' });

      if ((await redis('HLEN', 'res:' + codigo)) >= MAX_RESULTADOS)
        return res.status(400).json({ erro: 'Limite de resultados dessa atividade atingido.' });

      // a nota é calculada aqui no servidor, não vem do navegador
      const certas = atv.questoes.filter((q, i) => r[i] === q.correta).length;
      const id = crypto.randomBytes(6).toString('hex');
      await redis('HSET', 'res:' + codigo, id,
        JSON.stringify({ id, nome, em: Date.now(), certas, total: atv.questoes.length, respostas: r }));
      return res.status(200).json({ ok: true, certas, total: atv.questoes.length });
    }

    if (req.method === 'GET' && codigo && !req.query.acao) {
      const raw = await redis('GET', 'atv:' + codigo);
      if (!raw) return res.status(404).json({ erro: 'Atividade não encontrada.' });
      return res.status(200).json(JSON.parse(raw));
    }

    if (!(await ehAdmin(req))) return res.status(401).json({ erro: 'Sessão expirada. Entre novamente.' });

    if (req.method === 'GET' && req.query.acao === 'resultados') {
      if (!CODIGO_OK(codigo)) return res.status(400).json({ erro: 'Código inválido.' });
      const flat = (await redis('HGETALL', 'res:' + codigo)) || [];
      const vals = Array.isArray(flat) ? flat.filter((_, i) => i % 2 === 1) : Object.values(flat);
      const out = [];
      for (const v of vals) { try { out.push(JSON.parse(v)); } catch { /* ignora registro quebrado */ } }
      out.sort((a, b) => b.em - a.em);
      return res.status(200).json(out);
    }

    if (req.method === 'GET') {
      const codigos = (await redis('SMEMBERS', 'atvs')) || [];
      // segue a ordem escolhida no painel; atividades novas vão para o fim
      const ordem = JSON.parse((await redis('GET', 'ordem')) || '[]');
      const pos = c => (ordem.includes(c) ? ordem.indexOf(c) : ordem.length);
      codigos.sort((a, b) => pos(a) - pos(b));
      const lista = [];
      for (const c of codigos) {
        const raw = await redis('GET', 'atv:' + c);
        if (raw) lista.push({ ...JSON.parse(raw), resultados: await redis('HLEN', 'res:' + c) });
      }
      return res.status(200).json(lista);
    }

    if (req.method === 'POST' && req.query.acao === 'ordem') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      if (!Array.isArray(b.ordem) || !b.ordem.every(c => typeof c === 'string' && CODIGO_OK(c)))
        return res.status(400).json({ erro: 'Ordem inválida.' });
      await redis('SET', 'ordem', JSON.stringify(b.ordem));
      return res.status(200).json({ ok: true });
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
      if (!CODIGO_OK(codigo)) return res.status(400).json({ erro: 'Falta o código.' });
      if (req.query.acao === 'resultado') {
        const id = String(req.query.id || '');
        if (!/^[a-f0-9]{12}$/.test(id)) return res.status(400).json({ erro: 'ID inválido.' });
        await redis('HDEL', 'res:' + codigo, id);
        return res.status(200).json({ ok: true });
      }
      if (req.query.acao === 'resultados') {
        await redis('DEL', 'res:' + codigo);
        return res.status(200).json({ ok: true });
      }
      await redis('DEL', 'atv:' + codigo);
      await redis('DEL', 'res:' + codigo);
      await redis('SREM', 'atvs', codigo);
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ erro: 'Método não permitido.' });
  } catch (e) {
    return res.status(400).json({ erro: e.message || 'Erro no servidor.' });
  }
};
