const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const asyncHandler = require('../utils/asyncHandler');
const { isSuperAdmin, assertGaushalaAccess } = require('../utils/roles');

/**
 * Ensures the record in req.params.id belongs to the user's gaushala.
 * Must run after an authentication middleware (auth / checkPermission).
 * Superadmin can access records of every gaushala.
 *
 * @param {import('mongoose').Model} Model - Model with a gaushalaId field
 */
const requireRecordAccess = (Model) =>
  asyncHandler(async (req, res, next) => {
    if (isSuperAdmin(req.user)) {
      return next();
    }

    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      throw new AppError('Invalid resource identifier', 400);
    }

    const record = await Model.findById(id).select('gaushalaId').lean();
    if (!record) {
      throw new AppError('Record not found', 404);
    }

    if (!record.gaushalaId) {
      throw new AppError('Access denied: record is not assigned to your gaushala', 403);
    }
    assertGaushalaAccess(req.user, record.gaushalaId);
    next();
  });

module.exports = requireRecordAccess;
