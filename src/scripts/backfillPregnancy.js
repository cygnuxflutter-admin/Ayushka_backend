/**
 * Sets isPregnant on cows that were already pregnant before that field existed.
 *
 *   npm run backfill:pregnancy             shows what would change
 *   npm run backfill:pregnancy -- --apply  saves the changes
 */
const mongoose = require('mongoose');
const env = require('../config/env');
const Cow = require('../models/cow.model');
const CowMating = require('../models/CowMating');

const tags = (cows) => cows.map((cow) => cow.tag_id || cow._id).join(', ');

const backfillPregnancy = async ({ apply = false } = {}) => {
  const notMarked = {
    isFemale: true,
    isPregnant: { $ne: true },
    isDelete: { $ne: true },
    isDied: { $ne: true },
  };

  const pregnantFilter = { ...notMarked, breedingStatus: 'PREGNANT' };
  const pregnant = await Cow.find(pregnantFilter).select('tag_id').lean();

  // A pregnancy record but another breeding status: a person has to decide
  const activeIds = await CowMating.distinct('cowId', { status: 'PREGNANT', isDeleted: false });
  const unclear = await Cow.find({
    ...notMarked,
    _id: { $in: activeIds },
    breedingStatus: { $ne: 'PREGNANT' },
  })
    .select('tag_id')
    .lean();

  let updated = 0;
  if (apply && pregnant.length > 0) {
    const result = await Cow.updateMany(
      { ...pregnantFilter, _id: { $in: pregnant.map((cow) => cow._id) } },
      { $set: { isPregnant: true } },
    );
    updated = result.modifiedCount;
  }
  return { pregnant, unclear, updated };
};

const run = async () => {
  const apply = process.argv.includes('--apply');
  try {
    await mongoose.connect(env.mongoUri, { autoIndex: false, autoCreate: false });
    const { host, name } = mongoose.connection;
    console.log(`Database: ${name} on ${host}`);

    const { pregnant, unclear, updated } = await backfillPregnancy({ apply });
    console.log(`Pregnant cows not marked yet: ${pregnant.length}${pregnant.length ? ` (${tags(pregnant)})` : ''}`);
    if (unclear.length > 0) {
      console.log(`Check by hand, pregnancy record but different status: ${tags(unclear)}`);
    }
    console.log(apply ? `Updated: ${updated}` : 'Nothing saved. Add -- --apply to save.');
  } catch (error) {
    console.error('Backfill failed:', error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  run();
}

module.exports = backfillPregnancy;
