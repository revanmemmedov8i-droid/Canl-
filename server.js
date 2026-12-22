// YouTube canlı yayım üçün mahnı sifariş botu (!sr). Heç bir əlavə paket lazım deyil.
const http = require('http');
const fs = require('fs');
const path = require('path');

const CHANNEL_ID = (process.env.CHANNEL_ID || '').trim();
const PLAYER_KEY = (process.env.PLAYER_KEY || '').trim();
const PORT = process.env.PORT || 3000;
const INTERVAL = 4000;          // 4 saniyə
const MAX_SECONDS = 10 * 60;    // ən uzun mahnı: 10 dəqiqə
const MAX_PER_USER = 3;         // bir nəfərin növbədə ən çox mahnısı
const MAX_QUEUE = 50;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  Cookie: 'SOCS=CAI; CONSENT=YES+1',
};

const state = { live: false, videoId: null, current: null, queue: [], status: 'Başlayır...' };
let seq = 0;
const seen = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- YouTube ----------
async function getText(url) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error('YouTube HTTP ' + res.status);
  return res.text();
}

async function innertube(endpoint, body, clientVersion) {
  const res = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion, hl: 'en' } }, ...body }),
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error('YouTube HTTP ' + res.status);
  return res.json();
}

// Kanalın "Streams" səhifəsində LIVE nişanı olan videonu axtarır
function findLiveInList(node) {
  if (!node || typeof node !== 'object') return null;
  const video = node.videoRenderer || node.lockupViewModel;
  if (video) {
    const live = /"style":"LIVE"|BADGE_STYLE_LIVE/.test(JSON.stringify(video));
    return live ? video.videoId || video.contentId : null;
  }
  for (const child of Object.values(node)) {
    const id = findLiveInList(child);
    if (id) return id;
  }
  return null;
}

async function findLiveVideo() {
  // Əl ilə göstərilən yayım (Railway dəyişəni VIDEO_ID: ID və ya link)
  const manual = (process.env.VIDEO_ID || '').trim().match(/(?:^|v=|youtu\.be\/|\/live\/)([\w-]{11})(?:$|[?&])/);
  if (manual) return manual[1];

  // 1-ci üsul: /live ünvanı
  const html = await getText(`https://www.youtube.com/channel/${CHANNEL_ID}/live`);
  const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/);
  if (m && !/"isUpcoming":true/.test(html) && /"isLive(Now)?":true/.test(html)) return m[1];

  // 2-ci üsul: yayımlar siyahısı
  const list = initialData(await getText(`https://www.youtube.com/channel/${CHANNEL_ID}/streams`));
  if (!list) throw new Error('YouTube səhifəni vermədi (server bloklanıb ola bilər)');
  return findLiveInList(list);
}

function initialData(html) {
  const m = html.match(/(?:window\["ytInitialData"\]|var ytInitialData)\s*=\s*(\{.+?\});\s*<\/script>/s);
  return m ? JSON.parse(m[1]) : null;
}

const contToken = (c) => {
  const d = c && (c.invalidationContinuationData || c.timedContinuationData || c.reloadContinuationData);
  return d ? d.continuation : null;
};

async function openChat(videoId) {
  const html = await getText(`https://www.youtube.com/live_chat?is_popout=1&v=${videoId}`);
  const version = (html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/) || [])[1];
  const chat = initialData(html)?.contents?.liveChatRenderer;
  if (!version || !chat) throw new Error('Canlı çat açılmadı (çat bağlı ola bilər)');
  // "Live chat" (bütün mesajlar), olmasa "Top chat"
  const views = chat.header?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer?.subMenuItems;
  const token = contToken(views?.[1]?.continuation) || contToken(chat.continuations?.[0]);
  if (!token) throw new Error('Çat açarı tapılmadı');
  // Bot qoşulmazdan əvvəl yazılmış mesajları nəzərə almırıq
  for (const a of chat.actions || []) {
    const id = a.addChatItemAction?.item?.liveChatTextMessageRenderer?.id;
    if (id) seen.add(id);
  }
  return { token, version };
}

async function readChat(chat) {
  const data = await innertube('live_chat/get_live_chat', { continuation: chat.token }, chat.version);
  const live = data.continuationContents?.liveChatContinuation;
  const next = contToken(live?.continuations?.[0]);
  if (!next) return false; // yayım bitib
  chat.token = next;
  for (const a of live.actions || []) {
    const msg = a.addChatItemAction?.item?.liveChatTextMessageRenderer;
    if (msg && !seen.has(msg.id)) {
      seen.add(msg.id);
      handleMessage(msg, chat.version);
    }
  }
  while (seen.size > 5000) seen.delete(seen.values().next().value);
  return true;
}

const toSeconds = (t) => t.split(':').reduce((s, x) => s * 60 + Number(x), 0);

function findVideos(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => findVideos(n, out));
  else if (node && typeof node === 'object') {
    if (node.videoRenderer) out.push(node.videoRenderer);
    else Object.values(node).forEach((n) => findVideos(n, out));
  }
  return out;
}

async function searchSong(query, version) {
  const data = await innertube('search', { query, params: 'EgIQAQ==' }, version);
  for (const v of findVideos(data)) {
    const len = v.lengthText?.simpleText;
    if (!len || toSeconds(len) > MAX_SECONDS) continue;
    return {
      videoId: v.videoId,
      title: v.title?.runs?.map((r) => r.text).join('') || query,
      duration: len,
      artist: v.ownerText?.runs?.[0]?.text || 'Naməlum',
      thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
    };
  }
  return null;
}

// ---------- Növbə ----------
function advance() {
  state.current = state.queue.shift() || null;
  state.startedAt = Date.now();
}

const elapsed = () => (Date.now() - state.startedAt) / 1000;

// Ekrandan heç bir siqnal gəlməsə, mahnı vaxtı bitəndə server özü keçir
function expire() {
  if (state.current && elapsed() > toSeconds(state.current.duration) + 30) {
    console.log('Vaxt bitdi:', state.current.title);
    advance();
  }
}

let searchChain = Promise.resolve(); // sifarişlər yazılma sırası ilə əlavə olunur

function handleMessage(msg, version) {
  const text = (msg.message?.runs || []).map((r) => r.text || '').join('').trim();
  const user = msg.authorName?.simpleText || 'Naməlum';
  const userId = msg.authorExternalChannelId || user;
  const isMod = (msg.authorBadges || []).some((b) =>
    ['OWNER', 'MODERATOR'].includes(b.liveChatAuthorBadgeRenderer?.icon?.iconType));

  if (/^!skip$/i.test(text) && isMod) {
    console.log('!skip:', user);
    return advance();
  }

  const m = text.match(/^!sr\s+(.+)$/i);
  if (!m) return;

  searchChain = searchChain.then(async () => {
    const mine = state.queue.filter((s) => s.userId === userId).length;
    if (mine >= MAX_PER_USER || state.queue.length >= MAX_QUEUE) return;
    const song = await searchSong(m[1].slice(0, 100), version);
    if (!song) return console.log('Tapılmadı:', m[1]);
    const avatar = msg.authorPhoto?.thumbnails?.at(-1)?.url || '';
    state.queue.push({ ...song, id: ++seq, user, userId, avatar });
    console.log(`Növbəyə əlavə edildi: ${song.title} (${user})`);
    if (!state.current) advance();
  }).catch((e) => console.error('Axtarış xətası:', e.message));
}

// ---------- Bot dövrü (hər 4 saniyə) ----------
async function botLoop() {
  let chat = null;
  let errors = 0;
  for (;;) {
    let wait = INTERVAL;
    try {
      if (!chat) {
        const videoId = await findLiveVideo();
        if (videoId) {
          chat = await openChat(videoId);
          Object.assign(state, { live: true, videoId, status: 'Canlıdadır' });
          console.log('Canlı tapıldı:', videoId);
        } else {
          Object.assign(state, { live: false, videoId: null, status: 'Canlı yayım gözlənilir' });
        }
      } else if (!(await readChat(chat))) {
        chat = null;
        console.log('Yayım bitdi');
      }
      errors = 0;
    } catch (e) {
      errors++;
      console.error('Bot xətası:', e.message);
      state.status = 'Xəta: ' + e.message;
      if (errors >= 3) { chat = null; state.live = false; }
      wait = Math.min(INTERVAL * errors, 60000); // YouTube bloklasa, fasiləni artır
    }
    await sleep(wait);
  }
}

// ---------- HTTP server ----------
const publicSong = (s) => s && { id: s.id, videoId: s.videoId, title: s.title, duration: s.duration, thumbnail: s.thumbnail, user: s.user, artist: s.artist, avatar: s.avatar };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  if (url.pathname === '/api/state') {
    expire();
    return json(200, {
      live: state.live,
      status: state.status,
      current: publicSong(state.current),
      queue: state.queue.map(publicSong),
    });
  }

  // Mahnı bitəndə və ya keçiləndə ekran bunu çağırır
  if (url.pathname === '/api/next' && req.method === 'POST') {
    if (PLAYER_KEY && url.searchParams.get('key') !== PLAYER_KEY) return json(403, { ok: false });
    if (state.current && Number(url.searchParams.get('id')) === state.current.id) {
      const reason = url.searchParams.get('reason');
      const code = url.searchParams.get('code') || '';
      console.log(`Keçid sorğusu: ${reason} ${code}, ${Math.round(elapsed())} san, ${state.current.title}`);
      // "bitdi" yalnız mahnı həqiqətən sona yaxındırsa; xəta yalnız açar təyin edilibsə
      const allowed = reason === 'skip'
        || (reason === 'ended' && elapsed() >= toSeconds(state.current.duration) - 15)
        || (reason === 'error' && PLAYER_KEY);
      if (allowed) advance();
    }
    return json(200, { ok: true });
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }

  json(404, { error: 'Tapılmadı' });
});

if (require.main === module) {
  server.listen(PORT, () => console.log('Server işləyir, port ' + PORT));
  if (/^UC[\w-]{22}$/.test(CHANNEL_ID)) botLoop();
  else state.status = 'CHANNEL_ID düzgün deyil və ya yazılmayıb';
}

module.exports = { server, state, findLiveVideo, openChat, readChat, idle: () => searchChain };