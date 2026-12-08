require("dotenv").config();

// Validate mandatory environment configuration before startup
const mandatoryEnv = ["DB_USER", "DB_NAME", "JWT_SECRET"];
const missing = mandatoryEnv.filter((v) => !process.env[v]);
if (process.env.NODE_ENV === "production") {
  if (!process.env.DB_HOST) missing.push("DB_HOST");
  if (!process.env.DB_PASSWORD) missing.push("DB_PASSWORD");
  if ((process.env.JWT_SECRET || "").length < 64) missing.push("JWT_SECRET (at least 64 characters)");

  const origins = (process.env.CLIENT_URL || "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);
  if (origins.length === 0 || origins.some((origin) => !/^https:\/\/[^/]+$/i.test(origin))) {
    missing.push("CLIENT_URL (HTTPS origin required in production)");
  }
}
if (missing.length > 0) {
  console.error(`[CONFIG ERROR] Missing mandatory environment variables: ${missing.join(", ")}`);
  console.error("Please configure them in your .env file. Refer to .env.example for template.");
  process.exit(1);
}

const app = require("./app");
const pool = require("./config/mysql");

const PORT = process.env.PORT || 5000;
const NODE_ENV = process.env.NODE_ENV || "development";

async function startServer() {
  try {
    const connection = await pool.getConnection();
    connection.release();
    app.listen(PORT, () => {
      console.log(`[SERVER] Joy University Smart Campus ERP Backend running on port ${PORT} [${NODE_ENV}]`);
    });
  } catch {
    console.error("[STARTUP ERROR] Unable to connect to the configured MySQL database.");
    process.exit(1);
  }
}

startServer();

