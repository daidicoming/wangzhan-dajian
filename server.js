"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
};

/* ---------- PostgreSQL（无 DATABASE_URL 时排行榜不可用，游戏照常） ---------- */
let pool = null;
let dbReady = null;
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require("pg");
    const url = process.env.DATABASE_URL;
    const wantSsl =
      /sslmode=(require|verify-ca|verify-full)/i.test(url) ||
      process.env.PGSSLMODE === "require" ||
      process.env.PGSSL === "true";
    pool = new Pool({
      connectionString: url,
      ssl: wantSsl ? { rejectUnauthorized: false } : false,
      max: 5,
    });
    pool.on("error", (e) => console.error("pg pool error:", e.message));
    dbReady = pool
      .query(
        `CREATE TABLE IF NOT EXISTS leaderboard (
           device_id text PRIMARY KEY,
           nickname text NOT NULL,
           level int NOT NULL,
           stars int NOT NULL,
           score int NOT NULL DEFAULT 0,
           updated_at timestamptz NOT NULL DEFAULT now()
         )`
      )
      .then(() => true)
      .catch((e) => {
        console.error("leaderboard init failed:", e.message);
        return false;
      });
  } catch (e) {
    console.error("pg unavailable:", e.message);
    pool = null;
  }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/* 限流：device 每分钟 6 次、IP 每分钟 30 次 */
const hits = new Map();
function rateLimited(key, limit) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 60000);
  if (arr.length >= limit) {
    hits.set(key, arr);
    return true;
  }
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 10000) hits.clear();
  return false;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validInt(v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max;
}

async function handleLeaderboard(req, res, query) {
  if (!pool || !(await dbReady)) {
    return sendJson(res, 503, { error: "leaderboard unavailable" });
  }
  try {
    if (req.method === "GET") {
      let limit = parseInt(query.get("limit") || "50", 10);
      if (!Number.isInteger(limit)) limit = 50;
      limit = Math.min(50, Math.max(1, limit));
      const r = await pool.query(
        `SELECT nickname, level, stars, score, updated_at
           FROM leaderboard
          ORDER BY level DESC, stars DESC, score DESC, updated_at ASC
          LIMIT $1`,
        [limit]
      );
      const out = { leaderboard: r.rows };
      const deviceId = query.get("device_id") || "";
      if (UUID_RE.test(deviceId)) {
        const me = await pool.query(
          `SELECT nickname, level, stars, score, updated_at,
                  (SELECT COUNT(*)::int + 1 FROM leaderboard o
                    WHERE (o.level, o.stars, o.score) > (leaderboard.level, leaderboard.stars, leaderboard.score)) AS rank
             FROM leaderboard WHERE device_id = $1`,
          [deviceId]
        );
        out.me = me.rows[0] || null;
      }
      return sendJson(res, 200, out);
    }
    if (req.method === "POST") {
      const ip =
        (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
        req.socket.remoteAddress ||
        "unknown";
      if (rateLimited("ip:" + ip, 30)) return sendJson(res, 429, { error: "too many requests" });

      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) return sendJson(res, 413, { error: "body too large" });
      }
      let data;
      try {
        data = JSON.parse(raw || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid json" });
      }
      const deviceId = typeof data.device_id === "string" ? data.device_id.trim() : "";
      if (!UUID_RE.test(deviceId)) return sendJson(res, 400, { error: "device_id must be a UUID" });
      if (rateLimited("device:" + deviceId, 6)) return sendJson(res, 429, { error: "too many requests" });
      const nickname = typeof data.nickname === "string" ? data.nickname.trim() : "";
      if ([...nickname].length < 2 || [...nickname].length > 12) {
        return sendJson(res, 400, { error: "nickname must be 2-12 characters" });
      }
      if (!validInt(data.level, 1, 1000)) return sendJson(res, 400, { error: "level must be 1-1000" });
      if (!validInt(data.stars, 0, 3000)) return sendJson(res, 400, { error: "stars must be 0-3000" });
      if (data.stars > data.level * 3) return sendJson(res, 400, { error: "stars exceeds level*3" });
      const score = data.score === undefined ? 0 : data.score;
      if (!validInt(score, 0, 10000000)) return sendJson(res, 400, { error: "score must be 0-10000000" });

      const r = await pool.query(
        `INSERT INTO leaderboard (device_id, nickname, level, stars, score)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (device_id) DO UPDATE SET
           nickname = EXCLUDED.nickname,
           level = GREATEST(leaderboard.level, EXCLUDED.level),
           stars = GREATEST(leaderboard.stars, EXCLUDED.stars),
           score = GREATEST(leaderboard.score, EXCLUDED.score),
           updated_at = now()
         RETURNING nickname, level, stars, score, updated_at`,
        [deviceId, nickname, data.level, data.stars, score]
      );
      return sendJson(res, 200, { ok: true, entry: r.rows[0] });
    }
    return sendJson(res, 405, { error: "method not allowed" });
  } catch (e) {
    console.error("leaderboard error:", e.message);
    return sendJson(res, 503, { error: "leaderboard unavailable" });
  }
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch {
    return sendJson(res, 400, { error: "bad request" });
  }
  if (pathname === "/api/leaderboard") return handleLeaderboard(req, res, new URL(req.url, "http://localhost").searchParams);
  if (pathname.startsWith("/api/")) return sendJson(res, 404, { error: "not found" });

  const entry = STATIC[pathname];
  if (!entry || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }
  fs.readFile(path.join(ROOT, entry[0]), (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not Found");
    }
    res.writeHead(200, {
      "Content-Type": entry[1],
      "Content-Length": buf.length,
      "Cache-Control": entry[0] === "index.html" ? "no-cache" : "public, max-age=3600",
    });
    res.end(req.method === "HEAD" ? undefined : buf);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`haoxiangxiaochuni listening on 0.0.0.0:${PORT}, leaderboard ${pool ? "enabled" : "unavailable (no DATABASE_URL)"}`);
});
