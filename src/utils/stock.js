const AppError = require('./AppError');

const MAX_ATTEMPTS = 20;
const roundQty = (value) => Number(Number(value).toFixed(3));

/**
 * Add (or subtract) stock without losing concurrent changes: the write only
 * succeeds if the stock still has the value that was read, otherwise it retries.
 *
 * @param {import('mongoose').Model} Model
 * @param {Object} filter Finds the document to change
 * @param {string} field Stock field name
 * @param {number} delta Positive to add, negative to subtract
 * @param {{ clamp?: boolean, extra?: (after: number) => Object }} [options]
 *   clamp: stop at 0 instead of failing; extra: more fields to set with the new stock
 * @returns {Promise<{ doc: Object|null, before: number, after: number, ok: boolean }>}
 *   doc is null when nothing matches; ok is false when there is not enough stock
 */
const changeStock = async (Model, filter, field, delta, { clamp = false, extra = null } = {}) => {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const doc = await Model.findOne(filter);
    if (!doc) return { doc: null, before: 0, after: 0, ok: false };

    const before = doc[field] || 0;
    let after = roundQty(before + delta);
    if (after < 0) {
      if (!clamp) return { doc, before, after: before, ok: false };
      after = 0;
    }

    const updated = await Model.findOneAndUpdate(
      { _id: doc._id, [field]: before === 0 ? { $in: [0, null] } : before },
      { $set: { [field]: after, ...(extra ? extra(after) : {}) } },
      { new: true },
    );
    if (updated) return { doc: updated, before, after, ok: true };
  }
  throw new AppError('Stock is being updated by someone else. Please try again', 409);
};

/**
 * Run several stock writes as one unit: if any step fails, the registered undo
 * steps run in reverse order and the original error is rethrown.
 *
 * @param {(onUndo: (undo: () => Promise<any>) => void) => Promise<any>} work
 */
const withUndo = async (work) => {
  const undoSteps = [];
  try {
    return await work((undo) => undoSteps.push(undo));
  } catch (error) {
    for (const undo of undoSteps.reverse()) {
      try {
        await undo();
      } catch (undoError) {
        console.error('Failed to undo a stock change:', undoError);
      }
    }
    throw error;
  }
};

module.exports = { changeStock, withUndo, roundQty };
