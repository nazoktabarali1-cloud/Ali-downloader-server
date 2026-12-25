const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// میدل‌ور اختیاری برای بررسی توکن امنیتی
function checkAuth(req, res, next) {
  const authToken = process.env.SYNC_TOKEN;
  if (!authToken) return next();
  if (req.headers.authorization !== `Bearer ${authToken}`) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  next();
}

// ساخت خودکار جدول‌ها در اولین اجرا
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS saved_links (
      id SERIAL PRIMARY KEY,
      url TEXT NOT NULL,
      title TEXT DEFAULT '',
      category TEXT DEFAULT 'general',
      tags TEXT DEFAULT '',
      note TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS download_reports (
      id SERIAL PRIMARY KEY,
      job_id TEXT UNIQUE,
      url TEXT NOT NULL,
      title TEXT DEFAULT '',
      category TEXT DEFAULT 'other',
      engine TEXT DEFAULT '',
      status TEXT DEFAULT 'completed',
      size_bytes BIGINT DEFAULT 0,
      peak_speed_bps BIGINT DEFAULT 0,
      error_msg TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS app_sync (
      app_name TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log("Database tables ready");
}

// بررسی سلامت سرور و اتصال به Neon
app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: "connected", time: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==========================================
// 1. مدیریت لینک‌های ذخیره‌شده (Saved Links)
// ==========================================
app.post("/api/v1/links", checkAuth, async (req, res) => {
  try {
    const { url, title = "", category = "general", tags = "", note = "", status = "pending" } = req.body;
    if (!url || !url.trim()) {
      return res.status(400).json({ ok: false, error: "url is required" });
    }
    const result = await pool.query(
      `INSERT INTO saved_links (url, title, category, tags, note, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [url.trim(), title, category, tags, note, status]
    );
    res.status(201).json({ ok: true, link: result.rows[0] });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/v1/links", checkAuth, async (req, res) => {
  try {
    const { category, status, q, limit = 100 } = req.query;
    const conditions = [];
    const values = [];

    if (category) {
      values.push(category);
      conditions.push(`category = $${values.length}`);
    }
    if (status) {
      values.push(status);
      conditions.push(`status = $${values.length}`);
    }
    if (q) {
      values.push(`%${q}%`);
      conditions.push(`(title ILIKE $${values.length} OR url ILIKE $${values.length} OR tags ILIKE $${values.length})`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    values.push(Math.min(Number(limit) || 100, 500));

    const result = await pool.query(
      `SELECT * FROM saved_links ${where} ORDER BY created_at DESC LIMIT $${values.length}`,
      values
    );
    res.json({ ok: true, count: result.rows.length, links: result.rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/v1/links/:id", checkAuth, async (req, res) => {
  try {
    await pool.query("DELETE FROM saved_links WHERE id = $1", [req.params.id]);
    res.json({ ok: true, deleted_id: req.params.id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==========================================
// 2. گزارش و تاریخچه دانلودها (Download Reports)
// ==========================================
app.post("/api/v1/reports", checkAuth, async (req, res) => {
  try {
    const {
      job_id = `job_${Date.now()}`,
      url = "",
      title = "",
      category = "other",
      engine = "",
      status = "completed",
      size_bytes = 0,
      peak_speed_bps = 0,
      error_msg = "",
    } = req.body;

    const result = await pool.query(
      `INSERT INTO download_reports
         (job_id, url, title, category, engine, status, size_bytes, peak_speed_bps, error_msg)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (job_id) DO UPDATE SET
         status = EXCLUDED.status,
         size_bytes = EXCLUDED.size_bytes,
         peak_speed_bps = GREATEST(download_reports.peak_speed_bps, EXCLUDED.peak_speed_bps),
         error_msg = EXCLUDED.error_msg
       RETURNING *`,
      [job_id, url, title, category, engine, status, size_bytes, peak_speed_bps, error_msg]
    );
    res.status(201).json({ ok: true, report: result.rows[0] });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/v1/reports", checkAuth, async (req, res) => {
  try {
    const { status, category, limit = 100 } = req.query;
    const conditions = [];
    const values = [];

    if (status) {
      values.push(status);
      conditions.push(`status = $${values.length}`);
    }
    if (category) {
      values.push(category);
      conditions.push(`category = $${values.length}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    values.push(Math.min(Number(limit) || 100, 500));

    const result = await pool.query(
      `SELECT * FROM download_reports ${where} ORDER BY created_at DESC LIMIT $${values.length}`,
      values
    );
    res.json({ ok: true, count: result.rows.length, reports: result.rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// آمار کلی دانلودها (حجم کل، تعداد موفق/ناموفق، رکورد سرعت و تفکیک دسته‌ها)
app.get("/api/v1/reports/stats", checkAuth, async (req, res) => {
  try {
    const summary = await pool.query(`
      SELECT
        COUNT(*)::int AS total_jobs,
        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_count,
        COUNT(*) FILTER (WHERE status = 'error')::int AS error_count,
        COALESCE(SUM(size_bytes) FILTER (WHERE status = 'completed'), 0)::bigint AS total_bytes,
        COALESCE(MAX(peak_speed_bps), 0)::bigint AS peak_speed_bps
      FROM download_reports;
    `);
    const byCategory = await pool.query(`
      SELECT category, COUNT(*)::int AS count, COALESCE(SUM(size_bytes), 0)::bigint AS bytes
      FROM download_reports
      WHERE status = 'completed'
      GROUP BY category
      ORDER BY bytes DESC;
    `);
    res.json({ ok: true, summary: summary.rows[0], by_category: byCategory.rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/v1/reports/:id", checkAuth, async (req, res) => {
  try {
    await pool.query("DELETE FROM download_reports WHERE id = $1", [req.params.id]);
    res.json({ ok: true, deleted_id: req.params.id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==========================================
// 3. همگام‌سازی کامل اپلیکیشن‌ها (Cloud Sync)
// ==========================================
app.post("/api/v1/:app/sync", checkAuth, async (req, res) => {
  try {
    const appName = req.params.app;
    await pool.query(
      `INSERT INTO app_sync (app_name, payload, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (app_name)
       DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [appName, JSON.stringify(req.body)]
    );
    res.json({ ok: true, app: appName });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/v1/:app/sync", checkAuth, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT payload, updated_at FROM app_sync WHERE app_name = $1",
      [req.params.app]
    );
    if (result.rows.length === 0) {
      return res.json({ app: req.params.app, jobs: [], rules: [] });
    }
    res.json(result.rows[0].payload);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  })
  .catch((err) => {
    console.error("Failed to init DB:", err);
    process.exit(1);
  });
