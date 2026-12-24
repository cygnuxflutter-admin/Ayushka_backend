// Data-correctness tests. Models are backed by in-memory records: no database connection is made.
const { test, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');

mongoose.set('bufferCommands', false);
const load = (name) => require(`../src/models/${name}`);
const Cow = load('cow.model');
const CowMating = load('CowMating');
const milkService = require('../src/services/milk.service');
const cowService = require('../src/services/cow.service');
const feedService = require('../src/services/feed.service');
const medicalService = require('../src/services/medical.service');
const matingService = require('../src/services/mating.service');
const createCatalogController = require('../src/controllers/catalog.controller');
const { calculateDiffYYMMDD, parseExcelDate } = require('../src/utils/date');
const backfillPregnancy = require('../src/scripts/backfillPregnancy');
const importCowFarmBreeding = require('../src/scripts/importCowFarmBreeding');
const importCowFarmMilk = require('../src/scripts/importCowFarmMilk');

const id = () => new mongoose.Types.ObjectId().toString();
const G = id();
const user = { _id: id() };

const same = (a, b) => String(a ?? null) === String(b ?? null);
const matches = (doc, filter) =>
  Object.entries(filter).every(([key, rule]) => {
    if (key === '$or') return rule.some((f) => matches(doc, f));
    const value = doc[key];
    if (rule === null || typeof rule !== 'object' || rule instanceof mongoose.Types.ObjectId) return same(value, rule);
    return Object.entries(rule).every(([op, arg]) => {
      if (op === '$in') return arg.some((x) => same(x, value));
      if (op === '$nin') return !arg.some((x) => same(x, value));
      if (op === '$ne') return !same(value, arg);
      if (value === null || value === undefined) return false;
      if (op === '$gt') return value > arg;
      if (op === '$gte') return value >= arg;
      if (op === '$lte') return value <= arg;
      throw new Error(`Unsupported operator ${op}`);
    });
  });
const compare = (sort) => (a, b) => {
  for (const [key, direction] of Object.entries(sort)) {
    const [x, y] = [a[key] ?? '', b[key] ?? ''];
    if (x < y) return -direction;
    if (x > y) return direction;
  }
  return 0;
};

// Replace a model's queries with an in-memory collection
const collection = (Model, rows = [], defaults = {}) => {
  const add = (row) => {
    const doc = { _id: id(), ...defaults, ...row };
    docs.push(doc);
    return doc;
  };
  // Like a database, reads return a copy and save() writes it back
  const copy = (stored) => {
    if (!stored) return null;
    const doc = { ...stored };
    const hide = (name, value) => Object.defineProperty(doc, name, { value, enumerable: false });
    hide('save', async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return Object.assign(stored, doc);
    });
    hide('set', (values) => Object.assign(doc, values));
    hide('populate', async () => doc);
    hide('deleteOne', async () => docs.splice(docs.indexOf(stored), 1));
    return doc;
  };
  const query = (read) => {
    let sort = {};
    const q = { sort: (s) => { sort = s; return q; } };
    for (const m of ['populate', 'select', 'lean']) q[m] = () => q;
    // Every query yields first, so concurrent requests really interleave
    q.then = (ok, fail) => new Promise((r) => setImmediate(r)).then(() => read(compare(sort))).then(ok, fail);
    return q;
  };
  const docs = [];
  rows.forEach(add);
  const find = (filter = {}) => docs.filter((d) => matches(d, filter));
  const stub = (name, fn) => mock.method(Model, name, fn);
  stub('find', (f) => query((order) => find(f).sort(order).map(copy)));
  stub('findOne', (f) => query((order) => copy(find(f).sort(order)[0])));
  stub('findById', (value) => query(() => copy(find({ _id: value })[0])));
  stub('exists', (f) => query(() => find(f)[0] || null));
  stub('countDocuments', async (f) => find(f).length);
  stub('distinct', async (key, f) => find(f).map((d) => d[key]));
  stub('create', async (row) => copy(add(row)));
  stub('findOneAndUpdate', (f, update) => query(() => {
    const doc = find(f)[0];
    return doc ? copy(Object.assign(doc, update.$set)) : null;
  }));
  stub('updateMany', async (f, update) => {
    const found = find(f);
    found.forEach((d) => Object.assign(d, update.$set));
    return { modifiedCount: found.length };
  });
  stub('deleteOne', async (f) => find(f).forEach((d) => docs.splice(docs.indexOf(d), 1)));
  stub('insertMany', async (list) => list.map((row) => copy(add(row))));
  return docs;
};
afterEach(() => mock.restoreAll());

const sheet = async (rows) => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Sheet1').addRows(rows);
  return Buffer.from(await wb.xlsx.writeBuffer());
};
const day = (iso) => new Date(`${iso}T00:00:00Z`);

// ---------------------------------------------------------------- Excel dates
test('date text is read in the right order and invalid dates are rejected', () => {
  assert.equal(parseExcelDate('05/06/2026'), '2026-06-05');
  assert.equal(parseExcelDate('05/06/2026', { monthFirst: true }), '2026-05-06');
  assert.equal(parseExcelDate('10/18/2026'), '2026-10-18');
  assert.equal(parseExcelDate('18/10/2026', { monthFirst: true }), '2026-10-18');
  assert.equal(parseExcelDate('05-06-2026', { monthFirst: true }), '2026-06-05');
  assert.equal(parseExcelDate('2026-06-05T00:00:00'), '2026-06-05');
  assert.equal(parseExcelDate(46178), '2026-06-05');
  for (const bad of ['31/02/2026', '2026-13-01', 'unknown', 2020, null]) assert.equal(parseExcelDate(bad), '');
});

const milkCow = id();
const importMilk = async (fileBuffer) => {
  collection(load('Gaushala'), [{ _id: G, gaushalaName: 'Own' }]);
  collection(Cow, [{ _id: milkCow, tag_id: 'T1', calf_name: 'Gauri', gaushala_id: G, isDelete: false }]);
  collection(load('Worker'), [{ name: 'Ramesh', gaushalaId: G, isDelete: false, isActive: true }]);
  mock.method(milkService, 'checkDailyMilkAlert', async () => {});
  const result = await milkService.importMilkProductionFromExcel({ fileBuffer, defaultGaushalaId: G, user });
  assert.deepEqual(result.errors, []);
  return result;
};

test('elapsed time is years-months-days up to the report date', () => {
  const diff = (start, end) => calculateDiffYYMMDD(start, new Date(end));
  assert.equal(diff('2026-11-18', '2026-12-23'), '00-01-05'); // 35 days
  assert.equal(diff('2026-12-23', '2026-12-23'), '00-00-00');
  assert.equal(diff('2025-12-24', '2026-12-23'), '00-11-29');
  assert.equal(diff('2019-08-08', '2026-12-23'), '07-04-15');
  assert.equal(diff('2026-01-31', '2026-03-01'), '00-01-01');
  assert.equal(diff('2024-02-29', '2026-02-28'), '02-00-00');
  for (const start of ['', null, undefined, '-', 'unknown', '2026-12-24']) {
    assert.equal(diff(start, '2026-12-23'), '');
  }
});

test('milk import keeps the day of Excel date cells in both layouts', async () => {
  const saved = collection(load('MilkProduction'), [], { isDeleted: false });
  await importMilk(await sheet([
    ['tag_id', 'worker', day('2026-06-05'), ''],
    ['', '', 'Morning', 'Evening'],
    ['T1', 'Ramesh', 5, 4],
  ]));
  await importMilk(await sheet([
    ['cow_name', 'date', 'shift', 'worker', 'quantity'],
    ['Gauri', day('2026-06-06'), 'morning', 'Ramesh', 6],
  ]));
  assert.deepEqual(saved.map((r) => [r.date, r.shift, r.quantity]), [
    ['2026-06-05', 'morning', 5], ['2026-06-05', 'evening', 4], ['2026-06-06', 'morning', 6],
  ]);
});

test('milk re-import keeps fat, SNF and remarks that are not in the sheet', async () => {
  const saved = collection(load('MilkProduction'), [], { isDeleted: false });
  const flat = (...extra) => sheet([
    ['cow_name', 'date', 'shift', 'worker', 'quantity', 'fat', 'snf', 'remarks'],
    ['Gauri', '2026-06-05', 'morning', 'Ramesh', ...extra],
  ]);
  await importMilk(await flat(5, 4.2, 8.5, 'good'));
  await importMilk(await flat(6, '', '', ''));
  await importMilk(await sheet([['tag_id', 'worker', '2026-06-05'], ['', '', 'Morning'], ['T1', 'Ramesh', 7]]));
  assert.equal(saved.length, 1);
  const { quantity, fat, snf, remarks } = saved[0];
  assert.deepEqual({ quantity, fat, snf, remarks }, { quantity: 7, fat: 4.2, snf: 8.5, remarks: 'good' });
});

const importCows = async (fileBuffer) => {
  const cows = collection(Cow);
  const matings = collection(CowMating);
  collection(load('Gaushala'), [{ _id: G, gaushalaName: 'Own' }]);
  collection(load('BreedType'), [{ breedName: 'Gir', gaushalaId: G }]);
  collection(load('Type'), [{ typeName: 'Milking', gaushalaId: G, isFemale: true, isMale: true }]);
  collection(load('Shed'));
  const result = await cowService.importCowsFromExcel({ fileBuffer, addedBy: user._id, defaultGaushalaId: G });
  assert.deepEqual(result.errors, []);
  return { cows, matings };
};
const cowHeader = ['tag_id', 'calf_name', 'isFemale', 'breed', 'type', 'gaushala', 'dob', 'purchase_date', 'actualCalvingDate'];

test('cattle import keeps the day of date cells and reads DD/MM/YYYY text', async () => {
  const row = ['C1', 'ગૌરી', 'female', 'Gir', 'Milking', 'Own'];
  const xlsx = await importCows(await sheet([cowHeader, [...row, day('2020-06-05'), '05/06/2021', day('2025-01-31')]]));
  const csv = await importCows(Buffer.from([cowHeader, [...row, '2020-06-05', '05/06/2021', '31/01/2025']].join('\n')));
  for (const { cows, matings } of [xlsx, csv]) {
    assert.equal(cows[0].dob, '2020-06-05');
    assert.equal(cows[0].purchase_date, '2021-06-05');
    assert.equal(cows[0].calf_name, 'ગૌરી');
    assert.equal(matings[0].actualCalvingDate, '2025-01-31');
  }
});

if (!process.env.DATA_TEST_CHILD) {
  test('Excel dates are the same in every server time zone', () => {
    for (const TZ of ['Asia/Kolkata', 'UTC', 'America/New_York']) {
      const env = { ...process.env, TZ, DATA_TEST_CHILD: '1' };
      delete env.NODE_TEST_CONTEXT;
      execFileSync(process.execPath, ['--test-name-pattern', 'import', __filename], { env, stdio: 'pipe' });
    }
  });
}

// ---------------------------------------------------------------- Stock
const feedStock = (currentStock) => {
  const items = collection(load('FeedItem'), [{ gaushalaId: G, itemName: 'Hay', unit: 'KG', currentStock, minStockAlert: 0, isDeleted: false }]);
  return { item: items[0], ledger: collection(load('FeedStockTransaction')) };
};

test('simultaneous feed entries all count and stock never goes below zero', async () => {
  const { item, ledger } = feedStock(10);
  const move = (method, quantity) => feedService[method]({ gaushalaId: G, itemId: item._id, quantity }, user);
  const results = await Promise.allSettled([
    move('recordInward', 5), move('recordInward', 5),
    move('recordOutward', 8), move('recordOutward', 8), move('recordOutward', 8),
  ]);
  const moved = ledger.reduce((sum, t) => sum + (t.type === 'INWARD' ? t.quantity : -t.quantity), 0);
  assert.equal(item.currentStock, 10 + moved);
  assert.ok(item.currentStock >= 0);
  assert.equal(ledger.length, results.filter((r) => r.status === 'fulfilled').length);
  ledger.forEach((t) => assert.equal(Math.abs(t.stockAfter - t.stockBefore), t.quantity));
});

test('feed stock is restored when its ledger entry cannot be saved', async () => {
  const { item } = feedStock(10);
  mock.method(load('FeedStockTransaction'), 'create', async () => { throw new Error('ledger failed'); });
  await assert.rejects(feedService.recordOutward({ gaushalaId: G, itemId: item._id, quantity: 4 }, user), /ledger failed/);
  assert.equal(item.currentStock, 10);
});

const medicalStock = (...quantities) => {
  const total = quantities.reduce((a, b) => a + b, 0);
  const [item] = collection(load('MedicalItem'), [{ gaushalaId: G, itemName: 'Vaccine', unit: 'ML', totalStock: total, minStockAlert: 0, isDeleted: false }]);
  const batches = collection(load('MedicalBatch'), quantities.map((availableQuantity, i) => ({
    gaushalaId: G, itemId: item._id, batchNumber: `B${i}`, expiryDate: day(`2030-01-0${i + 1}`),
    availableQuantity, status: 'ACTIVE', isDeleted: false,
  })));
  const ledger = collection(load('MedicalStockTransaction'));
  const out = (extra) => medicalService.recordOutward({ gaushalaId: G, itemId: item._id, ...extra }, user);
  return { item, batches, ledger, out };
};

test('medicine can be given to a cow and shed of the same gaushala only', async () => {
  const { item, ledger, out } = medicalStock(10);
  const cows = collection(Cow, [{ gaushala_id: G, isDelete: false }, { gaushala_id: id(), isDelete: false }]);
  const sheds = collection(load('Shed'), [{ gaushalaId: G }, { gaushalaId: id() }]);
  await out({ quantity: 2, cowId: cows[0]._id, shedId: sheds[0]._id });
  assert.equal(ledger[0].cowId, cows[0]._id);
  await assert.rejects(out({ quantity: 2, cowId: cows[1]._id }), /Cow not found/);
  await assert.rejects(out({ quantity: 2, shedId: sheds[1]._id }), /Shed not found/);
  assert.equal(item.totalStock, 8);
});

test('simultaneous medicine entries use the earliest expiry and keep totals equal to batches', async () => {
  const { item, batches, ledger, out } = medicalStock(5, 5);
  const results = await Promise.allSettled([out({ quantity: 4 }), out({ quantity: 4 }), out({ quantity: 4 })]);
  const left = batches.reduce((sum, b) => sum + b.availableQuantity, 0);
  assert.equal(item.totalStock, left);
  assert.equal(left, 10 - 4 * results.filter((r) => r.status === 'fulfilled').length);
  assert.equal(ledger.length, 2);
  assert.equal(batches[0].availableQuantity, 0);
  assert.equal(batches[0].status, 'EXHAUSTED');
});

test('a failed medicine entry leaves item, batches and ledger unchanged', async () => {
  const { item, batches, ledger, out } = medicalStock(3, 3);
  const state = () => JSON.stringify([item, batches, ledger]);
  const before = state();
  item.totalStock = 8; // more than the batches hold
  await assert.rejects(out({ quantity: 7 }), /Active batch stock mismatch/);
  item.totalStock = 6;
  assert.equal(state(), before);
  mock.method(load('MedicalStockTransaction'), 'create', async () => { throw new Error('ledger failed'); });
  await assert.rejects(out({ quantity: 5 }), /ledger failed/);
  const common = { gaushalaId: G, itemId: item._id };
  await assert.rejects(medicalService.recordAdjustment({ ...common, batchId: batches[0]._id, quantity: 3 }, user), /ledger failed/);
  await assert.rejects(medicalService.recordInward({ ...common, quantity: 3, expiryDate: '2030-01-01' }, user), /ledger failed/);
  assert.equal(state(), before);
});

test('batch disposal lowers the batch and the item', async () => {
  const { item, batches, ledger } = medicalStock(3, 3);
  const dispose = () => medicalService.recordAdjustment({ gaushalaId: G, itemId: item._id, batchId: batches[0]._id, quantity: 3 }, user);
  await dispose();
  assert.equal(item.totalStock, 3);
  assert.equal(batches[0].status, 'EXPIRED');
  assert.deepEqual([ledger[0].stockBefore, ledger[0].stockAfter], [6, 3]);
  await assert.rejects(dispose(), /Batch only has 0/);
});

// ---------------------------------------------------------------- Sheds
test('a shed with cows cannot be deleted, an empty one can', async () => {
  const Shed = load('Shed');
  const cows = collection(Cow, [{ isDelete: false }]);
  const sheds = collection(Shed, [{ gaushalaId: G }]);
  const [shed] = sheds;
  cows[0].shed_id = shed._id;
  const { remove } = createCatalogController(Shed, ['gaushalaId', 'shedName'], null, 'Shed');
  const run = () => new Promise((resolve) => {
    const res = { status: () => res, json: () => resolve(null) };
    remove({ params: { id: shed._id }, user: { roleId: { roleName: 'Superadmin' } } }, res, resolve);
  });
  assert.equal((await run())?.statusCode, 409);
  assert.equal(sheds.length, 1);
  cows[0].isDelete = true;
  assert.equal(await run(), null);
  assert.equal(sheds.length, 0);
});

// ---------------------------------------------------------------- Breeding
const herd = (matings) => {
  collection(load('Notification'));
  const [cow] = collection(Cow, [{ tag_id: 'T1', gaushala_id: G, isFemale: true, isDelete: false, isDied: false }]);
  const records = collection(CowMating, matings.map((m) => ({ gaushalaId: G, cowId: cow._id, isDeleted: false, status: 'PENDING_PD', matingType: 'NATURAL', remarks: '', ...m })));
  const base = { gaushalaId: G, cowId: cow._id };
  return { cow, records, base };
};

test('abortion is refused for a failed mating and allowed for a pregnancy', async () => {
  const { cow, records } = herd([{ status: 'FAILED' }, { status: 'PREGNANT' }]);
  await assert.rejects(matingService.recordAbortion(records[0]._id, {}, user), { statusCode: 400 });
  assert.equal(records[0].status, 'FAILED');
  await matingService.recordAbortion(records[1]._id, { abortionDate: '2026-06-05' }, user);
  assert.equal(records[1].status, 'ABORTED');
  assert.equal(cow.isPregnant, false);
});

test('direct pregnancy confirms the matching pending mating and closes the others', async () => {
  const { cow, records, base } = herd([{ matingDate: '2026-01-10' }, { matingDate: '2026-06-01' }]);
  await matingService.recordDirectPregnancy({ ...base, pregnancyDate: '2026-06-05' }, user);
  assert.deepEqual(records.map((r) => r.status), ['FAILED', 'PREGNANT']);
  assert.equal(records[1].expectedCalvingDate, '2027-03-14');
  assert.equal(records[1].matingType, 'NATURAL');
  assert.equal(cow.isPregnant, true);
});

test('direct pregnancy without a fitting mating adds its own record', async () => {
  const { records, base } = herd([{ matingDate: '2026-01-10' }]);
  await matingService.recordDirectPregnancy({ ...base, pregnancyDate: '2026-06-05' }, user);
  assert.deepEqual(records.map((r) => [r.status, r.entrySource]), [['FAILED', undefined], ['PREGNANT', 'DIRECT_PREGNANCY']]);
});

test('direct delivery uses the mating that led to it and leaves later matings pending', async () => {
  const { records, base } = herd([{ matingDate: '2025-08-20' }, { matingDate: '2026-01-10' }, { matingDate: '2026-07-20' }]);
  await matingService.recordDirectCalving({ ...base, actualCalvingDate: '2026-06-01' }, user);
  assert.deepEqual(records.map((r) => r.status), ['CALVED', 'FAILED', 'PENDING_PD']);
  assert.equal(records[0].actualCalvingDate, '2026-06-01');
});

// ---------------------------------------------------------------- Reports
const report = (name, extra = {}) =>
  cowService[name]({ gaushalaId: G, isMilking: 'all', isPregnant: 'all', date: '2026-12-20', ...extra });
const reportData = (matings, calves = [], cow = {}) => {
  collection(load('Gaushala'), [{ _id: G, gaushalaName: 'Own' }]);
  const cows = collection(Cow, [{ tag_id: 'T1', gaushala_id: G, isFemale: true, isDelete: false, isDied: false, ...cow }]);
  collection(Cow, [cows[0], ...calves.map((c) => ({ isDelete: false, isFemale: false, dam_id: cows[0]._id, ...c }))]);
  collection(CowMating, matings.map((m) => ({ gaushalaId: G, cowId: cows[0]._id, isDeleted: false, matingDate: '', ...m })));
};

test('delivery report counts only calves born in the requested dates', async () => {
  reportData([], [{ dob: '2020-03-01' }, { dob: '2026-12-10' }]);
  const range = await report('getCowDeliveryReport', { startDate: '2026-12-01', endDate: '2026-12-31' });
  assert.equal(range.totalDeliveries, 1);
  assert.equal(range.rows[0].lastDeliveryDate, '2026-12-10');
  assert.equal((await report('getCowDeliveryReport', { endDate: '2019-12-31' })).totalDeliveries, 0);
  assert.equal((await report('getCowDeliveryReport')).totalDeliveries, 2);
});

test('reproduction report uses the newest delivery and abortion, and shows direct pregnancies', async () => {
  reportData([
    { status: 'CALVED', matingDate: '2024-01-01', actualCalvingDate: '2024-10-09' },
    { status: 'CALVED', actualCalvingDate: '2026-11-01' },
    { status: 'ABORTED', matingDate: '2023-01-01', abortionDate: '2023-03-01' },
    { status: 'ABORTED', abortionDate: '2025-05-01' },
    { status: 'PREGNANT', pregnancyDate: '2026-11-20' },
  ]);
  const [row] = (await report('getCowReproductionReport')).rows;
  assert.equal(row.delivery.lastDeliveryDate, '2026-11-01');
  assert.equal(row.abortion.lastAbortionDate, '2025-05-01');
  assert.equal(row.pregnancy.pregTime, '00-01-00');
});

test('reproduction report gives the last pregnancy date, pregnant now or not', async () => {
  const pregnancy = async (matings) => {
    reportData(matings);
    return (await report('getCowReproductionReport')).rows[0].pregnancy;
  };
  const old = { status: 'CALVED', matingDate: '2024-01-01', actualCalvingDate: '2024-10-09' };
  const direct = { status: 'CALVED', pregnancyDate: '2025-06-01', actualCalvingDate: '2026-03-10' };
  const failed = { status: 'FAILED', pdResult: 'NEGATIVE', matingDate: '2026-08-01' };

  const notPregnant = await pregnancy([failed, old, direct]);
  assert.equal(notPregnant.isPregnant, false);
  assert.equal(notPregnant.lastPregnancyDate, '2025-06-01');
  assert.match(notPregnant.lastPregnancyTime, /^\d{2}-\d{2}-\d{2}$/);
  assert.equal(notPregnant.pregTime, '');
  assert.deepEqual(notPregnant.history.map((h) => h.pregnancyDate), ['2025-06-01', '']);

  assert.equal((await pregnancy([old, { status: 'PREGNANT', matingDate: '2026-09-01' }])).lastPregnancyDate, '2026-09-01');
  assert.equal((await pregnancy([old, { status: 'CALVED', actualCalvingDate: '2026-03-10' }])).lastPregnancyDate, '');
  assert.equal((await pregnancy([failed])).lastPregnancyDate, '');
});

test('all three reports give the same vetar (delivery count) for a cow', async () => {
  const vetar = async (matings, cow) => {
    reportData(matings, [], cow);
    const [reproduction, delivery, pregnancy] = [
      await report('getCowReproductionReport'),
      await report('getCowDeliveryReport'),
      await report('getCowPregnantReport'),
    ].map((r) => r.rows[0]);
    return [reproduction.vetar, delivery.vetar, pregnancy.vetar];
  };
  assert.deepEqual(
    await vetar([
      { status: 'CALVED', matingDate: '2024-01-01', actualCalvingDate: '2024-10-09' },
      { status: 'CALVED', actualCalvingDate: '2025-11-01' },
      { status: 'ABORTED', abortionDate: '2023-03-01' },
      { status: 'PREGNANT', matingDate: '2026-09-01' },
    ]),
    [2, 2, 2],
  );
  assert.deepEqual(await vetar([]), [0, 0, 0]);
  // Undated deliveries from before this system are added
  assert.deepEqual(await vetar([{ status: 'CALVED', actualCalvingDate: '2024-10-09' }], { previousDeliveries: 2 }), [3, 3, 3]);

  // A date range limits the listed deliveries, not the vetar
  reportData([
    { status: 'CALVED', actualCalvingDate: '2024-10-09' },
    { status: 'CALVED', actualCalvingDate: '2026-12-01' },
    { status: 'CALVED' },
  ]);
  const [row] = (await report('getCowDeliveryReport', { startDate: '2026-12-01', endDate: '2026-12-31' })).rows;
  assert.deepEqual([row.vetar, row.totalDeliveries, row.lastDeliveryDate], [3, 1, '2026-12-01']);
});

test('cattle export shows the newest delivery', async () => {
  reportData([
    { status: 'CALVED', matingDate: '2024-01-01', actualCalvingDate: '2024-10-09' },
    { status: 'CALVED', actualCalvingDate: '2026-11-01' },
  ]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await cowService.exportCowsExcel({ gaushalaId: G, date: '2026-12-20' }));
  assert.equal(wb.worksheets[0].getRow(4).getCell(12).value, '2026-11-01');
});

test('backfill marks pregnant cows only when asked to save', async () => {
  const base = { isFemale: true, isDelete: false, isDied: false };
  const cows = collection(Cow, [
    { ...base, tag_id: 'A', breedingStatus: 'PREGNANT' },
    { ...base, tag_id: 'B', breedingStatus: 'IN_HEAT' },
    { ...base, tag_id: 'C', breedingStatus: 'OPEN' },
    { ...base, tag_id: 'D', breedingStatus: 'PREGNANT', isDied: true },
  ]);
  collection(CowMating, [{ cowId: cows[1]._id, status: 'PREGNANT', isDeleted: false }]);
  const preview = await backfillPregnancy();
  assert.deepEqual([preview.pregnant.map((c) => c.tag_id), preview.unclear.map((c) => c.tag_id)], [['A'], ['B']]);
  assert.ok(cows.every((c) => !c.isPregnant));
  assert.equal((await backfillPregnancy({ apply: true })).updated, 1);
  assert.deepEqual(cows.map((c) => Boolean(c.isPregnant)), [true, false, false, false]);
});

test('old app milk import saves only when asked, and a second run adds nothing', async () => {
  const cows = collection(Cow, [
    { tag_id: '1', gaushala_id: G, isDelete: false },
    { tag_id: '9', gaushala_id: G, isDelete: true },
  ]);
  const workers = collection(load('Worker'), [{ name: 'Lala', gaushalaId: G, departmentId: id(), isDelete: false }]);
  collection(load('BreedType'), [{ breedName: 'Gir' }]);
  collection(load('Shed'));
  const milk = collection(load('MilkProduction'), [
    { gaushalaId: G, cowId: cows[0]._id, date: '2026-12-20', shift: 'morning', quantity: 3 },
  ]);
  const cow = (tag, status = 'active') => ({ id: `c${tag}`, tag_number: tag, name: tag, breed: 'Gir', status, birth_date: '2020-05-07', gender: 'female', milking_status: 'milking' });
  const entry = (tag, worker, date, session, liters) => ({ cow_id: `c${tag}`, worker_id: worker, date, session, liters });
  const source = {
    cows: [cow('1'), cow('2', 'deceased'), cow('3'), cow('9')],
    workers: [
      { id: 'w1', name: ' lala ', joined_date: '2026-10-29' },
      { id: 'w2', name: 'Sachin', joined_date: '2026-09-18' },
      { id: 'w3', name: 'sachin', joined_date: '2026-09-18' },
    ],
    milk: [
      entry('1', 'w1', '2026-12-20', 'morning', 4), // exists with another quantity
      entry('1', 'w1', '2026-12-20', 'evening', 2.5),
      entry('2', 'w2', '2026-08-01', 'morning', 1),
      entry('2', 'w3', '2026-08-01', 'evening', 20),
      entry('9', 'w1', '2026-08-01', 'evening', 1), // deleted cow
      entry('1', 'w1', '2026-02-31', 'evening', 1),
    ],
  };

  const plan = await importCowFarmMilk(source, { gaushalaId: G });
  assert.deepEqual([cows.length, workers.length, milk.length], [2, 1, 1]);
  assert.deepEqual([plan.milk.length, plan.alreadyThere, plan.conflicts.length, plan.rejected.length, plan.high.length], [3, 1, 1, 2, 1]);

  await importCowFarmMilk(source, { gaushalaId: G, apply: true });
  assert.deepEqual([cows.length, workers.length, milk.length], [3, 2, 4]); // unused cow 3 is not added
  assert.equal(milk[0].quantity, 3);
  assert.deepEqual([cows[2].isDied, cows[2].isMilking, workers[1].isActive], [true, false, false]);
  assert.ok(milk.slice(2).every((m) => same(m.cowId, cows[2]._id) && same(m.workerId, workers[1]._id)));
  assert.equal(new (load('MilkProduction'))(milk[2]).validateSync(), undefined);

  const again = await importCowFarmMilk(source, { gaushalaId: G, apply: true });
  assert.deepEqual([again.cows.length, again.workers.length, again.milk.length, milk.length], [0, 0, 0, 4]);
});

test('old app breeding import keeps existing records and leaves doubtful ones out', async () => {
  const base = { gaushala_id: G, isFemale: true, isDelete: false, isDied: false, isActive: true, breedingStatus: 'OPEN', isPregnant: false };
  collection(load('BreedType'), [{ breedName: 'Gir' }]);
  collection(load('Shed'));
  const cows = collection(Cow, [
    { ...base, tag_id: '1' },
    { ...base, tag_id: '2' },
    { ...base, tag_id: '3', breedingStatus: 'CALVED' },
    { ...base, tag_id: '4', isDied: true },
  ]);
  const matings = collection(CowMating, [
    { gaushalaId: G, cowId: cows[2]._id, status: 'CALVED', actualCalvingDate: '2026-12-08' },
  ], { isDeleted: false });
  const delivery = (tag_number, birth_date, calving_count = 2) => ({ tag_number, birth_date, calving_count, calf_raw: 'F' });
  const pregnancy = (tag_number, conception_date, expected_due_date) => ({ tag_number, conception_date, expected_due_date, sire: '382' });
  const source = {
    cows: [{ tag_number: '5', name: '5', breed: 'Gir', status: 'active', birth_date: '2020-05-07', gender: 'female', milking_status: 'dry' }],
    deliveries: [delivery('5', '2026-01-05', 4), delivery('1', '2026-01-10', 3), delivery('2', '2026-02-10'), delivery('3', '2026-06-02'), delivery('4', '2025-06-02'), delivery('99', '2026-01-01')],
    pregnancies: [
      pregnancy('1', '2026-10-28', '2027-07-14'), // wrong due date
      pregnancy('1', '2026-10-07', '2027-07-14'),
      pregnancy('2', '2026-02-20', '2026-11-27'), // overdue
      pregnancy('3', '2026-05-01', '2027-02-05'), // delivered since
      pregnancy('4', '2026-10-01', '2027-07-08'),
    ],
  };
  const options = { gaushalaId: G, today: '2026-12-23' };

  const plan = await importCowFarmBreeding(source, options);
  assert.deepEqual([matings.length, cows.length, cows[0].isPregnant], [1, 4, false]);
  assert.deepEqual([plan.cows.length, plan.deliveries.length, plan.pregnancies.length, plan.skipped.length], [1, 4, 1, 6]);
  assert.equal(plan.pregnancies[0].expectedCalvingDate, '2027-08-06');

  await importCowFarmBreeding(source, { ...options, apply: true });
  assert.equal(matings.length, 6);
  assert.deepEqual(cows.map((c) => c.breedingStatus), ['PREGNANT', 'CALVED', 'CALVED', 'CALVED', 'CALVED']);
  assert.deepEqual(cows.map((c) => Boolean(c.isPregnant)), [true, false, false, false, false]);
  assert.deepEqual(cows.map((c) => c.previousDeliveries), [2, 1, 1, 1, 3]);
  assert.ok(matings.slice(1).every((m) => new CowMating(m).validateSync() === undefined));

  // A delivery added later must not change the saved number
  matings.push({ _id: id(), gaushalaId: G, cowId: cows[1]._id, status: 'CALVED', actualCalvingDate: '2026-12-22', isDeleted: false });
  const again = await importCowFarmBreeding(source, { ...options, apply: true });
  assert.deepEqual([again.cows.length, again.deliveries.length, again.pregnancies.length, matings.length], [0, 0, 0, 7]);
  assert.deepEqual(cows.map((c) => c.previousDeliveries), [2, 1, 1, 1, 3]);
});
