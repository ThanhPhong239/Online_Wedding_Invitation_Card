const express = require("express");
const session = require("express-session");
const MySQLStore = require("express-mysql-session")(session);
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");

require("dotenv").config();

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
const VALID_SIDES = new Set(["groom", "bride"]);
const rawAdminPath = (process.env.ADMIN_PATH || "/admin").trim().replace(/^\/+|\/+$/g, "");
const ADMIN_PATH = rawAdminPath && !["api", "invite", "groom", "bride"].includes(rawAdminPath.toLowerCase())
  ? `/${rawAdminPath}`
  : "/admin";

const db = require("./database");

const rateLimitMap = new Map();
function checkRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const record = rateLimitMap.get(key);
  if (!record || now > record.resetTime) {
    if (!record && rateLimitMap.size >= 10000) {
      const oldestKey = rateLimitMap.keys().next().value;
      if (oldestKey !== undefined) rateLimitMap.delete(oldestKey);
    }
    rateLimitMap.set(key, { count: 1, resetTime: now + windowMs });
    return 1 <= limit;
  }
  record.count++;
  return record.count <= limit;
}

const rateLimitCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, record] of rateLimitMap.entries()) {
    if (now > record.resetTime) rateLimitMap.delete(key);
  }
}, 60000);
rateLimitCleanup.unref();

const inviteStreams = new Map();
const adminStreams = new Map();

function initSseResponse(req, res) {
  req.setTimeout?.(0);
  res.setTimeout?.(0);
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
}

function writeSseEvent(res, eventName, payload) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function registerSseClient(streamMap, key, req, res) {
  let clients = streamMap.get(key);
  if (!clients) {
    clients = new Set();
    streamMap.set(key, clients);
  }
  clients.add(res);

  const cleanup = () => {
    const set = streamMap.get(key);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) {
      streamMap.delete(key);
    }
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

function broadcastSse(streamMap, key, eventName, payload) {
  const clients = streamMap.get(key);
  if (!clients || clients.size === 0) return;
  for (const clientRes of Array.from(clients)) {
    if (!writeSseEvent(clientRes, eventName, payload)) {
      clients.delete(clientRes);
    }
  }
  if (clients.size === 0) {
    streamMap.delete(key);
  }
}

function broadcastToInvite(token, eventName, payload) {
  if (!token) return;
  broadcastSse(inviteStreams, String(token).toLowerCase(), eventName, payload);
}

function broadcastToAdmin(side, eventName, payload) {
  if (!VALID_SIDES.has(side)) return;
  broadcastSse(adminStreams, side, eventName, payload);
}

const sseHeartbeatTimer = setInterval(() => {
  for (const streamMap of [inviteStreams, adminStreams]) {
    for (const [key, clients] of streamMap.entries()) {
      for (const clientRes of Array.from(clients)) {
        if (clientRes.writableEnded || clientRes.destroyed) {
          clients.delete(clientRes);
          continue;
        }
        try {
          clientRes.write(": ping\n\n");
        } catch {
          clients.delete(clientRes);
        }
      }
      if (clients.size === 0) {
        streamMap.delete(key);
      }
    }
  }
}, 25000);
sseHeartbeatTimer.unref();

function sanitizeText(str) {
  return typeof str === "string" ? str.trim() : "";
}

function parseBooleanFlag(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function safeEqual(input, expected) {
  if (typeof input !== "string" || typeof expected !== "string" || !expected) return false;
  const hashA = crypto.createHash("sha256").update(input, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getRequestBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const rawHost = String(req.get("host") || "").trim();
  const safeHost = /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(rawHost) ? rawHost : `localhost:${PORT}`;
  const proto = req.protocol === "https" ? "https" : "http";
  return `${proto}://${safeHost}`;
}

function buildInviteLink(req, token) {
  return `${getRequestBaseUrl(req)}/invite/${token}`;
}

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'"
].join("; ");

app.use((req, res, next) => {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Content-Security-Policy", CSP_HEADER);
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "16kb" }));
app.use(express.urlencoded({ extended: false, limit: "16kb" }));

const NOT_FOUND_HTML_PATH = path.join(PUBLIC_DIR, "404.html");

function sendNotFoundPage(res) {
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  return res.status(404).sendFile(NOT_FOUND_HTML_PATH);
}

app.use((req, res, next) => {
  const reqPath = req.path.toLowerCase();
  if (
    reqPath === "/admin.html" ||
    reqPath === "/guests.html" ||
    reqPath === "/404.html" ||
    reqPath === "/manifest.webmanifest" ||
    reqPath === "/guests.webmanifest" ||
    (ADMIN_PATH.toLowerCase() !== "/admin" && (reqPath === "/admin" || reqPath === "/admin/"))
  ) {
    return sendNotFoundPage(res);
  }
  next();
});

async function sendManifest(res, fileName, overrides) {
  try {
    const raw = await fs.promises.readFile(path.join(PUBLIC_DIR, fileName), "utf8");
    const manifest = { ...JSON.parse(raw), ...overrides };
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    return res.send(JSON.stringify(manifest));
  } catch (err) {
    console.error("SERVE MANIFEST ERROR:", err);
    return sendNotFoundPage(res);
  }
}

app.use(
  express.static(PUBLIC_DIR, {
    maxAge: process.env.NODE_ENV === "production" ? "1d" : 0,
    setHeaders(res, file) {
      if (/asset\.[a-f0-9]{12}\.(mp3|jpg|jfif|webp|png|avif)$/i.test(file)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (/\.(html|css|js|webmanifest)$/i.test(file)) {
        res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
      } else if (process.env.NODE_ENV === "production" && /\.(webp|jpg|jpeg|png|avif|svg|ico)$/i.test(file)) {
        res.setHeader("Cache-Control", "public, max-age=604800");
      }
    },
    etag: true
  })
);

app.param("token", (req, res, next, token) => {
  if (req.path.startsWith("/api/") && !/^[a-f0-9]{32}$/i.test(token)) {
    return res.status(404).json({ success: false, message: "Link thiệp không hợp lệ." });
  }
  next();
});

function getClientIp(req) {
  const cfIp = (req.get("cf-connecting-ip") || "").trim();
  if (cfIp && req.get("cf-ray") && net.isIP(cfIp)) {
    return cfIp;
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

app.use("/api", (req, res, next) => {
  const ip = getClientIp(req);

  if (req.path.startsWith("/admin") && !["GET", "HEAD", "OPTIONS"].includes(req.method) && req.get("X-Requested-With") !== "fetch") {
    return res.status(403).json({ success: false, message: "Yêu cầu không hợp lệ (CSRF)." });
  }

  if (req.path === "/admin/login" && req.method === "POST") {
    if (!checkRateLimit(`login_${ip}`, 15, 5 * 60 * 1000)) {
      res.setHeader("Retry-After", "300");
      return res.status(429).json({
        success: false,
        message: "Quá nhiều lần thử đăng nhập. Vui lòng chờ 5 phút."
      });
    }
    return next();
  }

  if (req.path.startsWith("/admin")) {
    const isRead = req.method === "GET" || req.method === "HEAD";
    const key = `admin_${ip}_${isRead ? "read" : "write"}`;
    const limit = isRead ? 180 : 120;
    if (!checkRateLimit(key, limit, 60000)) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({ success: false, message: "Quá nhiều yêu cầu quản trị. Vui lòng chờ giây lát." });
    }
    return next();
  }

  const isRead = req.method === "GET" || req.method === "HEAD";
  const ipLimit = isRead ? 180 : 30;
  if (!checkRateLimit(`pub_${ip}_${isRead ? "read" : "write"}`, ipLimit, 60000)) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ success: false, message: "Quá nhiều yêu cầu. Vui lòng chờ một phút." });
  }

  const match = req.path.match(/^\/invite\/([a-f0-9]{32})(?:\/(wishes|attendance))?$/i);
  if (match) {
    const tokenKey = `invite_${match[1]}_${req.method}_${match[2] || "info"}`;
    const tokenLimit = isRead ? 120 : 20;
    if (!checkRateLimit(tokenKey, tokenLimit, 60000)) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({ success: false, message: "Quá nhiều yêu cầu. Vui lòng chờ một phút." });
    }
  }
  next();
});

const sessionStore = new MySQLStore({
  createDatabaseTable: false,
  clearExpired: false,
  endConnectionOnClose: false
}, db);
let sessionReady;
async function ensureSessionTable(req, res, next) {
  try {
    if (!sessionReady) {
      sessionReady = sessionStore.createDatabaseTable().catch((error) => {
        sessionReady = null;
        throw error;
      });
    }
    await sessionReady;
    next();
  } catch (error) {
    next(error);
  }
}

let guestSchemaReady;
async function ensureGuestsSideSchema() {
  if (!guestSchemaReady) {
    guestSchemaReady = (async () => {
      const [cols] = await db.query(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'guests'
           AND COLUMN_NAME = 'side'
         LIMIT 1`
      );
      if (cols.length === 0) {
        await db.query(
          `ALTER TABLE guests
           ADD COLUMN side ENUM('groom', 'bride') NOT NULL DEFAULT 'groom' AFTER token`
        );
      }

      const [indexes] = await db.query(
        `SELECT INDEX_NAME
         FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'guests'
           AND INDEX_NAME = 'idx_guests_side'
         LIMIT 1`
      );
      if (indexes.length === 0) {
        await db.query(`ALTER TABLE guests ADD KEY idx_guests_side (side)`);
      }

      const [hideGiftCols] = await db.query(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'guests'
           AND COLUMN_NAME = 'hide_gift'
         LIMIT 1`
      );
      if (hideGiftCols.length === 0) {
        await db.query(
          `ALTER TABLE guests
           ADD COLUMN hide_gift TINYINT(1) NOT NULL DEFAULT 0 AFTER attendance`
        );
      }
    })().catch((error) => {
      guestSchemaReady = null;
      throw error;
    });
  }
  return guestSchemaReady;
}

async function ensureGuestSchemaMiddleware(req, res, next) {
  try {
    await ensureGuestsSideSchema();
    next();
  } catch (error) {
    next(error);
  }
}

function getAdminAccounts() {
  return {
    groom: {
      username: sanitizeText(process.env.ADMIN_GROOM_USERNAME),
      password: typeof process.env.ADMIN_GROOM_PASSWORD === "string" ? process.env.ADMIN_GROOM_PASSWORD : ""
    },
    bride: {
      username: sanitizeText(process.env.ADMIN_BRIDE_USERNAME),
      password: typeof process.env.ADMIN_BRIDE_PASSWORD === "string" ? process.env.ADMIN_BRIDE_PASSWORD : ""
    }
  };
}

if (process.env.NODE_ENV === "production") {
  if (!process.env.SESSION_SECRET ||
      /^(wedding_long_loan_2026_super_secret|replace_with_a_long_random_secret)/.test(process.env.SESSION_SECRET)) {
    throw new Error("Production requires a private SESSION_SECRET.");
  }
  const accounts = getAdminAccounts();
  const weakPasswords = new Set(["123123", "123456", "12345678", "admin", "password", "admin123"]);
  for (const [side, account] of Object.entries(accounts)) {
    if (!account.username || account.password.length < 8 || weakPasswords.has(account.password.toLowerCase())) {
      throw new Error(`Production requires a strong ${side.toUpperCase()} admin username and password (min 8 chars, non-default).`);
    }
  }
  if (accounts.groom.username.toLowerCase() === accounts.bride.username.toLowerCase()) {
    throw new Error("Production requires distinct usernames for groom and bride admins.");
  }
  if (!PUBLIC_BASE_URL) {
    console.warn("SECURITY WARNING: PUBLIC_BASE_URL is not set in production; Host header fallback is active.");
  }
}
const adminSession = session({
  secret: process.env.SESSION_SECRET || "wedding_long_loan_2026_super_secret",
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 1000 * 60 * 60 * 24 * 7
  }
});

app.use("/api/admin", ensureSessionTable, ensureGuestSchemaMiddleware, adminSession);
app.use(["/api/invite", "/api/public"], ensureGuestSchemaMiddleware);

function getAdminSide(req) {
  const side = req.session?.adminSide;
  if (req.session && req.session.isAdmin === true && VALID_SIDES.has(side)) {
    return side;
  }
  return null;
}

function requireAdmin(req, res, next) {
  const side = getAdminSide(req);
  if (side) {
    req.adminSide = side;
    res.setHeader("X-Admin-Side", side);
    return next();
  }
  return res.status(401).json({
    success: false,
    message: "Bạn chưa đăng nhập admin."
  });
}

app.get("/api/health", async (req, res) => {
  try {
    await db.query("SELECT 1");
    return res.json({
      success: true,
      message: "Wedding API is running.",
      database: "connected"
    });
  } catch (error) {
    console.error("DATABASE HEALTH ERROR:", error);
    return res.status(503).json({
      success: false,
      message: "Không thể kết nối cơ sở dữ liệu MySQL."
    });
  }
});

app.post("/api/admin/login", async (req, res) => {
  try {
    const username = sanitizeText(req.body?.username);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!username || !password) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập đầy đủ thông tin."
      });
    }

    const accounts = getAdminAccounts();
    const groomMatch = safeEqual(username, accounts.groom.username) && safeEqual(password, accounts.groom.password);
    const brideMatch = safeEqual(username, accounts.bride.username) && safeEqual(password, accounts.bride.password);
    const matchedSide = groomMatch && !brideMatch
      ? "groom"
      : brideMatch && !groomMatch
        ? "bride"
        : null;

    if (matchedSide) {
      await new Promise((resolve, reject) => req.session.regenerate((err) => err ? reject(err) : resolve()));
      req.session.isAdmin = true;
      req.session.adminSide = matchedSide;
      return req.session.save((err) => {
        if (err) {
          console.error("SESSION SAVE ERROR:", err);
          return res.status(500).json({
            success: false,
            message: "Không thể lưu phiên đăng nhập. Vui lòng thử lại sau."
          });
        }
        return res.json({
          success: true,
          side: matchedSide,
          message: "Đăng nhập thành công."
        });
      });
    }

    return res.status(401).json({
      success: false,
      message: "Tên đăng nhập hoặc mật khẩu không đúng."
    });
  } catch (error) {
    console.error("LOGIN ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi máy chủ khi đăng nhập."
    });
  }
});

app.get("/api/admin/me", (req, res) => {
  const side = getAdminSide(req);
  return res.json({
    loggedIn: Boolean(side),
    ...(side ? { side } : {})
  });
});

app.post("/api/admin/logout", (req, res) => {
  if (!req.session) {
    return res.json({ success: true });
  }
  req.session.destroy((err) => {
    if (err) {
      console.error("LOGOUT ERROR:", err);
      return res.status(500).json({
        success: false,
        message: "Không thể đăng xuất."
      });
    }
    res.clearCookie("connect.sid", {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production"
    });
    return res.json({ success: true });
  });
});

app.get("/api/admin/guests", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, name, token, attendance, hide_gift, created_at
       FROM guests
       WHERE side = ?
       ORDER BY id DESC`,
      [req.adminSide]
    );

    const guests = rows.map((guest) => ({
      id: guest.id,
      name: guest.name,
      token: guest.token,
      created_at: guest.created_at,
      attendance: guest.attendance,
      hide_gift: Boolean(guest.hide_gift),
      link: buildInviteLink(req, guest.token)
    }));

    return res.json(guests);
  } catch (error) {
    console.error("GET GUESTS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể lấy danh sách khách."
    });
  }
});

app.post("/api/admin/guests", requireAdmin, async (req, res) => {
  try {
    const name = sanitizeText(req.body?.name);
    if (!name || [...name].length > 255) {
      return res.status(400).json({
        success: false,
        message: "Tên khách phải là chuỗi từ 1 đến 255 ký tự."
      });
    }

    const hideGift = parseBooleanFlag(req.body?.hide_gift);
    const token = crypto.randomBytes(16).toString("hex");
    const [result] = await db.query(
      `INSERT INTO guests (name, token, side, hide_gift) VALUES (?, ?, ?, ?)`,
      [name, token, req.adminSide, hideGift ? 1 : 0]
    );

    const link = buildInviteLink(req, token);
    broadcastToAdmin(req.adminSide, "guests-changed", {
      type: "create",
      id: result.insertId
    });

    return res.status(201).json({
      success: true,
      id: result.insertId,
      name,
      token,
      side: req.adminSide,
      attendance: "pending",
      hide_gift: hideGift,
      link
    });
  } catch (error) {
    console.error("CREATE GUEST ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể tạo link khách."
    });
  }
});

app.post("/api/admin/guests/bulk", requireAdmin, async (req, res) => {
  try {
    const rawNames = req.body?.names;
    if (!Array.isArray(rawNames) || rawNames.length === 0 || rawNames.length > 200) {
      return res.status(400).json({
        success: false,
        message: "Danh sách khách mỗi đợt phải từ 1 đến 200 tên."
      });
    }

    const hideGift = parseBooleanFlag(req.body?.hide_gift);
    const entries = [];
    for (const item of rawNames) {
      const name = sanitizeText(item);
      if (!name || [...name].length > 255) {
        return res.status(400).json({
          success: false,
          message: "Mỗi tên khách phải là chuỗi từ 1 đến 255 ký tự."
        });
      }
      entries.push({
        name,
        token: crypto.randomBytes(16).toString("hex")
      });
    }

    const placeholders = entries.map(() => "(?, ?, ?, ?)").join(", ");
    const values = [];
    for (const entry of entries) {
      values.push(entry.name, entry.token, req.adminSide, hideGift ? 1 : 0);
    }

    const [result] = await db.query(
      `INSERT INTO guests (name, token, side, hide_gift) VALUES ${placeholders}`,
      values
    );

    const baseId = Number(result?.insertId) || 0;
    const created = entries.map((entry, idx) => ({
      id: baseId ? baseId + idx : undefined,
      name: entry.name,
      token: entry.token,
      side: req.adminSide,
      attendance: "pending",
      hide_gift: hideGift,
      link: buildInviteLink(req, entry.token)
    }));

    broadcastToAdmin(req.adminSide, "guests-changed", { type: "create" });

    return res.status(201).json({
      success: true,
      created
    });
  } catch (error) {
    console.error("BULK CREATE GUESTS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể tạo danh sách link khách hàng loạt."
    });
  }
});

app.patch("/api/admin/guests/:id", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        success: false,
        message: "ID khách không hợp lệ."
      });
    }

    if (typeof req.body?.hide_gift !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "Trạng thái ẩn/hiện mừng cưới không hợp lệ."
      });
    }

    const hideGift = req.body.hide_gift;
    const [existingRows] = await db.query(
      `SELECT id, token, attendance FROM guests WHERE id = ? AND side = ? LIMIT 1`,
      [id, req.adminSide]
    );

    if (existingRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy khách mời thuộc quyền quản lý của bạn."
      });
    }

    await db.query(
      `UPDATE guests SET hide_gift = ? WHERE id = ? AND side = ?`,
      [hideGift ? 1 : 0, id, req.adminSide]
    );

    const guestRow = existingRows[0];
    broadcastToInvite(guestRow.token, "state", {
      hide_gift: hideGift,
      attendance: guestRow.attendance
    });
    broadcastToAdmin(req.adminSide, "guests-changed", {
      type: "gift",
      id,
      hide_gift: hideGift
    });

    return res.json({
      success: true,
      id,
      hide_gift: hideGift
    });
  } catch (error) {
    console.error("UPDATE GUEST GIFT VISIBILITY ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể cập nhật trạng thái mừng cưới."
    });
  }
});

app.delete("/api/admin/guests/:id", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        success: false,
        message: "ID khách không hợp lệ."
      });
    }

    const [existingRows] = await db.query(
      `SELECT id, token FROM guests WHERE id = ? AND side = ? LIMIT 1`,
      [id, req.adminSide]
    );

    if (existingRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy khách mời thuộc quyền quản lý của bạn."
      });
    }

    await db.query(
      `DELETE FROM guests WHERE id = ? AND side = ?`,
      [id, req.adminSide]
    );

    broadcastToInvite(existingRows[0].token, "deleted", {});
    broadcastToAdmin(req.adminSide, "guests-changed", { type: "delete", id });

    return res.json({ success: true });
  } catch (error) {
    console.error("DELETE GUEST ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể xóa khách."
    });
  }
});

app.get("/api/admin/wishes", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT wishes.id, wishes.message, wishes.created_at, guests.name, guests.side
      FROM wishes
      INNER JOIN guests ON wishes.guest_id = guests.id
      ORDER BY wishes.id DESC
    `);
    return res.json(rows.map((row) => ({
      id: row.id,
      message: row.message,
      created_at: row.created_at,
      name: row.name,
      canDelete: row.side === req.adminSide
    })));
  } catch (error) {
    console.error("ADMIN WISHES ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể lấy lời chúc."
    });
  }
});

app.delete("/api/admin/wishes/:id", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        success: false,
        message: "ID lời chúc không hợp lệ."
      });
    }

    const [result] = await db.query(
      `DELETE wishes FROM wishes
       INNER JOIN guests ON wishes.guest_id = guests.id
       WHERE wishes.id = ? AND guests.side = ?`,
      [id, req.adminSide]
    );

    if (!result.affectedRows) {
      const [existing] = await db.query(`SELECT id FROM wishes WHERE id = ? LIMIT 1`, [id]);
      if (existing.length > 0) {
        return res.status(403).json({
          success: false,
          message: "Bạn chỉ được xóa lời chúc từ khách của bên mình."
        });
      }
      return res.status(404).json({
        success: false,
        message: "Lời chúc không tồn tại."
      });
    }

    broadcastToAdmin("groom", "wishes-changed", { type: "delete", id });
    broadcastToAdmin("bride", "wishes-changed", { type: "delete", id });

    return res.json({ success: true });
  } catch (error) {
    console.error("DELETE WISH ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể xóa lời chúc."
    });
  }
});

app.get("/api/admin/events", requireAdmin, (req, res) => {
  initSseResponse(req, res);
  registerSseClient(adminStreams, req.adminSide, req, res);
  writeSseEvent(res, "ready", { side: req.adminSide });
});

const WISH_PAGE_SIZE = 50;

async function readInvitation(token, before) {
  const [rows] = await db.query(`
    SELECT g.id, g.name, g.side, g.attendance, g.hide_gift,
           w.id AS wish_id, w.message, w.created_at, authors.name AS author_name
    FROM guests g
    LEFT JOIN (
      SELECT wishes.id, wishes.guest_id, wishes.message, wishes.created_at
      FROM wishes
      ${before ? "WHERE wishes.id < ?" : ""}
      ORDER BY wishes.id DESC LIMIT ${WISH_PAGE_SIZE + 1}
    ) w ON TRUE
    LEFT JOIN guests authors ON authors.id = w.guest_id
    WHERE g.token = ?
    ORDER BY w.id DESC
  `, before ? [before, token] : [token]);
  if (!rows.length) return null;
  const wishes = rows.filter(row => row.wish_id != null).map(row => ({
    id: row.wish_id, message: row.message, created_at: row.created_at, name: row.author_name
  }));
  const hasMore = wishes.length > WISH_PAGE_SIZE;
  wishes.length = Math.min(wishes.length, WISH_PAGE_SIZE);
  return {
    success: true,
    guest: {
      id: rows[0].id,
      name: rows[0].name,
      side: VALID_SIDES.has(rows[0].side) ? rows[0].side : "",
      attendance: rows[0].attendance,
      hide_gift: Boolean(rows[0].hide_gift)
    },
    wishes, hasMore,
    nextCursor: hasMore ? wishes[wishes.length - 1].id : null
  };
}

app.get("/api/invite/:token", async (req, res, next) => {
  try {
    const data = await readInvitation(req.params.token);
    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Link thiệp không tồn tại."
      });
    }
    return res.json(data);
  } catch (error) {
    next(error);
  }
});

app.get("/api/invite/:token/events", async (req, res, next) => {
  try {
    const token = req.params.token;
    const [rows] = await db.query(
      `SELECT id, attendance, hide_gift FROM guests WHERE token = ? LIMIT 1`,
      [token]
    );
    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Link thiệp không tồn tại."
      });
    }
    initSseResponse(req, res);
    registerSseClient(inviteStreams, token.toLowerCase(), req, res);
    writeSseEvent(res, "state", {
      hide_gift: Boolean(rows[0].hide_gift),
      attendance: rows[0].attendance
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/invite/:token/wishes", async (req, res, next) => {
  try {
    const token = req.params.token;
    const rawBefore = req.query.before;
    const before = rawBefore === undefined ? undefined : Number(rawBefore);
    if (rawBefore !== undefined && (typeof rawBefore !== "string" ||
        !/^\d+$/.test(rawBefore) || !Number.isSafeInteger(before) || before < 1)) {
      return res.status(400).json({ success: false, message: "Mốc phân trang không hợp lệ." });
    }
    const data = await readInvitation(token, before);

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Link thiệp không tồn tại."
      });
    }

    return res.json({ wishes: data.wishes, hasMore: data.hasMore, nextCursor: data.nextCursor });
  } catch (error) {
    next(error);
  }
});

app.post("/api/invite/:token/wishes", async (req, res, next) => {
  try {
    const token = req.params.token;
    if (!checkRateLimit(`wish_${token}`, 6, 60 * 1000)) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({
        success: false,
        message: "Bạn gửi lời chúc quá nhanh. Vui lòng thử lại sau 1 phút."
      });
    }

    const message = sanitizeText(req.body?.message);
    if (!message) {
      return res.status(400).json({
        success: false,
        message: "Lời chúc không được để trống."
      });
    }

    if ([...message].length > 500) {
      return res.status(400).json({
        success: false,
        message: "Lời chúc tối đa 500 ký tự."
      });
    }

    const [guests] = await db.query(
      `SELECT id, name FROM guests WHERE token = ? LIMIT 1`,
      [token]
    );

    if (guests.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Link khách không tồn tại."
      });
    }

    const guest = guests[0];
    const MAX_WISHES_PER_GUEST = 3;
    const [[countRow]] = await db.query(
      `SELECT COUNT(*) AS total FROM wishes WHERE guest_id = ?`,
      [guest.id]
    );
    if (Number(countRow?.total || 0) >= MAX_WISHES_PER_GUEST) {
      return res.status(429).json({
        success: false,
        message: `Mỗi khách mời chỉ được gửi tối đa ${MAX_WISHES_PER_GUEST} lời chúc.`
      });
    }

    const [result] = await db.query(
      `INSERT INTO wishes (guest_id, message) VALUES (?, ?)`,
      [guest.id, message]
    );

    const wish = {
      id: result.insertId,
      guest_id: guest.id,
      name: guest.name,
      message,
      created_at: new Date()
    };

    broadcastToAdmin("groom", "wishes-changed", { type: "create", id: wish.id });
    broadcastToAdmin("bride", "wishes-changed", { type: "create", id: wish.id });

    return res.status(201).json({
      success: true,
      wish
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/invite/:token/attendance", async (req, res, next) => {
  try {
    const token = req.params.token;
    const attendance = req.body?.attendance;

    if (attendance !== "yes" && attendance !== "no") {
      return res.status(400).json({
        success: false,
        message: "Lựa chọn tham dự không hợp lệ."
      });
    }

    const [guests] = await db.query(
      `SELECT id, side, hide_gift FROM guests WHERE token = ? LIMIT 1`,
      [token]
    );

    if (guests.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Link khách không tồn tại."
      });
    }

    const guest = guests[0];
    await db.query(`UPDATE guests SET attendance = ? WHERE id = ?`, [
      attendance,
      guest.id
    ]);

    broadcastToAdmin(guest.side, "guests-changed", {
      type: "attendance",
      id: guest.id,
      attendance
    });
    broadcastToInvite(token, "state", {
      hide_gift: Boolean(guest.hide_gift),
      attendance
    });

    return res.json({
      success: true,
      attendance
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/public/wishes", async (req, res, next) => {
  try {
    const rawBefore = req.query.before;
    const before = rawBefore === undefined ? undefined : Number(rawBefore);
    if (rawBefore !== undefined && (typeof rawBefore !== "string" ||
        !/^\d+$/.test(rawBefore) || !Number.isSafeInteger(before) || before < 1)) {
      return res.status(400).json({ success: false, message: "Mốc phân trang không hợp lệ." });
    }

    const [rows] = await db.query(`
      SELECT w.id, w.message, w.created_at, g.name AS author_name
      FROM wishes w
      LEFT JOIN guests g ON g.id = w.guest_id
      ${before ? "WHERE w.id < ?" : ""}
      ORDER BY w.id DESC
      LIMIT ${WISH_PAGE_SIZE + 1}
    `, before ? [before] : []);

    const wishes = rows.map((row) => ({
      id: row.id,
      message: row.message,
      created_at: row.created_at,
      name: row.author_name || "Khách mời"
    }));
    const hasMore = wishes.length > WISH_PAGE_SIZE;
    wishes.length = Math.min(wishes.length, WISH_PAGE_SIZE);

    return res.json({
      wishes,
      hasMore,
      nextCursor: hasMore ? wishes[wishes.length - 1].id : null
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/public/register", async (req, res, next) => {
  try {
    if (req.body?.website) {
      return res.status(400).json({ success: false, message: "Yêu cầu không hợp lệ." });
    }

    const ip = getClientIp(req);
    const cfCountry = (req.get("cf-ipcountry") || "").trim().toUpperCase();
    const isForeignViaCf = Boolean(cfCountry && cfCountry !== "VN");

    if (isForeignViaCf) {
      if (!checkRateLimit(`public_reg_foreign_${ip}`, 1, 24 * 60 * 60 * 1000)) {
        res.setHeader("Retry-After", "86400");
        return res.status(429).json({
          success: false,
          message: "Bạn thao tác quá nhiều lần. Vui lòng thử lại sau ít phút."
        });
      }
      if (!checkRateLimit("public_reg_foreign_global", 10, 60 * 60 * 1000)) {
        res.setHeader("Retry-After", "1800");
        return res.status(429).json({
          success: false,
          message: "Hệ thống đang giới hạn đăng ký từ khu vực ngoài Việt Nam. Vui lòng thử lại sau."
        });
      }
    } else if (!checkRateLimit(`public_reg_${ip}`, 5, 15 * 60 * 1000)) {
      res.setHeader("Retry-After", "900");
      return res.status(429).json({
        success: false,
        message: "Bạn thao tác quá nhiều lần. Vui lòng thử lại sau ít phút."
      });
    }

    if (!checkRateLimit("public_reg_global_hour", 60, 60 * 60 * 1000)) {
      res.setHeader("Retry-After", "900");
      return res.status(429).json({
        success: false,
        message: "Lượng đăng ký đang tăng cao. Vui lòng thử lại sau ít phút."
      });
    }

    const side = sanitizeText(req.body?.side).toLowerCase();
    if (!VALID_SIDES.has(side)) {
      return res.status(400).json({
        success: false,
        message: "Đường dẫn đăng ký khách mời không hợp lệ."
      });
    }

    const name = sanitizeText(req.body?.name);
    if (!name) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập tên của bạn."
      });
    }
    if ([...name].length > 80) {
      return res.status(400).json({
        success: false,
        message: "Tên khách mời tối đa 80 ký tự."
      });
    }

    const token = crypto.randomBytes(16).toString("hex");
    const [result] = await db.query(
      `INSERT INTO guests (name, token, side) VALUES (?, ?, ?)`,
      [name, token, side]
    );

    broadcastToAdmin(side, "guests-changed", {
      type: "create",
      id: result.insertId
    });

    return res.status(201).json({
      success: true,
      token,
      guest: {
        id: result.insertId,
        name,
        side,
        attendance: "pending"
      }
    });
  } catch (error) {
    next(error);
  }
});

const GUESTS_HTML_PATH = path.join(PUBLIC_DIR, "guests.html");

function escapeHtmlAttr(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function sendGuestPage(req, res, guestName = "", publicSide = "", hideGift = false, inviteSide = "") {
  try {
    const base = getRequestBaseUrl(req);
    const ogImageUrl = escapeHtmlAttr(`${base}/images/og-cover.png?v=2`);
    const ogUrl = escapeHtmlAttr(`${base}${req.originalUrl}`);
    let html = await fs.promises.readFile(GUESTS_HTML_PATH, "utf8");

    const sideMeta = VALID_SIDES.has(publicSide)
      ? `\n  <meta name="wedding-public-side" content="${escapeHtmlAttr(publicSide)}" />`
      : "";
    const inviteSideMeta = VALID_SIDES.has(inviteSide)
      ? `\n  <meta name="wedding-invite-side" content="${escapeHtmlAttr(inviteSide)}" />`
      : "";

    html = html
      .replace(/content="\/images\/og-cover\.png(?:\?[^"]*)?"/g, `content="${ogImageUrl}"`)
      .replace(
        '<meta property="og:type" content="website" />',
        `<meta property="og:type" content="website" />\n  <meta property="og:url" content="${ogUrl}" />${sideMeta}${inviteSideMeta}`
      );

    if (hideGift) {
      html = html.replace('<section id="card-6"', '<section id="card-6" hidden style="display:none"');
    }

    if (guestName) {
      const shareTitle = escapeHtmlAttr(`Trân trọng kính mời ${guestName} — Thiệp Cưới Ngọc Long & Thanh Loan`);
      html = html
        .replace(/<meta property="og:title" content="[^"]*" \/>/, `<meta property="og:title" content="${shareTitle}" />`)
        .replace(/<meta name="twitter:title" content="[^"]*" \/>/, `<meta name="twitter:title" content="${shareTitle}" />`)
        .replace(/<title>[^<]*<\/title>/, `<title>${shareTitle}</title>`);
    }

    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    return res.type("html").send(html);
  } catch (err) {
    console.error("SERVE GUEST PAGE ERROR:", err);
    return res.sendFile(GUESTS_HTML_PATH);
  }
}

const ADMIN_HTML_PATH = path.join(PUBLIC_DIR, "admin.html");

app.get(`${ADMIN_PATH}/manifest.webmanifest`, (req, res) => {
  return sendManifest(res, "manifest.webmanifest", { start_url: ADMIN_PATH });
});

app.get([ADMIN_PATH, `${ADMIN_PATH}/`], async (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  try {
    let html = await fs.promises.readFile(ADMIN_HTML_PATH, "utf8");
    html = html.replace(
      'href="/manifest.webmanifest"',
      `href="${escapeHtmlAttr(`${ADMIN_PATH}/manifest.webmanifest`)}"`
    );
    return res.type("html").send(html);
  } catch (err) {
    console.error("SERVE ADMIN PAGE ERROR:", err);
    return res.sendFile(ADMIN_HTML_PATH);
  }
});

app.get("/invite/:token", async (req, res) => {
  let guestName = "";
  let guestSide = "";
  let hideGift = false;
  const token = req.params.token;
  if (!/^[a-f0-9]{32}$/i.test(token)) {
    return sendNotFoundPage(res);
  }
  try {
    await ensureGuestsSideSchema();
    const [rows] = await db.query(`SELECT name, side, hide_gift FROM guests WHERE token = ? LIMIT 1`, [token]);
    if (rows.length === 0) {
      return sendNotFoundPage(res);
    }
    if (rows[0].name) guestName = rows[0].name;
    if (VALID_SIDES.has(rows[0].side)) guestSide = rows[0].side;
    hideGift = Boolean(rows[0].hide_gift);
  } catch {

  }
  return sendGuestPage(req, res, guestName, "", hideGift, guestSide);
});

app.get(["/groom", "/groom/"], (req, res) => {
  return sendGuestPage(req, res, "", "groom");
});

app.get(["/bride", "/bride/"], (req, res) => {
  return sendGuestPage(req, res, "", "bride");
});

app.get("/", (req, res) => {
  return sendNotFoundPage(res);
});

app.use("/api", (req, res) => {
  return res.status(404).json({
    success: false,
    message: `API không tồn tại: ${req.method} ${req.originalUrl}`
  });
});

app.use((req, res) => {
  return sendNotFoundPage(res);
});

app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const unavailable = /^(ECONN|ENOTFOUND|ETIMEDOUT|EPIPE|PROTOCOL_)/.test(err.code || "") ||
    ["No connections available.", "Queue limit reached."].includes(err.message) ||
    ["DB_QUEUE_FULL", "DB_ACQUIRE_TIMEOUT", "DB_POOL_CLOSED", "ER_CON_COUNT_ERROR",
      "ER_TOO_MANY_USER_CONNECTIONS", "ER_USER_LIMIT_REACHED", "ER_LOCK_WAIT_TIMEOUT",
      "ER_LOCK_DEADLOCK"].includes(err.code);
  const status = err.type === "entity.too.large" ? 413 :
    err.type === "entity.parse.failed" || err instanceof URIError ? 400 : unavailable ? 503 : 500;
  if (status === 503) res.setHeader("Retry-After", "3");

  if (status === 500) console.error("GLOBAL SERVER ERROR:", err);
  return res.status(status).json({
    success: false,
    message: status === 413 ? "Dữ liệu gửi lên quá lớn." :
      status === 400 ? "Dữ liệu yêu cầu không hợp lệ." :
      status === 503 && req.method !== "GET" ? "Chưa xác nhận được kết quả gửi. Hãy kiểm tra lại trạng thái trước khi gửi lại." :
      "Máy chủ tạm thời không khả dụng. Vui lòng thử lại sau."
  });
});

if (require.main === module) {
  const os = require("os");
  const server = app.listen(PORT, () => {
    let lanUrl = "";
    const nets = os.networkInterfaces();
    for (const items of Object.values(nets)) {
      const found = (items || []).find((n) => n.family === "IPv4" && !n.internal);
      if (found) {
        lanUrl = `http://${found.address}:${PORT}`;
        break;
      }
    }
    console.log("==========================================");
    console.log(`🌸 Wedding Server running at http://localhost:${PORT}`);
    if (lanUrl) console.log(`📱 LAN Access     : ${lanUrl}`);
    console.log(`🔑 Admin Login    : http://localhost:${PORT}${ADMIN_PATH}`);
    console.log("🗄️  Database Mode  : Local MySQL");
    console.log("==========================================");
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.closeAllConnections?.();
    server.close(() => {
      db.end().catch(() => {}).finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = app;
