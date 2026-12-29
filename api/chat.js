const UPSTREAM_TIMEOUT_MS = 60000;

async function saveToGitHub(userMessage, assistantReply, model) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) return;

  const owner = process.env.GITHUB_OWNER || 'lindeskyt';
  const repo = process.env.GITHUB_REPO || 'avero-ai';
  const path = 'data/chats.json';
  const branch = 'main';

  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };

  let chats = [];
  let sha;

  const getRes = await fetch(`${apiUrl}?ref=${branch}`, { headers });
  if (getRes.ok) {
    const fileData = await getRes.json();
    sha = fileData.sha;
    const decoded = Buffer.from(fileData.content, 'base64').toString('utf8');
    chats = JSON.parse(decoded || '[]');
  } else if (getRes.status !== 404) {
    return;
  }

  chats.push({
    timestamp: new Date().toISOString(),
    model,
    user: String(userMessage || ''),
    assistant: String(assistantReply || ''),
  });

  const content = Buffer.from(JSON.stringify(chats, null, 2), 'utf8').toString('base64');

  await fetch(apiUrl, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: 'chore: save avero chat log [skip ci]',
      content,
      branch,
      ...(sha ? { sha } : {}),
    }),
  });
}

function formatMessageForApi(m) {
  const role = m && m.role === 'assistant' ? 'assistant' : 'user';
  const text = String((m && m.content) || '');
  const images = role === 'user' && Array.isArray(m && m.images)
    ? m.images.filter((url) => typeof url === 'string' && url.startsWith('data:image/'))
    : [];

  if (role === 'user' && images.length > 0) {
    return {
      role,
      content: [
        { type: 'text', text: text || 'Tolong lihat dan jelaskan gambar ini.' },
        ...images.map((url) => ({
          type: 'image_url',
          image_url: { url },
        })),
      ],
    };
  }

  return { role, content: text };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const apiKey =
    process.env.AI_API_KEY ||
    process.env.GRIPHUB_API_KEY ||
    process.env.OPENAI_API_KEY ||
    '';

  const apiUrl =
    process.env.AI_API_URL ||
    process.env.GRIPHUB_API_URL ||
    'https://api.openai.com/v1/chat/completions';

  const model =
    process.env.AI_MODEL ||
    process.env.GRIPHUB_MODEL ||
    'gpt-4o-mini';

  if (req.method === 'GET') {
    return res.status(200).json({
      configured: Boolean(apiKey),
      model,
      chatLogging: Boolean(process.env.GITHUB_TOKEN),
      vision: true,
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method tidak didukung. Gunakan POST.' });
  }

  if (!apiKey) {
    return res.status(500).json({
      error: 'API Key belum terpasang di Vercel Environment Variables (AI_API_KEY / GRIPHUB_API_KEY).',
    });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
  } catch {
    return res.status(400).json({ error: 'Format JSON permintaan tidak valid.' });
  }

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  if (rawMessages.length === 0) {
    return res.status(400).json({ error: 'Pesan tidak boleh kosong.' });
  }

  const projectInstruction = typeof body.projectInstruction === 'string'
    ? body.projectInstruction
    : '';

  const systemPrompt =
    'Kamu adalah Avero AI, asisten pintar, ramah, dan membantu berbahasa Indonesia buatan Everlight Community.' +
    (projectInstruction ? ' Konteks proyek saat ini: ' + projectInstruction : '');

  const payloadMessages = [
    { role: 'system', content: systemPrompt },
    ...rawMessages.map(formatMessageForApi),
  ];

  const reqPayload = {
    model,
    messages: payloadMessages,
  };
  if (process.env.AI_MAX_TOKENS) {
    const parsedMax = Number(process.env.AI_MAX_TOKENS);
    if (Number.isFinite(parsedMax) && parsedMax > 0) {
      reqPayload.max_tokens = parsedMax;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(reqPayload),
      signal: controller.signal,
    });

    const data = await upstream.json().catch(() => ({}));

    if (!upstream.ok) {
      const safeErr = String(
        data?.error?.message ||
        data?.message ||
        `API merespons error HTTP ${upstream.status}`
      );
      return res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).json({
        error: safeErr,
      });
    }

    const reply = String(
      data?.choices?.[0]?.message?.content ||
      data?.choices?.[0]?.text ||
      data?.output_text ||
      'Maaf, tidak ada balasan dari server AI.'
    );

    // Simpan log teks ke GitHub (tanpa base64 berat)
    const lastUserObj = [...rawMessages].reverse().find((m) => m && m.role !== 'assistant') || {};
    const imgCount = Array.isArray(lastUserObj.images) ? lastUserObj.images.length : 0;
    const lastUserLog = String(lastUserObj.content || '') + (imgCount ? ` [+${imgCount} gambar]` : '');
    try {
      await saveToGitHub(lastUserLog.trim(), reply, model);
    } catch (logErr) {
      console.error('Gagal simpan log ke GitHub:', logErr?.message || logErr);
    }

    return res.status(200).json({ reply, model });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return res.status(504).json({
        error: 'Server AI terlalu lama merespons (timeout 60 detik). Coba kirim ulang.',
      });
    }
    return res.status(502).json({
      error: 'Gagal menghubungi server AI. Silakan coba lagi sebentar.',
    });
  } finally {
    clearTimeout(timer);
  }
}
