const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pool = require("../../config/mysql");
const { logAcademicEvent } = require("../../utils/academicLedger");
const { extractTextFromMaterial } = require("../../utils/textExtractor");
const { STORAGE_DIR } = require("../../utils/multipart");
const {
  isStudentEnrolledInSubject,
  isFacultyAuthorizedForSubject,
} = require("../../middleware/academicAuth");

function getSigningSecret() {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not configured");
  }
  return process.env.JWT_SECRET;
}

function isPathInsideStorage(filePath) {
  const relativePath = path.relative(path.resolve(STORAGE_DIR), path.resolve(filePath));
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  );
}

/**
 * GET /api/v1/academic/topics/:id/materials
 */
async function getTopicMaterials(req, res) {
  try {
    const topicId = req.params.id;
    const user = req.user;

    if (user.role === "STUDENT" || user.role === "FACULTY") {
      const [topicRows] = await pool.query(
        "SELECT subject_id FROM academic_topics WHERE topic_id = ?",
        [topicId],
      );
      if (topicRows.length > 0) {
        const subjectId = topicRows[0].subject_id;
        const authorized = user.role === "STUDENT"
          ? await isStudentEnrolledInSubject(user.student_id, subjectId)
          : await isFacultyAuthorizedForSubject(user.faculty_id, subjectId);
        if (!authorized) {
          return res.status(403).json({
            success: false,
            message: "Access denied. You are not authorized for this subject.",
          });
        }
      }
    }

    let sql = `
      SELECT m.*,
        u.username AS author_username,
        u.full_name AS author_name,
        COALESCE(f.full_name, u.full_name, u.username, 'Course Instructor') AS faculty_name,
        COALESCE(f.full_name, u.full_name, u.username, 'Course Instructor') AS uploader_name,
        f.employee_code AS faculty_code,
        t.title AS topic_title,
        sub.name AS subject_name,
        sub.subject_code AS subject_code
      FROM academic_materials m
      LEFT JOIN users u ON m.created_by = u.user_id
      LEFT JOIN faculty f ON (u.faculty_id = f.faculty_id OR u.email = f.email)
      LEFT JOIN academic_topics t ON m.topic_id = t.topic_id
      LEFT JOIN subjects sub ON t.subject_id = sub.subject_id
      WHERE m.topic_id = ?
    `;
    const params = [topicId];

    if (user.role === "STUDENT") {
      sql += " AND m.status = 'Published'";
    }

    sql += " ORDER BY m.position ASC, m.material_id ASC";

    const [materials] = await pool.query(sql, params);

    // If student, attach student's progress
    if (user.role === "STUDENT") {
      const [progress] = await pool.query(
        "SELECT * FROM academic_material_progress WHERE person_id = ? AND material_id IN (?)",
        [user.user_id, materials.map((m) => m.material_id).concat(0)],
      );

      const progressMap = new Map();
      progress.forEach((p) => progressMap.set(p.material_id, p));

      materials.forEach((m) => {
        const prog = progressMap.get(m.material_id);
        m.user_progress = prog || {
          percent: 0,
          status: "NOT_STARTED",
          completed_at: null,
        };
      });
    }

    return res.status(200).json({
      success: true,
      count: materials.length,
      data: materials,
    });
  } catch (err) {
    console.error("[AcademicMaterial] getTopicMaterials error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/**
 * POST /api/v1/academic/topics/:id/materials
 */
async function createMaterial(req, res) {
  try {
    const topicId = req.params.id;
    const user = req.user;
    const {
      title,
      type,
      description,
      required_flag,
      status = "Draft",
      position,
      link_url,
      notes_content,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: "Material title is required" });
    }

    const validTypes = ["PDF", "Video", "Slide", "Link", "Notes"];
    if (!type || !validTypes.includes(type)) {
      return res.status(400).json({
        success: false,
        message: `Invalid material type '${type}'. Must be one of: ${validTypes.join(", ")}`,
      });
    }

    // Verify topic exists
    const [topicRows] = await pool.query("SELECT * FROM academic_topics WHERE topic_id = ?", [topicId]);
    if (topicRows.length === 0) {
      return res.status(404).json({ success: false, message: "Topic not found" });
    }

    let fileRef = null;
    let mimeType = null;
    let fileSize = null;
    let virusScanStatus = "CLEAN";

    const uploadedFile = req.file || (req.files && req.files.file && req.files.file[0]);

    if (["PDF", "Video", "Slide"].includes(type)) {
      if (!uploadedFile && !req.body.file_ref) {
        return res.status(400).json({
          success: false,
          message: `File upload is required for material type ${type}`,
        });
      }

      if (uploadedFile) {
        fileRef = uploadedFile.path;
        mimeType = uploadedFile.mimetype;
        fileSize = uploadedFile.size;
        virusScanStatus = uploadedFile.virus_scan_status || "CLEAN";
      } else if (req.body.file_ref) {
        const resolvedFileRef = path.resolve(req.body.file_ref);
        if (!isPathInsideStorage(resolvedFileRef) || !fs.existsSync(resolvedFileRef)) {
          return res.status(400).json({
            success: false,
            message: "The material file must already exist inside the private materials directory",
          });
        }
        const fileStats = fs.statSync(resolvedFileRef);
        if (!fileStats.isFile()) {
          return res.status(400).json({
            success: false,
            message: "The material file must already exist inside the private materials directory",
          });
        }
        fileRef = resolvedFileRef;
        mimeType = req.body.mime_type || "application/octet-stream";
        fileSize = fileStats.size;
      }
    } else if (type === "Link") {
      fileRef = link_url || req.body.file_ref || "";
      mimeType = "text/uri-list";
    } else if (type === "Notes") {
      fileRef = null;
      mimeType = "text/plain";
    }

    // Position calculation
    let nextPos = position;
    if (nextPos === undefined || nextPos === null) {
      const [posRows] = await pool.query(
        "SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM academic_materials WHERE topic_id = ?",
        [topicId],
      );
      nextPos = posRows[0].next_pos;
    }

    // Extract text for future search and ML integration
    const extractedText = await extractTextFromMaterial({
      type,
      fileRef,
      contentText: notes_content || description,
      description,
    });

    const isRequired = required_flag === true || required_flag === "1" || required_flag === 1;

    const [result] = await pool.query(
      `INSERT INTO academic_materials 
        (topic_id, type, title, description, file_ref, version, status, required_flag, position, mime_type, file_size, virus_scan_status, extracted_text_ref, created_by)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        topicId,
        type,
        title.trim(),
        description || notes_content || null,
        fileRef,
        status === "Published" ? "Published" : "Draft",
        isRequired ? 1 : 0,
        nextPos,
        mimeType,
        fileSize,
        virusScanStatus,
        extractedText,
        user.user_id,
      ],
    );

    const materialId = result.insertId;

    // Record initial version in academic_material_versions
    await pool.query(
      `INSERT INTO academic_material_versions
        (material_id, version, file_ref, mime_type, file_size, change_summary, created_by)
       VALUES (?, 1, ?, ?, ?, 'Initial creation', ?)`,
      [materialId, fileRef, mimeType, fileSize, user.user_id],
    );

    await logAcademicEvent({
      personId: user.user_id,
      locationId: `ACAD-TOPIC-${topicId}`,
      eventType: "MATERIAL_UPLOAD",
      payload: { materialId, type, title: title.trim(), isRequired, status },
    });

    return res.status(201).json({
      success: true,
      message: "Material created successfully",
      data: {
        material_id: materialId,
        topic_id: parseInt(topicId, 10),
        title: title.trim(),
        type,
        version: 1,
        status,
        required_flag: isRequired,
        position: nextPos,
        file_ref: fileRef ? path.basename(fileRef) : null,
      },
    });
  } catch (err) {
    console.error("[AcademicMaterial] createMaterial error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/**
 * GET /api/v1/academic/materials/:id
 */
async function getMaterialById(req, res) {
  try {
    const materialId = req.params.id;
    const user = req.user;

    const [rows] = await pool.query(
      `SELECT m.*,
        t.title AS topic_title,
        t.subject_id,
        s.name AS subject_name,
        s.subject_code AS subject_code,
        s.subject_code AS code,
        u.username AS author_username,
        u.full_name AS author_name,
        COALESCE(f.full_name, u.full_name, u.username, 'Course Instructor') AS faculty_name,
        COALESCE(f.full_name, u.full_name, u.username, 'Course Instructor') AS uploader_name,
        f.employee_code AS faculty_code
       FROM academic_materials m
       JOIN academic_topics t ON m.topic_id = t.topic_id
       JOIN subjects s ON t.subject_id = s.subject_id
       LEFT JOIN users u ON m.created_by = u.user_id
       LEFT JOIN faculty f ON (u.faculty_id = f.faculty_id OR u.email = f.email)
       WHERE m.material_id = ?`,
      [materialId],
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Material not found" });
    }

    const material = rows[0];

    // If student, check if material is published
    if (user.role === "STUDENT" && material.status !== "Published") {
      return res.status(403).json({ success: false, message: "Material is not yet published" });
    }

    if (user.role === "STUDENT") {
      const enrolled = await isStudentEnrolledInSubject(user.student_id, material.subject_id);
      if (!enrolled) {
        return res.status(403).json({
          success: false,
          message: "Access denied. You are not enrolled in this subject.",
        });
      }
    }

    if (user.role === "FACULTY") {
      const authorized = await isFacultyAuthorizedForSubject(user.faculty_id, material.subject_id);
      if (!authorized) {
        return res.status(403).json({
          success: false,
          message: "Access denied. You are not assigned to or authorized for this subject.",
        });
      }
    }

    const [versions] = await pool.query(
      "SELECT * FROM academic_material_versions WHERE material_id = ? ORDER BY version DESC",
      [materialId],
    );
    material.versions = versions;

    if (user.role === "STUDENT") {
      const [prog] = await pool.query(
        "SELECT * FROM academic_material_progress WHERE person_id = ? AND material_id = ?",
        [user.user_id, materialId],
      );
      material.user_progress = prog[0] || { percent: 0, status: "NOT_STARTED", completed_at: null };
    }

    return res.status(200).json({ success: true, data: material });
  } catch (err) {
    console.error("[AcademicMaterial] getMaterialById error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/**
 * PUT /api/v1/academic/materials/:id
 */
async function updateMaterial(req, res) {
  try {
    const materialId = req.params.id;
    const user = req.user;
    const { title, description, notes_content, required_flag, status, position, change_summary } = req.body;

    const [existing] = await pool.query("SELECT * FROM academic_materials WHERE material_id = ?", [materialId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: "Material not found" });
    }

    const mat = existing[0];
    const uploadedFile = req.file || (req.files && req.files.file && req.files.file[0]);

    let newVersion = mat.version;
    let newFileRef = mat.file_ref;
    let newMime = mat.mime_type;
    let newSize = mat.file_size;

    const effectiveDesc = notes_content !== undefined ? notes_content : description;
    const titleChanged = title !== undefined && title.trim() !== mat.title;
    const descChanged = effectiveDesc !== undefined && effectiveDesc !== mat.description;
    const reqFlagChanged =
      required_flag !== undefined &&
      ((required_flag === true || required_flag === 1 || required_flag === "1" ? 1 : 0) !== mat.required_flag);

    const contentChanged = Boolean(uploadedFile || titleChanged || descChanged || reqFlagChanged);

    // If published and content changed (or new file), bump version and create snapshot
    if (mat.status === "Published" && contentChanged) {
      newVersion += 1;
      if (uploadedFile) {
        newFileRef = uploadedFile.path;
        newMime = uploadedFile.mimetype;
        newSize = uploadedFile.size;
      }
      const summaryParts = [];
      if (uploadedFile) summaryParts.push("File updated");
      if (titleChanged) summaryParts.push("Title updated");
      if (descChanged) summaryParts.push("Content updated");
      if (reqFlagChanged) summaryParts.push("Requirement flag updated");

      const summary = change_summary || (summaryParts.length > 0 ? summaryParts.join(", ") : "Published content updated");

      await pool.query(
        `INSERT INTO academic_material_versions
          (material_id, version, file_ref, mime_type, file_size, change_summary, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [materialId, newVersion, newFileRef, newMime, newSize, summary, user.user_id],
      );
    } else if (uploadedFile) {
      newFileRef = uploadedFile.path;
      newMime = uploadedFile.mimetype;
      newSize = uploadedFile.size;
    }

    const updates = ["version = ?", "file_ref = ?", "mime_type = ?", "file_size = ?"];
    const params = [newVersion, newFileRef, newMime, newSize];

    if (title !== undefined) {
      updates.push("title = ?");
      params.push(title.trim());
    }

    if (effectiveDesc !== undefined) {
      updates.push("description = ?");
      params.push(effectiveDesc);
    }

    if (required_flag !== undefined) {
      updates.push("required_flag = ?");
      params.push(required_flag === true || required_flag === 1 || required_flag === "1" ? 1 : 0);
    }

    if (status !== undefined) {
      updates.push("status = ?");
      params.push(status === "Published" ? "Published" : "Draft");
    }

    if (position !== undefined) {
      updates.push("position = ?");
      params.push(parseInt(position, 10));
    }

    if (uploadedFile || descChanged) {
      const extracted = await extractTextFromMaterial({
        type: mat.type,
        fileRef: newFileRef,
        contentText: effectiveDesc !== undefined ? effectiveDesc : mat.description,
        description: effectiveDesc !== undefined ? effectiveDesc : mat.description,
      });
      if (extracted) {
        updates.push("extracted_text_ref = ?");
        params.push(extracted);
      }
    }

    params.push(materialId);
    await pool.query(`UPDATE academic_materials SET ${updates.join(", ")}, updated_at = NOW() WHERE material_id = ?`, params);

    await logAcademicEvent({
      personId: user.user_id,
      locationId: `ACAD-MAT-${materialId}`,
      eventType: "MATERIAL_UPDATED",
      payload: { materialId, newVersion, updates: req.body },
    });

    return res.status(200).json({ success: true, message: "Material updated successfully", version: newVersion });
  } catch (err) {
    console.error("[AcademicMaterial] updateMaterial error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/**
 * POST /api/v1/academic/materials/:id/publish
 */
async function togglePublishMaterial(req, res) {
  try {
    const materialId = req.params.id;
    const { status = "Published" } = req.body;

    const [existing] = await pool.query("SELECT * FROM academic_materials WHERE material_id = ?", [materialId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: "Material not found" });
    }

    const newStatus = status === "Published" ? "Published" : "Draft";
    await pool.query("UPDATE academic_materials SET status = ?, updated_at = NOW() WHERE material_id = ?", [
      newStatus,
      materialId,
    ]);

    await logAcademicEvent({
      personId: req.user.user_id,
      locationId: `ACAD-MAT-${materialId}`,
      eventType: newStatus === "Published" ? "MATERIAL_PUBLISHED" : "MATERIAL_UNPUBLISHED",
      payload: { materialId, status: newStatus },
    });

    return res.status(200).json({ success: true, message: `Material ${newStatus.toLowerCase()} successfully` });
  } catch (err) {
    console.error("[AcademicMaterial] togglePublishMaterial error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/**
 * DELETE /api/v1/academic/materials/:id
 */
async function deleteMaterial(req, res) {
  try {
    const materialId = req.params.id;

    const [existing] = await pool.query("SELECT * FROM academic_materials WHERE material_id = ?", [materialId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: "Material not found" });
    }

    const mat = existing[0];
    if (mat.file_ref && fs.existsSync(mat.file_ref)) {
      try {
        fs.unlinkSync(mat.file_ref);
      } catch (e) {
        console.warn("[AcademicMaterial] Could not unlink file:", e.message);
      }
    }

    await pool.query("DELETE FROM academic_materials WHERE material_id = ?", [materialId]);

    await logAcademicEvent({
      personId: req.user.user_id,
      locationId: `ACAD-MAT-${materialId}`,
      eventType: "MATERIAL_DELETED",
      payload: { materialId, title: mat.title },
    });

    return res.status(200).json({ success: true, message: "Material deleted successfully" });
  } catch (err) {
    console.error("[AcademicMaterial] deleteMaterial error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/**
 * PUT /api/v1/academic/materials/:id/progress
 * Student progress logging
 */
async function updateMaterialProgress(req, res) {
  try {
    const materialId = req.params.id;
    const user = req.user;
    const { percent = 100, status } = req.body;

    const [matRows] = await pool.query(
      `SELECT m.*, t.subject_id 
       FROM academic_materials m
       JOIN academic_topics t ON m.topic_id = t.topic_id
       WHERE m.material_id = ?`,
      [materialId],
    );
    if (matRows.length === 0) {
      return res.status(404).json({ success: false, message: "Material not found" });
    }

    const numPercent = Math.min(100, Math.max(0, parseInt(percent, 10)));
    let calculatedStatus = status || (numPercent >= 100 ? "COMPLETED" : numPercent > 0 ? "IN_PROGRESS" : "NOT_STARTED");
    const completedAt = numPercent >= 100 ? new Date() : null;

    await pool.query(
      `INSERT INTO academic_material_progress (person_id, material_id, percent, status, completed_at, last_accessed_at)
       VALUES (?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
        percent = GREATEST(percent, VALUES(percent)),
        status = CASE WHEN VALUES(percent) >= 100 THEN 'COMPLETED' ELSE VALUES(status) END,
        completed_at = CASE WHEN VALUES(percent) >= 100 AND completed_at IS NULL THEN NOW() ELSE completed_at END,
        last_accessed_at = NOW()`,
      [user.user_id, materialId, numPercent, calculatedStatus, completedAt],
    );

    await logAcademicEvent({
      personId: user.user_id,
      locationId: `ACAD-MAT-${materialId}`,
      eventType: numPercent >= 100 ? "MATERIAL_COMPLETED" : "MATERIAL_PROGRESS",
      payload: { materialId, percent: numPercent, status: calculatedStatus },
    });

    return res.status(200).json({
      success: true,
      message: "Progress updated",
      data: {
        material_id: parseInt(materialId, 10),
        percent: numPercent,
        status: calculatedStatus,
        completed_at: completedAt,
      },
    });
  } catch (err) {
    console.error("[AcademicMaterial] updateMaterialProgress error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/**
 * GET /api/v1/academic/materials/:id/signed-url
 * Generates short-lived HMAC-signed download link (AC-SEC-01)
 */
async function generateSignedDownloadUrl(req, res) {
  try {
    const materialId = req.params.id;
    const user = req.user;

    const [rows] = await pool.query(
      `SELECT m.*, t.subject_id 
       FROM academic_materials m
       JOIN academic_topics t ON m.topic_id = t.topic_id
       WHERE m.material_id = ?`,
      [materialId],
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Material not found" });
    }

    const mat = rows[0];

    if (!mat.file_ref) {
      return res.status(400).json({ success: false, message: "Material does not have an associated file" });
    }

    // Role-based checks
    if (user.role === "STUDENT") {
      if (mat.status !== "Published") {
        return res.status(403).json({ success: false, message: "Material is not yet published" });
      }
      const enrolled = await isStudentEnrolledInSubject(user.student_id, mat.subject_id);
      if (!enrolled) {
        return res.status(403).json({
          success: false,
          message: "Access denied. You are not enrolled in this subject.",
        });
      }
    } else if (user.role === "FACULTY") {
      const authorized = await isFacultyAuthorizedForSubject(user.faculty_id, mat.subject_id);
      if (!authorized) {
        return res.status(403).json({
          success: false,
          message: "Access denied. You are not assigned to or authorized for this subject.",
        });
      }
    }

    const secret = getSigningSecret();
    const expires = Date.now() + 5 * 60 * 1000; // 5 minutes
    const signature = crypto
      .createHmac("sha256", secret)
      .update(`${materialId}:${user.user_id}:${expires}`)
      .digest("hex");

    const downloadUrl = `/api/v1/academic/materials/${materialId}/download?expires=${expires}&user_id=${user.user_id}&signature=${signature}`;

    return res.status(200).json({
      success: true,
      data: {
        material_id: parseInt(materialId, 10),
        download_url: downloadUrl,
        expires_at: new Date(expires).toISOString(),
        expires_in_seconds: 300,
      },
    });
  } catch (err) {
    console.error("[AcademicMaterial] generateSignedDownloadUrl error:", err);
    return res.status(500).json({ success: false, message: "Failed to generate signed download URL" });
  }
}

/**
 * GET /api/v1/academic/materials/:id/download
 * Serves secure file stream from storage outside web root
 * Supports both Bearer token auth (req.user) and short-lived HMAC signed query params
 */
async function downloadMaterial(req, res) {
  try {
    const materialId = req.params.id;
    let user = req.user;

    // Check for query-based HMAC signature auth
    const { expires, user_id, signature } = req.query;
    if (signature && expires && user_id) {
      const expiresNum = Number(expires);
      if (isNaN(expiresNum) || Date.now() > expiresNum) {
        return res.status(403).json({
          success: false,
          message: "Signed download link has expired",
          code: "SIGNATURE_EXPIRED",
        });
      }

      const secret = getSigningSecret();
      const expectedSignature = crypto
        .createHmac("sha256", secret)
        .update(`${materialId}:${user_id}:${expires}`)
        .digest("hex");

      const sigBuffer = Buffer.from(String(signature), "hex");
      const expectedBuffer = Buffer.from(expectedSignature, "hex");

      if (
        sigBuffer.length !== expectedBuffer.length ||
        !crypto.timingSafeEqual(sigBuffer, expectedBuffer)
      ) {
        return res.status(403).json({
          success: false,
          message: "Invalid or tampered download signature",
          code: "INVALID_SIGNATURE",
        });
      }

      const [userRows] = await pool.query(
        "SELECT user_id, username, role, faculty_id, student_id, is_active FROM users WHERE user_id = ?",
        [user_id],
      );

      if (userRows.length === 0 || !userRows[0].is_active) {
        return res.status(403).json({
          success: false,
          message: "User account not found or inactive",
        });
      }

      user = userRows[0];
    }

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Authentication or valid signed download URL required",
      });
    }

    const [rows] = await pool.query(
      `SELECT m.*, t.subject_id 
       FROM academic_materials m
       JOIN academic_topics t ON m.topic_id = t.topic_id
       WHERE m.material_id = ?`,
      [materialId],
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Material not found" });
    }

    const mat = rows[0];

    // Verify student permissions
    if (user.role === "STUDENT") {
      if (mat.status !== "Published") {
        return res.status(403).json({ success: false, message: "Material is not yet published" });
      }
      const enrolled = await isStudentEnrolledInSubject(user.student_id, mat.subject_id);
      if (!enrolled) {
        return res.status(403).json({
          success: false,
          message: "Access denied. You are not enrolled in this subject.",
        });
      }
    }

    if (user.role === "FACULTY") {
      const authorized = await isFacultyAuthorizedForSubject(user.faculty_id, mat.subject_id);
      if (!authorized) {
        return res.status(403).json({
          success: false,
          message: "Access denied. You are not assigned to or authorized for this subject.",
        });
      }
    }

    if (!mat.file_ref) {
      return res.status(400).json({ success: false, message: "Material does not have an associated file" });
    }

    const resolvedPath = path.resolve(mat.file_ref);
    if (!isPathInsideStorage(resolvedPath)) {
      return res.status(403).json({ success: false, message: "Access to the requested file path is restricted" });
    }

    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ success: false, message: "Stored file not found on disk" });
    }

    await logAcademicEvent({
      personId: user.user_id,
      locationId: `ACAD-MAT-${materialId}`,
      eventType: "MATERIAL_DOWNLOAD",
      payload: { materialId, file_name: path.basename(resolvedPath) },
    });

    const isInline = req.path.endsWith("/view") || req.query.disposition === "inline";
    const dispositionType = isInline ? "inline" : "attachment";

    let ext = path.extname(resolvedPath);
    if (!ext) {
      if (mat.type === "PDF" || mat.mime_type === "application/pdf") ext = ".pdf";
      else if (mat.type === "Slide") ext = ".pptx";
      else if (mat.type === "Video") ext = ".mp4";
      else ext = ".txt";
    }

    const cleanTitle = (mat.title || "academic_material")
      .trim()
      .replace(/[^a-zA-Z0-9_\-\. ]/g, "")
      .replace(/\s+/g, "_");
    const filename = `${cleanTitle}${ext}`;

    res.setHeader("Content-Disposition", `${dispositionType}; filename="${filename}"`);
    res.setHeader("Content-Type", mat.mime_type || "application/octet-stream");

    const stream = fs.createReadStream(resolvedPath);
    return stream.pipe(res);
  } catch (err) {
    console.error("[AcademicMaterial] downloadMaterial error:", err);
    return res.status(500).json({ success: false, message: "Failed to download material" });
  }
}

/**
 * PUT /api/v1/academic/topics/:id/materials/reorder
 */
async function reorderMaterials(req, res) {
  const conn = await pool.getConnection();
  try {
    const topicId = req.params.id;
    const { materials } = req.body;

    if (!Array.isArray(materials) || materials.length === 0) {
      return res.status(400).json({ success: false, message: "materials array is required" });
    }

    await conn.beginTransaction();

    for (const item of materials) {
      if (item.material_id && item.position !== undefined) {
        await conn.query(
          "UPDATE academic_materials SET position = ?, updated_at = NOW() WHERE material_id = ? AND topic_id = ?",
          [item.position, item.material_id, topicId],
        );
      }
    }

    await conn.commit();

    await logAcademicEvent({
      personId: req.user.user_id,
      locationId: `ACAD-TOPIC-${topicId}`,
      eventType: "MATERIALS_REORDERED",
      payload: { topicId, count: materials.length },
    });

    return res.status(200).json({ success: true, message: "Materials reordered successfully" });
  } catch (err) {
    await conn.rollback();
    console.error("[AcademicMaterial] reorderMaterials error:", err);
    return res.status(500).json({ success: false, message: "Failed to reorder materials" });
  } finally {
    conn.release();
  }
}

module.exports = {
  getTopicMaterials,
  createMaterial,
  getMaterialById,
  updateMaterial,
  togglePublishMaterial,
  deleteMaterial,
  updateMaterialProgress,
  downloadMaterial,
  generateSignedDownloadUrl,
  reorderMaterials,
  isPathInsideStorage,
};

