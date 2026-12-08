const DEVELOPMENT_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

function isLoopbackOrigin(origin) {
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function getAllowedOrigins(clientUrl, nodeEnv = "development") {
  const isProduction = nodeEnv === "production";
  const configuredOrigins = (clientUrl || (isProduction ? "" : DEVELOPMENT_ORIGINS[0]))
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);
  const origins = isProduction
    ? configuredOrigins
    : [...configuredOrigins, ...DEVELOPMENT_ORIGINS];

  return [...new Set(origins)].filter((origin) => !isProduction || !isLoopbackOrigin(origin));
}

module.exports = { getAllowedOrigins, isLoopbackOrigin };
