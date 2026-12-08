const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const pool = require("../config/mysql");

const authenticateToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({
        success: false,
        message: "Authorization token is required",
      });
    }

    const parts = authHeader.split(" ");

    if (parts.length !== 2 || parts[0] !== "Bearer") {
      return res.status(401).json({
        success: false,
        message: "Invalid authorization format",
      });
    }

    const token = parts[1];

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (jwtErr) {
      console.error("JWT verification error:", jwtErr.message);
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token",
      });
    }

    const tokenIdentifier =
      decoded.jti || crypto.createHash("sha256").update(token).digest("hex");

    if (!decoded.user_id) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token",
      });
    }

    const [authRows] = await pool.query(
      `SELECT u.user_id, u.username, u.role, u.faculty_id, u.student_id, u.is_active,
              rt.jti AS revoked_jti
       FROM users u
       LEFT JOIN revoked_tokens rt ON rt.jti = ?
       WHERE u.user_id = ?
       LIMIT 1`,
      [tokenIdentifier, decoded.user_id],
    );
    const authUser = authRows[0];

    if (!authUser || Number(authUser.is_active) !== 1) {
      return res.status(401).json({
        success: false,
        message: "User account is inactive or no longer exists",
      });
    }

    if (authUser.revoked_jti) {
      return res.status(401).json({
        success: false,
        message: "Token has been revoked",
      });
    }

    req.user = {
      ...decoded,
      user_id: authUser.user_id,
      username: authUser.username,
      role: authUser.role,
      faculty_id: authUser.faculty_id,
      student_id: authUser.student_id,
      jti: tokenIdentifier,
    };

    next();
  } catch (error) {
    console.error("Authentication error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Internal authentication error",
    });
  }
};

module.exports = authenticateToken;
