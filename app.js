require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { initializeFirebase } = require("./src/config/firebase");
const { pool } = require("./src/config/database");

// Import routes
const authRoutes = require("./src/routes/authRoutes");
const eventRoutes = require("./src/routes/eventRoutes");
const radarRoutes = require("./src/routes/radarRoutes");
const teamRoutes = require("./src/routes/teamRoutes");
const adminRoutes = require("./src/routes/adminRoutes");
const analyticsRoutes = require("./src/routes/analyticsRoutes");

const app = express();
const PORT = process.env.PORT || 3000;

// Initialize Firebase & Database
const startupChecks = async () => {
  // Check Firebase initialization
  try {
    initializeFirebase();
  } catch (error) {
    console.error("✗ Firebase initialization failed:", error.message);
    process.exit(1);
  }

  // Check database connectivity
  try {
    await pool.query("SELECT NOW()");
  } catch (error) {
    console.error("✗ Database connection failed:", error.message);
    process.exit(1);
  }

  // If both passed:
  console.log("✓ Firebase initialized");
  console.log("✓ Database connected");
  console.log("🚀 Auth Service is starting up...");
};

startupChecks();

// Middleware
app.use(cors({ origin: process.env.CORS_ORIGIN || "*" }));
// Admin team routes carry base64 team photos, which sail past express.json()'s
// default 100kb limit and 413 before reaching any handler. This runs first and
// claims those requests; the general parser below sees req._body already set
// and passes them through, so every other endpoint keeps the tight default.
app.use("/team/admin", express.json({ limit: "6mb" }));
app.use(express.json());

// Routes
app.use("/auth", authRoutes);
app.use("/events", eventRoutes);
app.use("/radar", radarRoutes);
app.use("/team", teamRoutes);
app.use("/admin", adminRoutes);
app.use("/analytics", analyticsRoutes);

// Health check endpoint
app.get("/health", (req, res) => {
  res.status(200).json({ status: "healthy" });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: "Not found" });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error("Error:", err.stack);
  res.status(500).json({ error: "Internal server error" });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Auth Service running at http://localhost:${PORT}`);
});
