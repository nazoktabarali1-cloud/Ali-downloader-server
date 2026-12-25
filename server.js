const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// ساخت خودکار جدول هنگام بالا آمدن سرور
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_sync (
      app_name TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log("Database ready");
}

// بررسی سلامت سرور
app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ذخیره (Push)
app.post("/api/v1/:app/sync", async (req, res) => {
  try {
    const authToken = process.env.SYNC_TOKEN;
    if (authToken && req.headers.authorization !== `Bearer ${authToken}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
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

// دریافت (Pull)
app.get("/api/v1/:app/sync", async (req, res) => {
  try {
    const authToken = process.env.SYNC_TOKEN;
    if (authToken && req.headers.authorization !== `Bearer ${authToken}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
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
