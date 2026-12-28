const { query, transaction } = require("../config/database");

function eventError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

async function lockEvent(client, eventId) {
  const result = await client.query(
    "SELECT *, starts_at > clock_timestamp() AS registration_open FROM events WHERE id = $1 FOR UPDATE",
    [eventId]
  );
  if (!result.rows[0]) throw eventError(404, "Event not found");
  return result.rows[0];
}

async function countRegistered(client, eventId) {
  const result = await client.query(
    "SELECT COUNT(*)::int AS count FROM event_registrations WHERE event_id = $1 AND status = 'registered'",
    [eventId]
  );
  return result.rows[0].count;
}

async function getRegistration(client, eventId, userId) {
  const result = await client.query(
    `SELECT r.id, r.event_id, r.user_id, r.status, r.registered_at,
            CASE WHEN e.status IN ('published', 'ended') AND r.status = 'registered'
                 THEN r.ticket_code END AS ticket_code,
            ci.checked_in_at
     FROM event_registrations r
     JOIN events e ON e.id = r.event_id
     LEFT JOIN event_checkins ci ON ci.event_id = r.event_id AND ci.user_id = r.user_id
     WHERE r.event_id = $1 AND r.user_id = $2 AND r.status != 'cancelled'`,
    [eventId, userId]
  );
  return result.rows[0] || null;
}

/**
 * Event Model - Database operations for events, registrations, checkins, certificates
 */
class EventModel {
  /**
   * Create a new event
   * @param {Object} data - Event data (must include slug)
   * @returns {Object} Created event
   */
  static async create(data) {
    const result = await query(
      `INSERT INTO events
         (slug, title, description, cover_image_url, location, starts_at, ends_at, capacity, status, certificate_type, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        data.slug,
        data.title,
        data.description || null,
        data.cover_image_url || null,
        data.location || null,
        data.starts_at,
        data.ends_at || null,
        data.capacity ?? null,
        data.status || "draft",
        data.certificate_type || "participation",
        data.created_by || null,
      ]
    );
    return result.rows[0];
  }

  /**
   * Update an event's fields
   * @param {string} id - Event ID
   * @param {Object} data - Fields to update
   * @returns {Object|null} Updated event or null
   */
  static async update(id, data) {
    const allowedFields = [
      "title",
      "description",
      "cover_image_url",
      "location",
      "starts_at",
      "ends_at",
      "capacity",
      "status",
      "certificate_type",
    ];
    const updateFields = [];
    const values = [];
    let paramIndex = 1;

    for (const key of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(data, key)) {
        updateFields.push(`${key} = $${paramIndex}`);
        values.push(data[key]);
        paramIndex++;
      }
    }

    if (updateFields.length === 0) {
      throw new Error("No valid fields to update");
    }

    values.push(id);
    return transaction(async (client) => {
      await lockEvent(client, id);
      if (data.capacity != null && data.capacity < await countRegistered(client, id)) {
        throw eventError(409, "Capacity cannot be lower than the confirmed registration count");
      }
      const result = await client.query(
        `UPDATE events SET ${updateFields.join(", ")} WHERE id = $${paramIndex} RETURNING *`,
        values
      );
      return result.rows[0];
    });
  }

  static async findById(id) {
    const result = await query("SELECT * FROM events WHERE id = $1", [id]);
    return result.rows[0] || null;
  }

  static async findBySlug(slug) {
    const result = await query(
      `SELECT e.*,
         (SELECT COUNT(*)::int FROM event_registrations r
            WHERE r.event_id = e.id AND r.status = 'registered') AS registered_count
       FROM events e
       WHERE e.slug = $1`,
      [slug]
    );
    return result.rows[0] || null;
  }

  /**
   * List published events (public)
   * @param {Object} filters - { upcoming: true|false|undefined }
   */
  static async list({ upcoming } = {}) {
    let sql = `
      SELECT e.*,
        (SELECT COUNT(*)::int FROM event_registrations r
           WHERE r.event_id = e.id AND r.status = 'registered') AS registered_count
      FROM events e
      WHERE e.status = 'published'
    `;
    if (upcoming === true) {
      sql += " AND e.starts_at >= CURRENT_TIMESTAMP";
    } else if (upcoming === false) {
      sql += " AND e.starts_at < CURRENT_TIMESTAMP";
    }
    sql += " ORDER BY e.starts_at ASC";
    const result = await query(sql);
    return result.rows;
  }

  /**
   * List events of any status (admin only)
   * @param {Object} filters - { status? }
   */
  static async adminList({ status } = {}) {
    let sql = `
      SELECT e.*,
        (SELECT COUNT(*)::int FROM event_registrations r
           WHERE r.event_id = e.id AND r.status = 'registered') AS registered_count
      FROM events e
    `;
    const params = [];
    if (status) {
      params.push(status);
      sql += ` WHERE e.status = $${params.length}`;
    }
    sql += " ORDER BY e.starts_at DESC";
    const result = await query(sql, params);
    return result.rows;
  }

  static async register(eventId, userId) {
    return transaction(async (client) => {
      const event = await lockEvent(client, eventId);
      const registration = await getRegistration(client, eventId, userId);
      if (registration?.status === "registered") return registration;

      if (event.status !== "published" || !event.registration_open) {
        throw eventError(409, "Event is not open for registration");
      }
      if (registration?.status === "waitlisted") {
        throw eventError(409, "You are already on the waitlist");
      }
      if (event.capacity !== null && await countRegistered(client, eventId) >= event.capacity) {
        throw eventError(409, "Event is full");
      }

      await client.query(
        `INSERT INTO event_registrations (event_id, user_id, status)
         VALUES ($1, $2, 'registered')
         ON CONFLICT (event_id, user_id) DO UPDATE SET
           status = 'registered', registered_at = CURRENT_TIMESTAMP`,
        [eventId, userId]
      );
      return getRegistration(client, eventId, userId);
    });
  }

  static async cancelRegistration(eventId, userId) {
    return transaction(async (client) => {
      await lockEvent(client, eventId);
      const registration = await getRegistration(client, eventId, userId);
      if (registration?.checked_in_at) {
        throw eventError(409, "A checked-in ticket cannot be cancelled");
      }
      const result = await client.query(
        `UPDATE event_registrations SET status = 'cancelled'
         WHERE event_id = $1 AND user_id = $2 AND status IN ('registered', 'waitlisted')
         RETURNING id`,
        [eventId, userId]
      );
      return result.rows[0] || null;
    });
  }

  static async getRegistration(eventId, userId) {
    return getRegistration({ query }, eventId, userId);
  }

  static async listAttendees(eventId) {
    const result = await query(
      `SELECT
         u.id AS user_id, u.full_name, u.email, u.matric_no, u.department,
         r.registered_at,
         ci.checked_in_at,
         cert.status AS certificate_status,
         cert.download_url AS certificate_url
       FROM event_registrations r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN event_checkins ci ON ci.event_id = r.event_id AND ci.user_id = r.user_id
       LEFT JOIN certificates cert ON cert.event_id = r.event_id AND cert.user_id = r.user_id
       WHERE r.event_id = $1 AND r.status = 'registered'
       ORDER BY r.registered_at ASC`,
      [eventId]
    );
    return result.rows;
  }

  /**
   * Record attendance and create a pending certificate row.
   * Idempotent: re-checking in an already-checked-in user is a no-op on the
   * checkin/certificate inserts and simply returns the existing certificate row
   * (this is what lets certificate issuance be retried by re-checking in).
   */
  static async checkIn(eventId, { userId, ticketCode }, adminId) {
    return transaction(async (client) => {
      const event = await lockEvent(client, eventId);
      if (event.status !== "published" && event.status !== "ended") {
        throw eventError(409, "This event is not available for check-in");
      }
      const match = ticketCode ? "r.ticket_code = $2" : "r.user_id = $2";
      const registration = await client.query(
        `SELECT r.user_id, u.full_name, u.email
         FROM event_registrations r JOIN users u ON u.id = r.user_id
         WHERE r.event_id = $1 AND ${match} AND r.status = 'registered'`,
        [eventId, ticketCode || userId]
      );
      const attendee = registration.rows[0];
      if (!attendee) {
        throw eventError(404, ticketCode
          ? "This ticket is invalid for this event"
          : "User is not registered for this event");
      }

      const keys = [eventId, attendee.user_id];
      const inserted = await client.query(
        `INSERT INTO event_checkins (event_id, user_id, checked_in_by)
         VALUES ($1, $2, $3)
         ON CONFLICT (event_id, user_id) DO NOTHING
         RETURNING checked_in_at`,
        [...keys, adminId]
      );
      const alreadyCheckedIn = inserted.rowCount === 0;
      const checkin = alreadyCheckedIn
        ? await client.query(
          "SELECT checked_in_at FROM event_checkins WHERE event_id = $1 AND user_id = $2",
          keys
        )
        : inserted;

      const certTitle = `Certificate of ${event.certificate_type === "completion"
        ? "Completion" : "Participation"} — ${event.title}`;
      await client.query(
        `INSERT INTO certificates (event_id, user_id, title, status)
         VALUES ($1, $2, $3, 'pending')
         ON CONFLICT (user_id, event_id) DO NOTHING`,
        [...keys, certTitle]
      );
      const certResult = await client.query(
        "SELECT * FROM certificates WHERE event_id = $1 AND user_id = $2",
        keys
      );
      return {
        event,
        attendee,
        alreadyCheckedIn,
        checkedInAt: checkin.rows[0].checked_in_at,
        certificate: certResult.rows[0],
      };
    });
  }

  static async markCertificateIssued(certId, uniqueId, downloadUrl) {
    await query(
      `UPDATE certificates
       SET status = 'issued', cert_service_unique_id = $1, download_url = $2, issued_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [uniqueId, downloadUrl, certId]
    );
  }

  static async markCertificateFailed(certId) {
    await query("UPDATE certificates SET status = 'failed' WHERE id = $1", [certId]);
  }
}

module.exports = EventModel;
