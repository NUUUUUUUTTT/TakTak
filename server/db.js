const { Pool } = require('pg');
const crypto = require('crypto');

let pool = null;

async function initDB(databaseUrl) {
  pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  });

  // Test connection
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        public_key TEXT NOT NULL,
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS chats (
        id SERIAL PRIMARY KEY,
        name TEXT,
        is_group BOOLEAN NOT NULL DEFAULT FALSE,
        created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS chat_members (
        chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        username TEXT NOT NULL,
        joined_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
        PRIMARY KEY (chat_id, username)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id SERIAL PRIMARY KEY,
        chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        from_user TEXT NOT NULL,
        encrypted_payload TEXT NOT NULL,
        message_type TEXT NOT NULL DEFAULT 'text',
        timestamp BIGINT NOT NULL
      )
    `);

    await client.query('CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, timestamp)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(username)');

    console.log('[db] PostgreSQL connected & schema ready');
  } finally {
    client.release();
  }
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
}

async function createUser(username, publicKey, salt, passwordHash) {
  const { rows } = await pool.query(
    'INSERT INTO users (username, public_key, salt, password_hash) VALUES ($1, $2, $3, $4) RETURNING id',
    [username, publicKey, salt, passwordHash]
  );
  return rows[0].id;
}

async function authenticateUser(username, password) {
  const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
  if (!rows.length) return null;
  const user = rows[0];
  const hash = hashPassword(password, user.salt);
  if (hash !== user.password_hash) return null;
  return { username: user.username, publicKey: user.public_key };
}

async function getAllUsers() {
  const { rows } = await pool.query('SELECT username, public_key FROM users');
  return rows;
}

async function getUserByUsername(username) {
  const { rows } = await pool.query('SELECT username FROM users WHERE username = $1', [username]);
  return rows[0] || null;
}

async function findOrCreatePrivateChat(user1, user2) {
  const { rows } = await pool.query(`
    SELECT c.id FROM chats c
    JOIN chat_members cm1 ON c.id = cm1.chat_id
    JOIN chat_members cm2 ON c.id = cm2.chat_id
    WHERE c.is_group = FALSE AND cm1.username = $1 AND cm2.username = $2
  `, [user1, user2]);
  if (rows.length) return rows[0].id;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('INSERT INTO chats (name, is_group) VALUES (NULL, FALSE) RETURNING id');
    const chatId = r.rows[0].id;
    await client.query('INSERT INTO chat_members (chat_id, username) VALUES ($1, $2)', [chatId, user1]);
    await client.query('INSERT INTO chat_members (chat_id, username) VALUES ($1, $2)', [chatId, user2]);
    await client.query('COMMIT');
    return chatId;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function createGroupChat(name, members) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('INSERT INTO chats (name, is_group) VALUES ($1, TRUE) RETURNING id', [name || null]);
    const chatId = r.rows[0].id;
    for (const member of members) {
      await client.query('INSERT INTO chat_members (chat_id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING', [chatId, member]);
    }
    await client.query('COMMIT');
    return chatId;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function getUserChats(username) {
  const { rows } = await pool.query(`
    SELECT c.id, c.name, c.is_group
    FROM chats c
    JOIN chat_members cm ON c.id = cm.chat_id
    WHERE cm.username = $1
    ORDER BY c.id DESC
  `, [username]);
  return rows;
}

async function getChatMembers(chatId) {
  const { rows } = await pool.query('SELECT username FROM chat_members WHERE chat_id = $1', [chatId]);
  return rows.map(r => r.username);
}

async function saveMessage(chatId, fromUser, encryptedPayload, messageType, timestamp) {
  const { rows } = await pool.query(
    'INSERT INTO messages (chat_id, from_user, encrypted_payload, message_type, timestamp) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [chatId, fromUser, encryptedPayload, messageType || 'text', timestamp]
  );
  return rows[0].id;
}

async function getMessages(chatId, limit = 50) {
  const { rows } = await pool.query(
    'SELECT * FROM messages WHERE chat_id = $1 ORDER BY timestamp DESC LIMIT $2',
    [chatId, limit]
  );
  return rows.reverse();
}

module.exports = {
  initDB,
  hashPassword,
  createUser,
  authenticateUser,
  getAllUsers,
  getUserByUsername,
  findOrCreatePrivateChat,
  createGroupChat,
  getUserChats,
  getChatMembers,
  saveMessage,
  getMessages,
};
