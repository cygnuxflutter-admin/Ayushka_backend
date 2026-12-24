/**
 * Imports the last delivery and the current pregnancy of each cow from the old
 * CowFarm Pro app (SQLite farm.db), with the cows they need. The old app only has
 * the date of the last delivery, so earlier ones are saved as a number on the cow.
 *
 *   node src/scripts/importCowFarmBreeding.js <farm.db>          shows what would be added
 *   node src/scripts/importCowFarmBreeding.js <farm.db> --apply  saves it
 *
 * Only adds breeding records and never changes existing ones. Records that do not fit
 * together are listed for a person to check. It can be run again safely.
 */
const mongoose = require('mongoose');
const env = require('../config/env');
const BreedType = require('../models/BreedType');
const Cow = require('../models/cow.model');
const CowMating = require('../models/CowMating');
const Gaushala = require('../models/Gaushala');
const Shed = require('../models/Shed');
const { getTodayDateString, parseExcelDate } = require('../utils/date');
const { COWS_SQL, buildCow, normalize, readCowFarmDb } = require('./cowFarmDb');

const GESTATION_DAYS = 282;
const MAX_GESTATION_DAYS = 295; // The app calls a pregnancy overdue after this
const MIN_DAYS_BETWEEN_DELIVERIES = 240;
const DAY = 86400000;

const daysBetween = (from, to) => Math.round((new Date(to) - new Date(from)) / DAY);
const addDays = (date, days) => new Date(new Date(date).getTime() + days * DAY).toISOString().slice(0, 10);

const readSource = (file) =>
  readCowFarmDb(file, {
    cows: COWS_SQL,
    deliveries: `SELECT c.tag_number, v.birth_date, v.calving_count, v.calf_raw
      FROM cow_calvings v JOIN cows c ON c.id = v.cow_id ORDER BY v.birth_date`,
    pregnancies: `SELECT c.tag_number, p.conception_date, p.expected_due_date, p.sire
      FROM cow_pregnancies p JOIN cows c ON c.id = p.cow_id
      WHERE p.status = 'pregnant' ORDER BY p.conception_date DESC`,
  });

/** Works out what has to be added. Reads the database but never writes to it. */
const planImport = async (source, gaushalaId, today) => {
  const [cows, breeds, sheds, matings] = await Promise.all([
    // Tags are unique across all gaushalas and deleted cows
    Cow.find({})
      .select('tag_id gaushala_id isDelete isFemale isDied isActive breedingStatus previousDeliveries')
      .lean(),
    BreedType.find({}).select('breedName').lean(),
    Shed.find({ gaushalaId }).select('shedNumber shedName').lean(),
    CowMating.find({ gaushalaId, isDeleted: false })
      .select('cowId status matingDate pregnancyDate actualCalvingDate abortionDate')
      .lean(),
  ]);
  const cowByTag = new Map(cows.map((cow) => [normalize(cow.tag_id), cow]));
  const matingsOf = (cow) => matings.filter((m) => String(m.cowId) === String(cow._id));

  const plan = { cows: [], previousDeliveries: new Map(), deliveries: [], pregnancies: [], alreadyThere: 0, skipped: [], dueDatesFixed: [], vetar: [], pregnantCowIds: [], calvedCowIds: [] };
  const skip = (kind, tag, date, reason) => plan.skipped.push({ kind, tag, date, reason });
  const record = (cow, fields) => ({
    gaushalaId,
    cowId: cow._id,
    heatId: null,
    matingDate: '',
    matingType: 'DIRECT',
    entrySource: 'IMPORT',
    pdResult: 'POSITIVE',
    ...fields,
  });
  const lastDelivery = new Map();
  const findCow = (kind, tag, date) => {
    let cow = cowByTag.get(normalize(tag));
    const old = !cow && source.cows.find((c) => normalize(c.tag_number) === normalize(tag));
    if (old) {
      cow = buildCow(old, { gaushalaId, breeds, sheds });
      cows.push(cow);
      plan.cows.push(cow);
      cowByTag.set(normalize(tag), cow);
    }
    if (!cow) skip(kind, tag, date, 'cow is unknown');
    else if (cow.isDelete || String(cow.gaushala_id) !== String(gaushalaId)) skip(kind, tag, date, 'cow is deleted or belongs to another gaushala');
    else if (cow.isFemale === false) skip(kind, tag, date, 'cow is male in MongoDB');
    else if (parseExcelDate(date) !== date || date > today) skip(kind, tag, date, 'invalid or future date');
    else return cow;
    return null;
  };

  // ---- Last delivery of each cow
  for (const old of source.deliveries) {
    const date = old.birth_date;
    const cow = findCow('delivery', old.tag_number, date);
    if (!cow) continue;
    lastDelivery.set(String(cow._id), date);
    const known = matingsOf(cow).map((m) => m.actualCalvingDate).filter(Boolean);
    plan.vetar.push({ tag: old.tag_number, oldApp: old.calving_count, recorded: known.includes(date) ? known.length : known.length + 1 });
    if (known.includes(date)) {
      plan.alreadyThere += 1;
      continue;
    }
    const tooClose = known.find((d) => Math.abs(daysBetween(d, date)) < MIN_DAYS_BETWEEN_DELIVERIES);
    if (tooClose) {
      plan.vetar.at(-1).recorded = known.length;
      skip('delivery', old.tag_number, date, `MongoDB has a delivery on ${tooClose}, too close to this one`);
      continue;
    }
    const calf = String(old.calf_raw || '').trim();
    plan.deliveries.push(
      record(cow, {
        status: 'CALVED',
        actualCalvingDate: date,
        remarks: ['Imported from old app', calf && calf !== '-' && `calf: ${calf}`].filter(Boolean).join(', '),
      }),
    );
    if ((cow.breedingStatus || 'OPEN') === 'OPEN') plan.calvedCowIds.push(String(cow._id));
  }

  // ---- Deliveries the old app only counted. A number that is already saved stays.
  for (const { tag, oldApp, recorded } of plan.vetar) {
    const cow = cowByTag.get(normalize(tag));
    if (oldApp > recorded && !cow.previousDeliveries) plan.previousDeliveries.set(String(cow._id), oldApp - recorded);
  }

  // ---- Current pregnancy of each cow, newest first
  const seen = new Set();
  for (const old of source.pregnancies) {
    const date = old.conception_date;
    const cow = findCow('pregnancy', old.tag_number, date);
    if (!cow) continue;
    const id = String(cow._id);
    if (seen.has(id)) {
      skip('pregnancy', old.tag_number, date, 'older entry, the newer one is used');
      continue;
    }
    seen.add(id);
    const history = matingsOf(cow);
    if (history.some((m) => m.status === 'PREGNANT' && m.pregnancyDate === date)) {
      plan.alreadyThere += 1;
      continue;
    }
    const days = daysBetween(date, today);
    const reason =
      ((cow.isDied || cow.isActive === false) && 'cow has died or is inactive') ||
      (history.some((m) => m.status === 'PREGNANT') && 'MongoDB already has another active pregnancy') ||
      (history.some((m) => [m.actualCalvingDate, m.abortionDate].some((d) => d && d >= date)) &&
        'MongoDB has a later delivery or abortion') ||
      (lastDelivery.get(id) >= date && 'started before the last delivery') ||
      (days > MAX_GESTATION_DAYS && `${days} days, probably delivered already`);
    if (reason) {
      skip('pregnancy', old.tag_number, date, reason);
      continue;
    }
    const gap = daysBetween(date, old.expected_due_date);
    let expectedCalvingDate = old.expected_due_date;
    if (!(gap >= 270 && gap <= MAX_GESTATION_DAYS)) {
      expectedCalvingDate = addDays(date, GESTATION_DAYS);
      plan.dueDatesFixed.push({ tag: old.tag_number, pregnancy: date, oldDue: old.expected_due_date, newDue: expectedCalvingDate });
    }
    plan.pregnancies.push(
      record(cow, {
        status: 'PREGNANT',
        pdDate: date,
        pregnancyDate: date,
        expectedCalvingDate,
        bullNameOrTag: String(old.sire || '').trim(),
        remarks: 'Imported from old app',
      }),
    );
    plan.pregnantCowIds.push(id);
  }
  plan.calvedCowIds = plan.calvedCowIds.filter((id) => !plan.pregnantCowIds.includes(id));
  plan.tagOf = (id) => cows.find((cow) => String(cow._id) === String(id))?.tag_id;
  return plan;
};

const importCowFarmBreeding = async (source, { gaushalaId, apply = false, today = getTodayDateString() }) => {
  const plan = await planImport(source, gaushalaId, today);
  if (apply) {
    if (plan.cows.length > 0) await Cow.insertMany(plan.cows);
    for (const count of new Set(plan.previousDeliveries.values())) {
      const ids = [...plan.previousDeliveries].filter(([, value]) => value === count).map(([id]) => id);
      await Cow.updateMany({ _id: { $in: ids } }, { $set: { previousDeliveries: count } });
    }
    // Cow status first: if it stops before the records, running it again repeats both
    if (plan.calvedCowIds.length > 0) {
      await Cow.updateMany({ _id: { $in: plan.calvedCowIds } }, { $set: { breedingStatus: 'CALVED' } });
    }
    if (plan.pregnantCowIds.length > 0) {
      await Cow.updateMany({ _id: { $in: plan.pregnantCowIds } }, { $set: { breedingStatus: 'PREGNANT', isPregnant: true } });
    }
    const records = [...plan.deliveries, ...plan.pregnancies];
    if (records.length > 0) await CowMating.insertMany(records);
  }
  return plan;
};

const printPlan = (plan, source) => {
  console.log(`Old app: ${source.deliveries.length} deliveries, ${source.pregnancies.length} pregnancies`);
  console.log(`Already in MongoDB: ${plan.alreadyThere}`);
  console.log(`New cows: ${plan.cows.length} (${plan.cows.map((c) => c.tag_id + (c.isDied ? ' died' : '')).join(', ')})`);
  console.log(`Cows that get their older vetar count: ${plan.previousDeliveries.size}`);
  console.log(`New deliveries: ${plan.deliveries.length}`);
  console.log(`New active pregnancies: ${plan.pregnancies.length}`);
  console.log(`Cows set to CALVED: ${plan.calvedCowIds.length}, to PREGNANT: ${plan.pregnantCowIds.length}`);
  const due = plan.pregnancies.filter((p) => p.expectedCalvingDate <= addDays(getTodayDateString(), 30));
  console.log(`Due within 30 days or past due: ${due.map((p) => `${plan.tagOf(p.cowId)} (${p.expectedCalvingDate})`).join(', ') || 'none'}`);
  console.log(`\nNot imported, please check: ${plan.skipped.length}`);
  console.table(plan.skipped);
  console.log(`Expected date did not fit, recalculated: ${plan.dueDatesFixed.length}`);
  console.table(plan.dueDatesFixed);
  const counts = {};
  for (const v of plan.vetar) counts[`vetar ${v.oldApp}`] = (counts[`vetar ${v.oldApp}`] || 0) + 1;
  console.table(counts);
};

const run = async () => {
  const apply = process.argv.includes('--apply');
  const file = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
  try {
    if (!file) throw new Error('Give the path of farm.db');
    const source = readSource(file);
    await mongoose.connect(env.mongoUri, { autoIndex: false, autoCreate: false });
    const gaushalas = await Gaushala.find({}).select('gaushalaName').lean();
    if (gaushalas.length !== 1) throw new Error(`Expected one gaushala, found ${gaushalas.length}`);
    console.log(`Database: ${mongoose.connection.name}, gaushala: ${gaushalas[0].gaushalaName}`);
    printPlan(await importCowFarmBreeding(source, { gaushalaId: gaushalas[0]._id, apply }), source);
    console.log(apply ? '\nSaved.' : '\nNothing saved. Add --apply to save.');
  } catch (error) {
    console.error('Import failed:', error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  run();
}

module.exports = importCowFarmBreeding;
