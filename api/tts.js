const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const VOZES = { en: 'en-US-JennyNeural', pt: 'pt-BR-FranciscaNeural' };
const escapar = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

module.exports = async (req, res) => {
  const voz = VOZES[req.query.l];
  const texto = String(req.query.t || '').trim();
  if (req.method !== 'GET' || !voz || !texto || texto.length > 600) return res.status(400).end();
  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voz, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(escapar(texto));
    const partes = [];
    for await (const p of audioStream) partes.push(p);
    const audio = Buffer.concat(partes);
    if (!audio.length) throw new Error('áudio vazio');
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000');
    res.status(200).end(audio);
  } catch (e) {
    console.error('tts', e);
    res.status(502).end();
  } finally {
    tts.close();
  }
};
