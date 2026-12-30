const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = path.join(__dirname, 'players.json');
const HTML_FILE = path.join(__dirname, 'index.html');
const GIST_ID = process.env.GIST_ID || '';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

const DEFAULT_MATCH = {
  venue: 'Pathivara Futsal',
  time: '1:00 PM – 2:00 PM'
};

const clients = new Set();
let isWritingFile = false;
let fileWatchTimer = null;
let gistSaveTimer = null;

async function loadFromGist() {
  if (!GIST_ID || !GITHUB_TOKEN) return;
  try {
    const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'futsal-squad-app'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const gist = await res.json();
    const content = gist.files && gist.files['players.json'] && gist.files['players.json'].content;
    if (content) {
      const parsed = JSON.parse(content);
      isWritingFile = true;
      fs.writeFileSync(DATA_FILE, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
      setTimeout(() => { isWritingFile = false; }, 150);
      console.log('   Cloud sync: loaded saved players.json from GitHub Gist');
    }
  } catch (err) {
    console.error('Failed to load from Gist (falling back to local players.json):', err.message);
  }
}

function scheduleGistSave(state) {
  if (!GIST_ID || !GITHUB_TOKEN) return;
  clearTimeout(gistSaveTimer);
  gistSaveTimer = setTimeout(async () => {
    try {
      const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'futsal-squad-app'
        },
        body: JSON.stringify({
          files: {
            'players.json': {
              content: JSON.stringify(state, null, 2) + '\n'
            }
          }
        })
      });
      if (!res.ok) {
        console.error('Failed to save to Gist:', res.status);
      }
    } catch (err) {
      console.error('Failed to save to Gist:', err.message);
    }
  }, 500);
}

function readState() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return { match: DEFAULT_MATCH, players: parsed, tactics: {} };
    }
    return {
      match: { ...DEFAULT_MATCH, ...(parsed.match || {}) },
      players: Array.isArray(parsed.players) ? parsed.players : [],
      tactics: parsed.tactics && typeof parsed.tactics === 'object' ? parsed.tactics : {}
    };
  } catch (err) {
    console.error('Failed to read players.json:', err.message);
    return { match: DEFAULT_MATCH, players: [], tactics: {} };
  }
}

function writeState(state) {
  isWritingFile = true;
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
  setTimeout(() => {
    isWritingFile = false;
  }, 150);
  scheduleGistSave(state);
}

function broadcast(state) {
  const payload = `data: ${JSON.stringify({ ...state, updatedAt: Date.now() })}\n\n`;
  for (const res of clients) {
    res.write(payload);
  }
}

function readJsonBody(req, callback) {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 20000) req.destroy();
  });
  req.on('end', () => {
    try {
      callback(null, JSON.parse(body || '{}'));
    } catch (err) {
      callback(err);
    }
  });
}

// Watch players.json so manual edits to venue, time, players, or tactics update every screen live
fs.watch(DATA_FILE, () => {
  if (isWritingFile) return;
  clearTimeout(fileWatchTimer);
  fileWatchTimer = setTimeout(() => {
    const state = readState();
    if (state.players.length > 0) {
      broadcast(state);
    }
  }, 120);
});

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Serve main page
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    fs.readFile(HTML_FILE, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Error loading index.html');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      res.end(content);
    });
    return;
  }

  // Get current state
  if (req.method === 'GET' && url.pathname === '/api/players') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache'
    });
    res.end(JSON.stringify({ ...readState(), updatedAt: Date.now() }));
    return;
  }

  // Live SSE stream
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`data: ${JSON.stringify({ ...readState(), updatedAt: Date.now() })}\n\n`);
    clients.add(res);

    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });
    return;
  }

  // Toggle player coming status
  if (req.method === 'POST' && url.pathname === '/api/toggle') {
    readJsonBody(req, (err, data) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request body' }));
        return;
      }

      const { id, coming } = data;
      const state = readState();
      const player = state.players.find((p) => p.id === id);

      if (!player) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Player not found' }));
        return;
      }

      player.coming = typeof coming === 'boolean' ? coming : !player.coming;
      if (!player.coming && state.tactics[id]) {
        delete state.tactics[id];
      }

      writeState(state);
      broadcast(state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, player, ...state }));
    });
    return;
  }

  // Add a new player
  if (req.method === 'POST' && url.pathname === '/api/players/add') {
    readJsonBody(req, (err, data) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request body' }));
        return;
      }

      const name = String(data.name || '').trim().slice(0, 40);
      const position = String(data.position || 'MF').trim().slice(0, 30) || 'MF';
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Player name is required' }));
        return;
      }

      const state = readState();
      const baseId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'player';
      let id = baseId;
      let n = 2;
      while (state.players.some((p) => p.id === id)) {
        id = `${baseId}-${n++}`;
      }

      const leftCount = state.players.filter((p) => p.side === 'left').length;
      const rightCount = state.players.filter((p) => p.side === 'right').length;
      const side = leftCount <= rightCount ? 'left' : 'right';

      const newPlayer = {
        id,
        name,
        position,
        coming: true,
        side,
        avatar: ''
      };

      state.players.push(newPlayer);
      writeState(state);
      broadcast(state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, player: newPlayer, ...state }));
    });
    return;
  }

  // Update player name / position
  if (req.method === 'POST' && url.pathname === '/api/players/update') {
    readJsonBody(req, (err, data) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request body' }));
        return;
      }

      const { id } = data;
      const name = String(data.name || '').trim().slice(0, 40);
      const position = String(data.position || '').trim().slice(0, 30);
      const state = readState();
      const player = state.players.find((p) => p.id === id);

      if (!player) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Player not found' }));
        return;
      }

      if (name) player.name = name;
      if (position) player.position = position;

      writeState(state);
      broadcast(state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, player, ...state }));
    });
    return;
  }

  // Delete a player
  if (req.method === 'POST' && url.pathname === '/api/players/delete') {
    readJsonBody(req, (err, data) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request body' }));
        return;
      }

      const { id } = data;
      const state = readState();
      const before = state.players.length;
      state.players = state.players.filter((p) => p.id !== id);
      if (state.players.length === before) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Player not found' }));
        return;
      }

      delete state.tactics[id];
      writeState(state);
      broadcast(state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...state }));
    });
    return;
  }

  // Update tactics board positions
  if (req.method === 'POST' && url.pathname === '/api/tactics') {
    readJsonBody(req, (err, data) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request body' }));
        return;
      }

      const state = readState();
      const { action, id, x, y, side } = data;

      if (action === 'reset') {
        state.tactics = {};
      } else if (action === 'remove' && id) {
        delete state.tactics[id];
      } else if (action === 'place' && id) {
        const player = state.players.find((p) => p.id === id);
        if (!player) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Player not found' }));
          return;
        }
        const clamp = (v) => Math.max(6, Math.min(94, Math.round(Number(v) * 10) / 10));
        state.tactics[id] = {
          x: clamp(x),
          y: clamp(y),
          side: side === 'right' ? 'right' : 'left'
        };
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid tactics action' }));
        return;
      }

      writeState(state);
      broadcast(state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...state }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

function getLocalIPs() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

loadFromGist().finally(() => {
  server.listen(PORT, HOST, () => {
    console.log(`\n⚽ Futsal Live Roster running!`);
    console.log(`   Local:   http://localhost:${PORT}`);
    const ips = getLocalIPs();
    for (const ip of ips) {
      console.log(`   Network: http://${ip}:${PORT}  (share on same Wi-Fi)`);
    }
    console.log(`\n   Edit players.json anytime to update all connected devices live.\n`);
  });
});
