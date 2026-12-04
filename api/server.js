"use strict";
const express = require("express");
const { Pool } = require("pg");
const jwt = require("jsonwebtoken");
const client = require("prom-client");

const {
  PORT = 3000,
  DB_HOST = "db",
  DB_PORT = 5432,
  DB_NAME,
  DB_USER,
  DB_PASSWORD,
  JWT_SECRET,
  OLLAMA_URL = "http://host.docker.internal:11434",
  OLLAMA_MODEL = "llama3.2",
  OLLAMA_EMBED_MODEL = "all-minilm",
} = process.env;

// ---------- Logging (satu baris JSON per kejadian, tampil di `docker compose logs api`) ----------
function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}

if (!JWT_SECRET || !DB_NAME || !DB_USER || !DB_PASSWORD) {
  log("fatal", "Missing required environment variables (JWT_SECRET, DB_NAME, DB_USER, DB_PASSWORD)");
  process.exit(1);
}

const pool = new Pool({
  host: DB_HOST,
  port: Number(DB_PORT),
  database: DB_NAME,
  user: DB_USER,
  password: DB_PASSWORD,
  max: 10,
  connectionTimeoutMillis: 3000,
});
pool.on("error", (e) => log("error", "idle db client error", { error: e.message }));

// Jalankan fn di dalam satu transaksi dengan app.user_id diisi,
// supaya Row Level Security di PostgreSQL membatasi data ke user ini saja.
async function withUser(userId, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

function isDbDown(err) {
  const code = String(err && err.code || "");
  return ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EAI_AGAIN", "ECONNRESET"].includes(code) ||
    code.startsWith("57P") || code.startsWith("08") ||
    /timeout|terminated|ECONN/i.test(String(err && err.message || ""));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEVELS = ["beginner", "intermediate", "advanced"];
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));

// ---------- Prometheus Metrics ----------
const register = new client.Registry();
client.collectDefaultMetrics({ register, prefix: "speechai_" });

const httpRequestsTotal = new client.Counter({
  name: "speechai_http_requests_total",
  help: "Total HTTP requests",
  labelNames: ["method", "route", "status"],
  registers: [register],
});

const httpRequestDurationMs = new client.Histogram({
  name: "speechai_http_request_duration_ms",
  help: "HTTP request duration in ms",
  labelNames: ["method", "route", "status"],
  buckets: [5, 15, 50, 100, 250, 500, 1000, 3000, 10000],
  registers: [register],
});

// Log & record metrics tiap request (kecuali /health dan /metrics)
app.use((req, res, next) => {
  const t = Date.now();
  res.on("finish", () => {
    const path = req.originalUrl.split("?")[0];
    if (path === "/health" || path === "/metrics") return;
    const ms = Date.now() - t;
    const route = (req.route && req.route.path) ? req.baseUrl + req.route.path : path;
    const labels = { method: req.method, route, status: String(res.statusCode) };
    httpRequestsTotal.inc(labels);
    httpRequestDurationMs.observe(labels, ms);
    log("info", "request", { method: req.method, path, status: res.statusCode, ms, user: req.user && req.user.username });
  });
  next();
});

app.get("/metrics", async (req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

// ---------- Health check ----------
app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", db: "up" });
  } catch (e) {
    log("error", "health check failed: database down", { error: e.message });
    res.status(503).json({ status: "degraded", db: "down" });
  }
});

// ---------- Auth ----------
function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Login required" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (_) {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

function validCredentials(body) {
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!/^[a-zA-Z0-9_]{3,30}$/.test(username)) return { error: "Username must be 3-30 characters: letters, numbers, underscore" };
  if (password.length < 6 || password.length > 100) return { error: "Password must be 6-100 characters" };
  return { username, password };
}

const sign = (u) => jwt.sign({ id: u.id, username: u.username }, JWT_SECRET, { expiresIn: "12h" });

app.post("/api/register", ah(async (req, res) => {
  const v = validCredentials(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const r = await pool.query(
      "INSERT INTO users (username, password_hash) VALUES ($1, crypt($2, gen_salt('bf'))) RETURNING id, username",
      [v.username, v.password]
    );
    res.status(201).json({ token: sign(r.rows[0]), username: r.rows[0].username });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Username already taken" });
    throw e;
  }
}));

app.post("/api/login", ah(async (req, res) => {
  const v = validCredentials(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  const r = await pool.query(
    "SELECT id, username FROM users WHERE username = $1 AND password_hash = crypt($2, password_hash)",
    [v.username, v.password]
  );
  if (!r.rowCount) return res.status(401).json({ error: "Wrong username or password" });
  res.json({ token: sign(r.rows[0]), username: r.rows[0].username });
}));

// ---------- Chats (CRUD) ----------
// Catatan: query di bawah sengaja TIDAK memakai "WHERE user_id = ...".
// Pembatasan per-user dikerjakan oleh RLS di database.
app.get("/api/chats", auth, ah(async (req, res) => {
  const r = await withUser(req.user.id, (c) =>
    c.query("SELECT id, title, updated_at FROM chats ORDER BY updated_at DESC LIMIT 50"));
  res.json(r.rows);
}));

app.post("/api/chats", auth, ah(async (req, res) => {
  let title = "New chat";
  if (req.body && req.body.title !== undefined) {
    title = typeof req.body.title === "string" ? req.body.title.trim() : "";
    if (!title || title.length > 100) return res.status(400).json({ error: "Title must be 1-100 characters" });
  }
  const r = await withUser(req.user.id, (c) =>
    c.query("INSERT INTO chats (user_id, title) VALUES ($1, $2) RETURNING id, title, updated_at", [req.user.id, title]));
  res.status(201).json(r.rows[0]);
}));

app.get("/api/chats/:id", auth, ah(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid chat id" });
  const out = await withUser(req.user.id, async (c) => {
    const chat = await c.query("SELECT id, title, updated_at FROM chats WHERE id = $1", [req.params.id]);
    if (!chat.rowCount) return null;
    const msgs = await c.query("SELECT id, role, content, created_at FROM messages WHERE chat_id = $1 ORDER BY id", [req.params.id]);
    return { ...chat.rows[0], messages: msgs.rows };
  });
  if (!out) return res.status(404).json({ error: "Chat not found" });
  res.json(out);
}));

app.patch("/api/chats/:id", auth, ah(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid chat id" });
  const title = req.body && typeof req.body.title === "string" ? req.body.title.trim() : "";
  if (!title || title.length > 100) return res.status(400).json({ error: "Title must be 1-100 characters" });
  const r = await withUser(req.user.id, (c) =>
    c.query("UPDATE chats SET title = $1, updated_at = now() WHERE id = $2 RETURNING id, title, updated_at", [title, req.params.id]));
  if (!r.rowCount) return res.status(404).json({ error: "Chat not found" });
  res.json(r.rows[0]);
}));

app.delete("/api/chats/:id", auth, ah(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid chat id" });
  const n = await withUser(req.user.id, async (c) => {
    await c.query("DELETE FROM messages WHERE chat_id = $1", [req.params.id]);
    const r = await c.query("DELETE FROM chats WHERE id = $1", [req.params.id]);
    return r.rowCount;
  });
  if (!n) return res.status(404).json({ error: "Chat not found" });
  res.status(204).end();
}));

// ---------- Vector Embedding & Knowledge Base (pgvector) ----------
// ---------- Vector Embedding & Knowledge Base (pgvector + Ollama) ----------
async function embedText(text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(`${OLLAMA_URL}/api/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: OLLAMA_EMBED_MODEL, prompt: String(text || "") }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("Ollama embeddings replied " + r.status);
    const data = await r.json();
    if (!Array.isArray(data.embedding) || !data.embedding.length) {
      throw new Error("Invalid embedding response from Ollama");
    }
    return "[" + data.embedding.join(",") + "]";
  } finally {
    clearTimeout(timer);
  }
}

const KNOWLEDGE_SEED = [
  {
    title: "Job Interview: Tell Me About Yourself",
    category: "Career",
    content: "Use Present Simple for your current role, Present Perfect for experience, and mention one key achievement. Example: I have worked in software development for two years, focusing on backend APIs.",
    sample_question: "Tell me about yourself and why you are interested in this role."
  },
  {
    title: "University & College Campus Life",
    category: "Education",
    content: "Talk about your major, favorite classes, group assignments, or campus activities. Useful phrases: 'I am majoring in...', 'My favorite course this semester is...', 'I am working on a group project about...'.",
    sample_question: "What are you studying in college, and how are your classes going this semester?"
  },
  {
    title: "Ordering at a Cafe or Restaurant",
    category: "Daily Life",
    content: "Use polite modals like 'Could I have...' or 'I would like...' instead of 'I want'. Example: Could I have an iced latte with oat milk, please?",
    sample_question: "Hi, welcome! What can I get started for you today?"
  },
  {
    title: "Airport, Hotel & Travel Check-in",
    category: "Travel",
    content: "Key phrases: 'I have a reservation under...', 'Where is the boarding gate?', 'Could I get a window seat?'. Use polite questions when asking for directions.",
    sample_question: "Good morning! May I see your passport and booking confirmation?"
  },
  {
    title: "Talking About Past Experiences (Past Tense)",
    category: "Grammar",
    content: "Use Past Simple (went, saw, worked) for finished events with a specific time like 'yesterday' or 'last year'. Avoid mixing present verbs like 'Yesterday I go'.",
    sample_question: "What did you do last weekend that you really enjoyed?"
  },
  {
    title: "Making Polite Requests at Work",
    category: "Workplace",
    content: "Soften requests using 'Would you mind...', 'Could you please...', or 'I was wondering if...'. Example: Could you please review my pull request when you have a moment?",
    sample_question: "Sure, I have a few minutes now. What do you need help with?"
  },
  {
    title: "Expressing Opinions & Agreeing Politely",
    category: "Discussion",
    content: "Start with 'In my opinion...', 'I tend to think that...', or 'I see your point, however...'. Give one clear reason using 'because' or 'since'.",
    sample_question: "Do you prefer working remotely or in an office, and why?"
  },
  {
    title: "Small Talk & Weekend Plans (Future Tense)",
    category: "Daily Life",
    content: "Use 'going to' for decided plans (I am going to visit my family) and 'will' for spontaneous decisions or predictions.",
    sample_question: "Hey! How has your week been going? Any plans for the weekend?"
  },
  {
    title: "Explaining a Technical Project Clearly",
    category: "Career",
    content: "Structure explanations simply: Problem, Solution, and Result. Example: We built a containerized API with PostgreSQL to keep user data isolated and secure.",
    sample_question: "Can you walk me through a recent project you are proud of?"
  }
];

async function seedKnowledge() {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await pool.query("SELECT count(*)::int AS n FROM knowledge_items");
      if (r.rows[0].n === 0) {
        for (const item of KNOWLEDGE_SEED) {
          const vec = await embedText(`${item.title}. ${item.category}. ${item.content}`);
          await pool.query(
            "INSERT INTO knowledge_items (title, category, content, sample_question, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
            [item.title, item.category, item.content, item.sample_question, vec]
          );
        }
        log("info", "seeded knowledge_items with Ollama embeddings", { count: KNOWLEDGE_SEED.length, model: OLLAMA_EMBED_MODEL });
      }
      return true;
    } catch (e) {
      log("warn", "waiting to seed knowledge_items", { attempt: attempt + 1, error: e.message });
      await new Promise(res => setTimeout(res, 2000));
    }
  }
  return false;
}

async function searchKnowledge(queryText, limit = 3) {
  await seedKnowledge();
  const vec = await embedText(queryText);
  const r = await pool.query(
    `SELECT id, title, category, content, sample_question,
            round((1 - (embedding <=> $1::vector))::numeric, 3) AS similarity
     FROM knowledge_items
     ORDER BY embedding <=> $1::vector
     LIMIT $2`,
    [vec, limit]
  );
  return r.rows;
}

app.get("/api/recommendations", auth, ah(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 300) : "";
  if (!q) {
    const r = await pool.query("SELECT id, title, category, content, sample_question, 1.0 AS similarity FROM knowledge_items ORDER BY id LIMIT 4");
    return res.json({ items: r.rows });
  }
  const items = await searchKnowledge(q, 3);
  res.json({ items });
}));

// ---------- Kirim pesan & minta balasan AI ----------
async function askOllama(messages, level, topic, ragContext = []) {
  const ctxText = ragContext.length
    ? "\nRelevant learning tips from our knowledge base:\n" + ragContext.map(k => `- ${k.title}: ${k.content}`).join("\n")
    : "";
  const system = `You are a friendly English conversation partner for an Indonesian learner at ${level} level.
Rules:
- Reply in 1-3 short sentences, natural spoken English, no lists, no emojis.
- Always end with one easy follow-up question so the learner keeps talking.
- If the learner made a grammar or word-choice mistake, add a new final line starting with "Fix:" that shows the corrected sentence and a very short reason. If there was no mistake, do not add a Fix line.
- Never write in Indonesian unless the learner is clearly stuck, then give one short hint.
${topic ? "- Conversation topic: " + topic + "." : "- Start with small talk if there is no topic."}${ctxText}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const r = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: OLLAMA_MODEL, stream: false, messages: [{ role: "system", content: system }, ...messages] }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("Ollama replied " + r.status);
    const data = await r.json();
    return String(data.message.content).trim();
  } finally {
    clearTimeout(timer);
  }
}

app.post("/api/chats/:id/messages", auth, ah(async (req, res) => {
  const id = req.params.id;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid chat id" });

  const body = req.body || {};
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (!content) return res.status(400).json({ error: "Message cannot be empty" });
  if (content.length > 2000) return res.status(400).json({ error: "Message is too long (max 2000 characters)" });
  const level = LEVELS.includes(body.level) ? body.level : "intermediate";
  const topic = typeof body.topic === "string" ? body.topic.trim().slice(0, 100) : "";

  // 1) ambil riwayat (RLS memastikan chat ini milik user)
  const past = await withUser(req.user.id, async (c) => {
    const chat = await c.query("SELECT id FROM chats WHERE id = $1", [id]);
    if (!chat.rowCount) return null;
    const m = await c.query("SELECT role, content FROM messages WHERE chat_id = $1 ORDER BY id DESC LIMIT 12", [id]);
    return m.rows.reverse();
  });
  if (!past) return res.status(404).json({ error: "Chat not found" });

  // 2) cari konteks relevan dari pgvector + minta balasan ke Ollama (di luar transaksi DB)
  let ragContext = [];
  try {
    ragContext = await searchKnowledge(`${topic} ${content}`, 2);
  } catch (e) {
    log("warn", "vector search skipped", { error: e.message });
  }

  let reply;
  try {
    reply = await askOllama([...past, { role: "user", content }], level, topic, ragContext);
  } catch (e) {
    log("error", "ollama request failed", { error: e.message, url: OLLAMA_URL });
    return res.status(502).json({ error: "AI service is unavailable. Is Ollama running?" });
  }

  // 3) simpan pesan user + balasan AI
  await withUser(req.user.id, async (c) => {
    await c.query(
      "INSERT INTO messages (chat_id, user_id, role, content) VALUES ($1::uuid, $2::uuid, 'user', $3), ($1::uuid, $2::uuid, 'assistant', $4)",
      [id, req.user.id, content, reply]
    );
    await c.query(
      "UPDATE chats SET title = CASE WHEN title = 'New chat' THEN left($2::text, 50) ELSE title END, updated_at = now() WHERE id = $1::uuid",
      [id, content]
    );
  });
  res.json({ reply });
}));

// ---------- 404 & error handler ----------
app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err.status && err.status < 500) return res.status(err.status).json({ error: "Bad request" });
  if (isDbDown(err)) {
    log("error", "database unavailable", { error: err.message, code: err.code });
    return res.status(503).json({ error: "Database unavailable. Please try again in a moment." });
  }
  log("error", "unhandled error", { error: err.message, stack: err.stack });
  res.status(500).json({ error: "Internal server error" });
});

const server = app.listen(PORT, () => {
  log("info", "api started", { port: Number(PORT), ollama: OLLAMA_URL, model: OLLAMA_MODEL });
  seedKnowledge();
});

function shutdown(sig) {
  log("info", "shutting down", { signal: sig });
  server.close(() => pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));