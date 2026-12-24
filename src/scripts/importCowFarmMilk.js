/**
 * Imports milk production from the old CowFarm Pro app (SQLite farm.db),
 * together with the cows and workers those entries need.
 *
 *   node src/scripts/importCowFarmMilk.js <farm.db>          shows what would be added
 *   node src/scripts/importCowFarmMilk.js <farm.db> --apply  saves it
 *
 * Only adds records. Entries that already exist for a cow, date and shift are
 * skipped, so it can be run again. Needs Node 22.13 or newer.
 */
const mongoose = require('mongoose');
const env = require('../config/env');
const BreedType = require('../models/BreedType');
const Cow = require('../models/cow.model');
const Gaushala = require('../models/Gaushala');
const MilkProduction = require('../models/MilkProduction');
const Shed = require('../models/Shed');
const Worker = require('../models/Worker');
const { parseExcelDate } = require('../utils/date');
const { COWS_SQL, buildCow, normalize, readCowFarmDb } = require('./cowFarmDb');

const BATCH_SIZE = 1000;
const HIGH_LITERS = 15;
const SHIFTS = ['morning', 'evening'];

const entryKey = (cowId, date, shift) => `${cowId}|${date}|${shift}`;
const sumLiters = (entries) => entries.reduce((total, entry) => total + entry.quantity, 0);

const readSource = (file) =>
  readCowFarmDb(file, {
    cows: COWS_SQL,
    workers: 'SELECT id, name, status, joined_date FROM workers',
    milk: 'SELECT cow_id, worker_id, date, session, liters, fat_content, notes FROM milking_records ORDER BY date, session',
  });

/** Works out what has to be added. Reads the database but never writes to it. */
const planImport = async (source, gaushalaId) => {
  const [cows, workers, breeds, sheds, existingMilk] = await Promise.all([
    // Tags are unique across all gaushalas and deleted cows
    Cow.find({}).select('tag_id gaushala_id isDelete').lean(),
    Worker.find({ gaushalaId, isDelete: { $ne: true } }).select('name departmentId').lean(),
    BreedType.find({}).select('breedName').lean(),
    Shed.find({ gaushalaId }).select('shedNumber shedName').lean(),
    // Entries deleted in the app count too, so they do not come back
    MilkProduction.find({ gaushalaId }).select('cowId date shift quantity').lean(),
  ]);

  const plan = { cows: [], workers: [], milk: [], alreadyThere: 0, conflicts: [], rejected: [], high: [], unknownSheds: [] };
  const usedCowIds = new Set(source.milk.map((m) => m.cow_id));
  const usedWorkerIds = new Set(source.milk.map((m) => m.worker_id));

  // ---- Cows
  const cowByTag = new Map(cows.map((cow) => [normalize(cow.tag_id), cow]));
  const cowIds = new Map();
  const tagOf = new Map(source.cows.map((cow) => [cow.id, cow.tag_number]));
  for (const old of source.cows.filter((cow) => usedCowIds.has(cow.id))) {
    const known = cowByTag.get(normalize(old.tag_number));
    if (known) {
      if (String(known.gaushala_id) === String(gaushalaId) && !known.isDelete) cowIds.set(old.id, known._id);
      continue;
    }
    const cow = buildCow(old, { gaushalaId, breeds, sheds });
    if (!cow.shed_id) plan.unknownSheds.push(old.tag_number);
    plan.cows.push(cow);
    cowIds.set(old.id, cow._id);
  }

  // ---- Workers, matched by name
  const workerByName = new Map(workers.map((worker) => [normalize(worker.name), worker._id]));
  const departments = workers.map((worker) => String(worker.departmentId));
  const departmentId = [...new Set(departments)].sort(
    (a, b) => departments.filter((d) => d === b).length - departments.filter((d) => d === a).length,
  )[0];
  const workerIds = new Map();
  for (const old of source.workers.filter((worker) => usedWorkerIds.has(worker.id))) {
    const name = normalize(old.name);
    if (!workerByName.has(name)) {
      const joined = parseExcelDate(old.joined_date);
      const worker = {
        _id: new mongoose.Types.ObjectId(),
        gaushalaId,
        departmentId,
        name: String(old.name).trim(),
        isActive: false,
        ...(joined && { joiningDate: new Date(joined) }),
      };
      plan.workers.push(worker);
      workerByName.set(name, worker._id);
    }
    workerIds.set(old.id, workerByName.get(name));
  }

  // ---- Milk
  const quantities = new Map(existingMilk.map((m) => [entryKey(m.cowId, m.date, m.shift), m.quantity]));
  const planned = new Set();
  for (const old of source.milk) {
    const label = { tag: tagOf.get(old.cow_id) || old.cow_id, date: old.date, shift: old.session, liters: old.liters };
    const cowId = cowIds.get(old.cow_id);
    const workerId = workerIds.get(old.worker_id);
    const key = entryKey(cowId, old.date, old.session);
    const reason =
      (!cowId && 'cow is deleted or belongs to another gaushala') ||
      (!workerId && 'worker is unknown') ||
      (parseExcelDate(old.date) !== old.date && 'invalid date') ||
      (!SHIFTS.includes(old.session) && 'invalid shift') ||
      (!(old.liters >= 0) && 'invalid quantity') ||
      (planned.has(key) && 'repeated in the old app');
    if (reason) {
      plan.rejected.push({ ...label, reason });
      continue;
    }
    if (quantities.has(key)) {
      plan.alreadyThere += 1;
      if (Math.abs(quantities.get(key) - old.liters) >= 0.01) plan.conflicts.push({ ...label, current: quantities.get(key) });
      continue;
    }
    planned.add(key);
    if (old.liters > HIGH_LITERS) plan.high.push(label);
    plan.milk.push({
      gaushalaId,
      cowId,
      workerId,
      date: old.date,
      shift: old.session,
      quantity: old.liters,
      fat: old.fat_content || 0,
      remarks: String(old.notes || '').trim(),
    });
  }
  return plan;
};

const importCowFarmMilk = async (source, { gaushalaId, apply = false }) => {
  const plan = await planImport(source, gaushalaId);
  if (plan.workers.length > 0 && !plan.workers[0].departmentId) {
    throw new Error('No department found for the new workers');
  }
  if (apply) {
    // Milk goes last. If it stops halfway, running it again adds only the rest.
    for (const [Model, rows] of [[Worker, plan.workers], [Cow, plan.cows], [MilkProduction, plan.milk]]) {
      for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        await Model.insertMany(rows.slice(i, i + BATCH_SIZE));
      }
    }
  }
  return plan;
};

const printPlan = (plan, source) => {
  const show = (title, rows) => {
    console.log(`\n${title}: ${rows.length}`);
    if (rows.length > 0) console.table(rows.slice(0, 40));
  };
  console.log(`Milk entries in the old app: ${source.milk.length}`);
  console.log(`Already in MongoDB, skipped: ${plan.alreadyThere}`);
  console.log(`New milk entries: ${plan.milk.length} (${sumLiters(plan.milk).toFixed(2)} L)`);

  const months = {};
  for (const entry of plan.milk) {
    const month = (months[entry.date.slice(0, 7)] ??= { entries: 0, liters: 0 });
    month.entries += 1;
    month.liters = Number((month.liters + entry.quantity).toFixed(2));
  }
  console.table(months);

  show('New workers (inactive)', plan.workers.map((w) => ({ name: w.name, entries: plan.milk.filter((m) => m.workerId === w._id).length })));
  console.log(`\nNew cows: ${plan.cows.length}`);
  console.log(`  ${plan.cows.map((c) => c.tag_id).join(', ')}`);
  console.log(`  milking: ${plan.cows.filter((c) => c.isMilking).length}, died: ${plan.cows.filter((c) => c.isDied).map((c) => c.tag_id)}, inactive: ${plan.cows.filter((c) => !c.isActive && !c.isDied).map((c) => c.tag_id)}`);
  console.log(`  without breed: ${plan.cows.filter((c) => !c.breed).map((c) => c.tag_id).join(', ') || 'none'}`);
  console.log(`  without birth date: ${plan.cows.filter((c) => !c.dob).map((c) => c.tag_id).join(', ') || 'none'}`);
  console.log(`  without a matching shed: ${plan.unknownSheds.length}`);
  show('Different quantity in MongoDB, kept as it is', plan.conflicts);
  show('Cannot be imported', plan.rejected);
  show(`More than ${HIGH_LITERS} L in one shift, please check`, plan.high);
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

    printPlan(await importCowFarmMilk(source, { gaushalaId: gaushalas[0]._id, apply }), source);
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

module.exports = importCowFarmMilk;
