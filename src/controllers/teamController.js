const TeamModel = require("../models/teamModel");

const ALLOWED_MIME = ["image/jpeg", "image/webp", "image/png"];
// The admin UI encodes a 512x512 JPEG, which lands well under 100KB. The cap
// is generous enough for a PNG of the same crop while still keeping the
// roster's stored bytes small.
const MAX_PHOTO_BYTES = 400 * 1024;

function badRequest(res, message) {
  return res.status(400).json({ success: false, error: message, message });
}

/** Decodes a base64 image data URL, or null if it isn't one we accept. */
function parseDataUrl(dataUrl) {
  const match = /^data:([a-z/+.-]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!match) return null;

  const mime = match[1].toLowerCase();
  if (!ALLOWED_MIME.includes(mime)) return null;

  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length === 0) return null;

  return { mime, buffer };
}

/**
 * Absolute URL for a stored photo. Derived from the request so this service
 * needs no new env var; AUTH_PUBLIC_URL overrides it for deployments behind a
 * proxy that rewrites the host.
 */
function photoUrl(req, id, version) {
  const base = (
    process.env.AUTH_PUBLIC_URL || `${req.protocol}://${req.get("host")}`
  ).replace(/\/+$/, "");
  return `${base}/team/photo/${id}?v=${version}`;
}

function handleError(res, error, fallbackMessage) {
  const statusCode = error.statusCode || 500;
  if (statusCode === 500) {
    console.error(fallbackMessage, error);
  }
  res.status(statusCode).json({
    success: false,
    error: statusCode === 500 ? fallbackMessage : error.message,
    message: error.message,
  });
}

/**
 * Team Controller - Handle HTTP requests for the public roster and admin team management
 */
class TeamController {
  /**
   * GET /team
   * Public roster listing (whitelisted columns only)
   */
  static async list(req, res) {
    try {
      const members = await TeamModel.listPublic();
      res.json({ success: true, members });
    } catch (error) {
      handleError(res, error, "Failed to list team members");
    }
  }

  /**
   * GET /team/admin/all
   * Admin: every column, including inactive entries
   */
  static async adminList(req, res) {
    try {
      const members = await TeamModel.listAdmin();
      res.json({ success: true, members });
    } catch (error) {
      handleError(res, error, "Failed to list team members");
    }
  }

  /**
   * POST /team/admin
   * Admin: create a team member
   */
  static async create(req, res) {
    try {
      const member = await TeamModel.create(req.body);
      res.status(201).json({ success: true, member });
    } catch (error) {
      handleError(res, error, "Failed to create team member");
    }
  }

  /**
   * PUT /team/admin/:id
   * Admin: update a team member
   */
  static async update(req, res) {
    try {
      const member = await TeamModel.update(req.params.id, req.body);
      if (!member) {
        return res.status(404).json({ success: false, error: "Team member not found" });
      }
      res.json({ success: true, member });
    } catch (error) {
      handleError(res, error, "Failed to update team member");
    }
  }

  /**
   * DELETE /team/admin/:id
   * Admin: soft-delete (is_public = false)
   */
  static async deactivate(req, res) {
    try {
      const member = await TeamModel.deactivate(req.params.id);
      if (!member) {
        return res.status(404).json({ success: false, error: "Team member not found" });
      }
      res.json({ success: true, member });
    } catch (error) {
      handleError(res, error, "Failed to deactivate team member");
    }
  }

  /**
   * PUT /team/admin/:id/photo
   * Admin: store a cropped photo. Body: { data_url }.
   *
   * The admin UI crops and encodes in the browser (fixed square, 512px), so
   * this only validates and stores — no server-side image processing, and
   * therefore no image dependency in this service.
   */
  static async setPhoto(req, res) {
    try {
      const { data_url: dataUrl, width, height } = req.body || {};
      if (!dataUrl || typeof dataUrl !== "string") {
        return badRequest(res, "data_url is required");
      }

      const parsed = parseDataUrl(dataUrl);
      if (!parsed) {
        return badRequest(
          res,
          `data_url must be a base64 image data URL (${ALLOWED_MIME.join(", ")})`
        );
      }
      if (parsed.buffer.length > MAX_PHOTO_BYTES) {
        return badRequest(
          res,
          `image is ${parsed.buffer.length} bytes; the limit is ${MAX_PHOTO_BYTES}`
        );
      }

      const result = await TeamModel.savePhoto(
        req.params.id,
        {
          mime: parsed.mime,
          buffer: parsed.buffer,
          width: Number.isFinite(width) ? Math.round(width) : null,
          height: Number.isFinite(height) ? Math.round(height) : null,
        },
        (version) => photoUrl(req, req.params.id, version)
      );

      if (!result) {
        return res
          .status(404)
          .json({ success: false, error: "Team member not found" });
      }

      res.json({
        success: true,
        member: result.member,
        byte_size: result.byteSize,
      });
    } catch (error) {
      handleError(res, error, "Failed to save team member photo");
    }
  }

  /**
   * GET /team/photo/:id
   * Public: serve the stored bytes.
   *
   * Cached immutably — safe because image_url carries a ?v= stamp that
   * changes on every upload, so a replaced photo is simply a different URL.
   */
  static async getPhoto(req, res) {
    try {
      const photo = await TeamModel.getPhoto(req.params.id);
      if (!photo) {
        return res.status(404).json({ success: false, error: "Photo not found" });
      }

      const etag = `"${req.params.id}-${new Date(photo.updated_at).getTime()}"`;
      if (req.headers["if-none-match"] === etag) {
        return res.status(304).end();
      }

      res.set({
        "Content-Type": photo.mime,
        "Content-Length": String(photo.bytes.length),
        ETag: etag,
        "Cache-Control": "public, max-age=31536000, immutable",
      });
      res.send(photo.bytes);
    } catch (error) {
      handleError(res, error, "Failed to fetch team member photo");
    }
  }

  /**
   * DELETE /team/admin/:id/photo
   * Admin: drop the stored photo.
   */
  static async deletePhoto(req, res) {
    try {
      const { removed, member } = await TeamModel.deletePhoto(req.params.id);
      if (!removed) {
        return res.status(404).json({ success: false, error: "Photo not found" });
      }
      res.json({ success: true, member });
    } catch (error) {
      handleError(res, error, "Failed to delete team member photo");
    }
  }
}

module.exports = TeamController;
