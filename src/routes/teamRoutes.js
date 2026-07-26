const express = require("express");
const TeamController = require("../controllers/teamController");
const { authenticateToken, requireRole } = require("../middleware/authMiddleware");

const router = express.Router();

/**
 * @route   GET /team
 * @desc    Public roster listing (whitelisted columns only)
 * @access  Public
 */
router.get("/", TeamController.list);

/**
 * @route   GET /team/admin/all
 * @desc    Full roster listing, including inactive entries
 * @access  Admin
 */
router.get("/admin/all", authenticateToken, requireRole(["admin"]), TeamController.adminList);

/**
 * @route   POST /team/admin
 * @desc    Create a team member
 * @access  Admin
 */
router.post("/admin", authenticateToken, requireRole(["admin"]), TeamController.create);

/**
 * @route   PUT /team/admin/:id
 * @desc    Update a team member
 * @access  Admin
 */
router.put("/admin/:id", authenticateToken, requireRole(["admin"]), TeamController.update);

/**
 * @route   DELETE /team/admin/:id
 * @desc    Soft-delete a team member (is_public = false)
 * @access  Admin
 */
router.delete("/admin/:id", authenticateToken, requireRole(["admin"]), TeamController.deactivate);

/**
 * @route   GET /team/photo/:id
 * @desc    Serve a team member's stored photo
 * @access  Public
 */
router.get("/photo/:id", TeamController.getPhoto);

/**
 * @route   PUT /team/admin/:id/photo
 * @desc    Store a cropped photo (body: { data_url }) and point image_url at it
 * @access  Admin
 */
router.put(
  "/admin/:id/photo",
  authenticateToken,
  requireRole(["admin"]),
  TeamController.setPhoto
);

/**
 * @route   DELETE /team/admin/:id/photo
 * @desc    Remove a stored photo
 * @access  Admin
 */
router.delete(
  "/admin/:id/photo",
  authenticateToken,
  requireRole(["admin"]),
  TeamController.deletePhoto
);

module.exports = router;
