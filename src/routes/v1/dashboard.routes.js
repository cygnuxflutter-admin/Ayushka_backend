const express = require('express');
const dashboardController = require('../../controllers/dashboard.controller');
const auth = require('../../middlewares/auth');

const router = express.Router();

// GET /api/v1/dashboard/alerts-summary?gaushalaId=<ID>
router.get('/alerts-summary', auth, dashboardController.getAlertsSummary);

module.exports = router;
