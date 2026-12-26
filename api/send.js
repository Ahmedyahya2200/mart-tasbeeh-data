// POST /api/send: passes a message from the app (and from this site's own form) to the
// owner's Telegram chat.
//
// Installed app versions depend on this address and on this contract. Do not delete or
// rename this file:
//   request   {name?, message, photo?}   photo = data URL of a jpeg/png/webp up to 2 MB
//   response  200 {status:'success'}, or a non-2xx {error}
//
// The app sends no Origin header, so callers cannot be told apart by origin. The rate limit
// lives in memory, so it holds per running instance only (best effort).
// Logs hold short codes only: never the message, the name, the IP, the token or the chat id.

const LIMITS = {
    nameMax: 100,          // longer names are cut, not refused
    messageMax: 12000,     // sent as several Telegram messages when needed
    chunk: 3800,           // Telegram allows 4096 per message, header included
    photoBase64Max: 2800000,
    windowMs: 10 * 60 * 1000,
    perIpWindow: 6,
    perIpDay: 30,
    globalHour: 120,
    totalMs: 12000         // the app gives up after 15 s
};

const buckets = new Map();
let globalHits = [];

function allowed(ip, now) {
    globalHits = globalHits.filter((t) => now - t < 3600000);
    if (globalHits.length >= LIMITS.globalHour) return false;
    const hits = (buckets.get(ip) || []).filter((t) => now - t < 86400000);
    const recent = hits.filter((t) => now - t < LIMITS.windowMs).length;
    if (recent >= LIMITS.perIpWindow || hits.length >= LIMITS.perIpDay) return false;
    hits.push(now);
    globalHits.push(now);
    buckets.set(ip, hits);
    if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (now - v[v.length - 1] > 86400000) buckets.delete(k);
    }
    return true;
}

const clean = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();

// Splits on code points, so an emoji is never cut in half.
function split(text, size) {
    const parts = [];
    let part = '';
    for (const ch of text) {
        if (part.length + ch.length > size) {
            parts.push(part);
            part = '';
        }
        part += ch;
    }
    if (part) parts.push(part);
    return parts;
}

function readPhoto(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > LIMITS.photoBase64Max + 40) return 'invalid';
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!m) return 'invalid';
    const bytes = Buffer.from(m[2], 'base64');
    const real =
        bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'jpeg'
        : bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
        : bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP' ? 'webp'
        : null;
    return real === m[1] ? { bytes, type: real } : 'invalid';
}

// True only when Telegram itself says ok. The error object is never logged: it can carry
// the request URL, which contains the token.
async function telegram(token, method, options, deadline) {
    try {
        const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
            method: 'POST',
            ...options,
            signal: AbortSignal.timeout(Math.max(1, deadline - Date.now()))
        });
        const answer = await r.json().catch(() => null);
        if (r.ok && answer && answer.ok === true) return true;
        console.warn(`[send] telegram_${method}_${r.status}`);
    } catch (e) {
        console.warn(`[send] telegram_${method}_${e && e.name === 'TimeoutError' ? 'timeout' : 'network'}`);
    }
    return false;
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const deadline = Date.now() + LIMITS.totalMs;
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').replace(/["\s]/g, '');
    const chatId = (process.env.TELEGRAM_CHAT_ID || '').replace(/["\s]/g, '');
    // Checked before the body, so an empty request shows whether the settings exist.
    if (!token || !chatId) {
        console.warn('[send] config');
        return res.status(500).json({ error: 'Server Configuration Error' });
    }

    let body;
    try {
        body = req.body; // Vercel parses on access and throws on broken JSON
        if (typeof body === 'string') body = JSON.parse(body);
    } catch {
        return res.status(400).json({ error: 'Invalid request' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.message !== 'string'
        || (body.name !== undefined && body.name !== null && typeof body.name !== 'string')) {
        return res.status(400).json({ error: 'Invalid request' });
    }
    const message = clean(body.message);
    const name = split(clean(body.name || ''), LIMITS.nameMax)[0] || 'فاعل خير';
    if (!message) return res.status(400).json({ error: 'Invalid request' });
    if (message.length > LIMITS.messageMax) return res.status(413).json({ error: 'Message too long' });
    const photo = readPhoto(body.photo);
    if (photo === 'invalid') return res.status(400).json({ error: 'Invalid request' });

    const ip = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
    if (!allowed(ip, Date.now())) {
        console.warn('[send] rate');
        return res.status(429).json({ error: 'Too many requests' });
    }

    // Plain text: no parse_mode, so a stray * or _ cannot make Telegram refuse the message.
    const say = (text) => telegram(token, 'sendMessage', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } })
    }, deadline);

    const parts = split(message, LIMITS.chunk);
    for (let i = 0; i < parts.length; i++) {
        const head = i === 0
            ? `📩 رسالة جديدة\n👤 الاسم: ${name}\n📝 المحتوى: `
            : `(تكملة ${i + 1}/${parts.length}) `;
        if (!(await say(head + parts[i]))) return res.status(502).json({ error: 'Service unavailable' });
    }

    if (photo) {
        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('caption', `📸 مرفق من: ${name}`);
        form.append('photo', new Blob([photo.bytes], { type: `image/${photo.type}` }), `image.${photo.type}`);
        // The text is already delivered: an error here would only make people send it twice.
        // The owner is told that a picture was lost instead.
        if (!(await telegram(token, 'sendPhoto', { body: form }, deadline))) {
            await say('⚠️ كان مع الرسالة اللي فوق صورة وما وصلتش.');
        }
    }

    return res.status(200).json({ status: 'success' });
}
