require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// --- MIME types ---
const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.webm': 'audio/webm', '.mp4': 'video/mp4',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

const CLIENT_DIR = path.join(__dirname, '..', 'client');

// --- HTTP server ---
const server = http.createServer(async (req, res) => {
  // Health check
  if (req.url === '/health') {
    const users = await db.getAllUsers();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, users: users.length }));
  }

  // File upload (POST /upload)
  if (req.url === '/upload' && req.method === 'POST') {
    return handleUpload(req, res);
  }

  // File download (GET /files/:filename)
  if (req.url.startsWith('/files/')) {
    const filename = path.basename(req.url.slice(7));
    const filePath = path.join(UPLOAD_DIR, filename);
    if (fs.existsSync(filePath)) {
      const ext = path.extname(filename);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${filename}"`,
      });
      return fs.createReadStream(filePath).pipe(res);
    }
    res.writeHead(404);
    return res.end('Not found');
  }

  // Static files
  let filePath = path.join(CLIENT_DIR, req.url === '/' ? 'index.html' : req.url);
  const ext = path.extname(filePath);
  const mime = MIME[ext] || 'application/octet-stream';
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
});

// --- File upload handler ---
function handleUpload(req, res) {
  const chunks = [];
  let totalSize = 0;
  const MAX_SIZE = 50 * 1024 * 1024; // 50MB

  req.on('data', (chunk) => {
    totalSize += chunk.length;
    if (totalSize > MAX_SIZE) {
      req.destroy();
      res.writeHead(413);
      res.end('File too large');
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const contentType = req.headers['content-type'] || '';

    if (contentType.includes('multipart/form-data')) {
      // Parse simple multipart
      const boundary = contentType.split('boundary=')[1];
      if (!boundary) { res.writeHead(400); return res.end('No boundary'); }

      const boundaryBuf = Buffer.from('--' + boundary);
      const start = body.indexOf(boundaryBuf) + boundaryBuf.length + 2; // skip \r\n
      const headerEnd = body.indexOf('\r\n\r\n', start);
      const headerStr = body.slice(start, headerEnd).toString();
      const contentDispMatch = headerStr.match(/filename="(.+?)"/);
      const filename = contentDispMatch ? contentDispMatch[1] : `file_${Date.now()}`;
      const dataStart = headerEnd + 4;
      const dataEnd = body.lastIndexOf(boundaryBuf) - 2; // skip \r\n

      const fileData = body.slice(dataStart, dataEnd);
      const safeName = crypto.randomBytes(8).toString('hex') + '_' + filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      fs.writeFileSync(path.join(UPLOAD_DIR, safeName), fileData);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, filename: safeName, url: `/files/${safeName}`, size: fileData.length }));
    } else {
      // Raw binary upload with X-Filename header
      const filename = req.headers['x-filename'] || `file_${Date.now()}`;
      const safeName = crypto.randomBytes(8).toString('hex') + '_' + filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      fs.writeFileSync(path.join(UPLOAD_DIR, safeName), body);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, filename: safeName, url: `/files/${safeName}`, size: body.length }));
    }
  });

  req.on('error', (err) => {
    res.writeHead(500);
    res.end('Upload failed');
  });
}

// --- WebSocket server ---
const wss = new WebSocketServer({ server });
const online = new Map();

wss.on('connection', (ws) => {
  let currentUser = null;

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' }));
      return;
    }

    try {
      switch (msg.type) {
        case 'register': {
          const { username, publicKey, salt, passwordHash } = msg;
          if (!username || !publicKey || !salt || !passwordHash) {
            ws.send(JSON.stringify({ type: 'error', message: 'Missing fields' }));
            return;
          }
          const existing = await db.getUserByUsername(username);
          if (existing) {
            ws.send(JSON.stringify({ type: 'error', message: 'Username taken' }));
            return;
          }
          await db.createUser(username, publicKey, salt, passwordHash);
          ws.send(JSON.stringify({ type: 'register-ok' }));
          console.log(`[+] Registered: ${username}`);
          break;
        }

        case 'login': {
          const { username, password } = msg;
          const userByName = await db.getUserByUsername(username);
          if (!userByName) {
            ws.send(JSON.stringify({ type: 'error', message: 'User not found' }));
            return;
          }
          // Verify password if provided
          if (password) {
            const authed = await db.authenticateUser(username, password);
            if (!authed) {
              ws.send(JSON.stringify({ type: 'error', message: 'Invalid password' }));
              return;
            }
          }
          currentUser = username;
          online.set(currentUser, ws);

          const allUsers = await db.getAllUsers();
          const users = allUsers.filter(u => u.username !== currentUser);
          const userChats = await db.getUserChats(currentUser);
          const chats = [];
          for (const c of userChats) {
            const members = await db.getChatMembers(c.id);
            chats.push({
              id: c.id,
              name: c.name || null,
              isGroup: !!c.is_group,
              members,
            });
          }

          ws.send(JSON.stringify({ type: 'login-ok', username: currentUser, users, chats }));
          broadcast({ type: 'user-online', username: currentUser }, ws);
          console.log(`[*] Online: ${currentUser} (${online.size} total)`);
          break;
        }

        case 'message': {
          if (!currentUser) return;
          const { to, chatId, encryptedPayload, messageType } = msg;
          const timestamp = Date.now();
          const targetChatId = chatId || await db.findOrCreatePrivateChat(currentUser, to);

          await db.saveMessage(targetChatId, currentUser, encryptedPayload, messageType || 'text', timestamp);
          const members = await db.getChatMembers(targetChatId);

          const envelope = {
            type: 'message', chatId: targetChatId, from: currentUser,
            encryptedPayload, messageType: messageType || 'text', timestamp,
          };

          for (const member of members) {
            if (member !== currentUser) {
              const sock = online.get(member);
              if (sock && sock.readyState === 1) sock.send(JSON.stringify(envelope));
            }
          }

          ws.send(JSON.stringify({ ...envelope, type: 'message-sent', tempId: msg.tempId || null }));
          break;
        }

        case 'create-chat': {
          if (!currentUser) return;
          const { name, members } = msg;
          if (!members || !Array.isArray(members)) {
            ws.send(JSON.stringify({ type: 'error', message: 'members required' }));
            return;
          }
          const allMembers = [currentUser, ...members.filter(m => m !== currentUser)];
          const chatId = await db.createGroupChat(name || null, allMembers);
          const chat = { id: chatId, name: name || null, isGroup: true, members: allMembers };
          for (const member of allMembers) {
            const sock = online.get(member);
            if (sock && sock.readyState === 1) sock.send(JSON.stringify({ type: 'chat-created', chat }));
          }
          break;
        }

        case 'get-users': {
          const allUsers = await db.getAllUsers();
          const users = allUsers.filter(u => u.username !== currentUser);
          ws.send(JSON.stringify({ type: 'user-list', users }));
          break;
        }

        case 'get-messages': {
          if (!currentUser) return;
          const { chatId } = msg;
          const messages = await db.getMessages(chatId, 100);
          ws.send(JSON.stringify({ type: 'messages', chatId, messages }));
          break;
        }

        case 'get-public-key': {
          if (!currentUser) return;
          const { username } = msg;
          const userByName = await db.getUserByUsername(username);
          if (userByName) {
            const allUsers = await db.getAllUsers();
            const full = allUsers.find(u => u.username === username);
            ws.send(JSON.stringify({ type: 'public-key', username, publicKey: full ? full.public_key : null }));
          } else {
            ws.send(JSON.stringify({ type: 'public-key', username, publicKey: null }));
          }
          break;
        }

        case 'typing': {
          if (!currentUser) return;
          const { chatId } = msg;
          const members = await db.getChatMembers(chatId);
          for (const member of members) {
            if (member !== currentUser) {
              const sock = online.get(member);
              if (sock && sock.readyState === 1) sock.send(JSON.stringify({ type: 'typing', chatId, from: currentUser }));
            }
          }
          break;
        }

        default:
          ws.send(JSON.stringify({ type: 'error', message: 'Unknown type' }));
      }
    } catch (err) {
      console.error(`[ws] error handling ${msg.type}:`, err.message);
      ws.send(JSON.stringify({ type: 'error', message: 'Server error' }));
    }
  });

  ws.on('close', () => {
    if (currentUser) {
      online.delete(currentUser);
      broadcast({ type: 'user-offline', username: currentUser });
      console.log(`[-] Offline: ${currentUser} (${online.size} total)`);
    }
  });
});

function broadcast(msg, exclude) {
  const data = JSON.stringify(msg);
  for (const [, sock] of online) {
    if (sock !== exclude && sock.readyState === 1) sock.send(data);
  }
}

// --- Start ---
async function start() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('DATABASE_URL not set. Using local SQLite fallback...');
    console.error('Set DATABASE_URL in .env for PostgreSQL.');
  }
  await db.initDB(dbUrl || 'postgresql://localhost:5432/taktak');
  server.listen(PORT, () => {
    console.log(`\n  ╔═══════════════════════════════╗`);
    console.log(`  ║   "tak tak" — server running  ║`);
    console.log(`  ║   http://localhost:${PORT}        ║`);
    console.log(`  ╚═══════════════════════════════╝\n`);
  });
}

start();
