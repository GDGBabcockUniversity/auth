const express = require("express");
const RadarController = require("../controllers/radarController");
const { authenticateToken } = require("../middleware/authMiddleware");

const router = express.Router();

/**
 * @route   POST /radar/scores
 * @desc    Record a game score
 * @access  Protected
 */
router.post("/scores", authenticateToken, RadarController.recordScore);

/**
 * @route   POST /radar/reads
 * @desc    Record reading time on an article
 * @access  Protected
 */
router.post("/reads", authenticateToken, RadarController.recordRead);

/**
 * @route   GET /radar/me/stats
 * @desc    Current member's RADAR stats (reads, games, streaks, writer stats)
 * @access  Protected
 */
router.get("/me/stats", authenticateToken, RadarController.getMyStats);

/**
 * @route   GET /radar/stats/chapter
 * @desc    Chapter-wide RADAR totals (counts only, no member identifiers)
 * @access  Public
 */
router.get("/stats/chapter", RadarController.getChapterStats);

module.exports = router;
