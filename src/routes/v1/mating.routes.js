const express = require('express');
const matingController = require('../../controllers/mating.controller');
const {
  validateRecordMating,
  validateUpdatePDStatus,
  validateRecordCalving,
  validateRecordAbortion,
  validateUpdateMating,
  validateRecordDirectPregnancy,
  validateRecordDirectCalving,
} = require('../../validators/mating.validator');
const checkPermission = require('../../middlewares/checkPermission');
const requireRecordAccess = require('../../middlewares/requireRecordAccess');
const CowMating = require('../../models/CowMating');

const router = express.Router();

// ==========================================
// ALERT / SPECIAL ENDPOINTS (Must come before /:id)
// ==========================================

// Repeat breeder cows (3 or more failed matings)
router.get(
  '/alerts/repeat-breeders',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'view'),
  matingController.getRepeatBreederAlerts,
);

// Matings due for Pregnancy Diagnosis (PD) check
router.get(
  '/alerts/pending-pd',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'view'),
  matingController.getPendingPDAlerts,
);

// Direct pregnancy entry (without heat or mating record)
router.post(
  '/direct-pregnancy',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'add'),
  validateRecordDirectPregnancy,
  matingController.recordDirectPregnancy,
);

// Direct calving / delivery entry (without heat or mating record)
router.post(
  '/direct-calving',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'add'),
  validateRecordDirectCalving,
  matingController.recordDirectCalving,
);

// ==========================================
// CRUD & STATUS ENDPOINTS
// ==========================================

// List all mating records
router.get(
  '/',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'view'),
  matingController.getMatingList,
);

// Get single mating record by ID
router.get(
  '/:id',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'view'),
  requireRecordAccess(CowMating),
  matingController.getMatingById,
);

// Record new mating
router.post(
  '/',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'add'),
  validateRecordMating,
  matingController.recordMating,
);

// Update mating details
router.post(
  '/:id/update',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'edit'),
  requireRecordAccess(CowMating),
  validateUpdateMating,
  matingController.updateMating,
);

// Update Pregnancy Diagnosis (PD) result (POSITIVE / NEGATIVE)
router.post(
  '/:id/pd-status',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'edit'),
  requireRecordAccess(CowMating),
  validateUpdatePDStatus,
  matingController.updatePDStatus,
);

// Record calving / delivery
router.post(
  '/:id/calving',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'edit'),
  requireRecordAccess(CowMating),
  validateRecordCalving,
  matingController.recordCalving,
);

// Record abortion
router.post(
  '/:id/abortion',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'edit'),
  requireRecordAccess(CowMating),
  validateRecordAbortion,
  matingController.recordAbortion,
);

// Delete mating record (soft delete)
router.post(
  '/:id/delete',
  checkPermission('MATING_MGMT', 'MATING_LIST', 'delete'),
  requireRecordAccess(CowMating),
  matingController.deleteMating,
);

module.exports = router;
