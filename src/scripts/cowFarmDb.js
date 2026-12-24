const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const { parseExcelDate } = require('../utils/date');

const COWS_SQL =
  'SELECT id, tag_number, name, breed, status, shed, birth_date, gender, milking_status FROM cows';

const normalize = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Runs queries on the old CowFarm Pro database (SQLite). Works on a temporary
 * copy, so the original file is never touched. Needs Node 22.13 or newer.
 *
 * @param {string} file Path of farm.db
 * @param {Object<string, string>} queries Name to SQL
 * @returns {Object<string, Object[]>} Name to rows
 */
const readCowFarmDb = (file, queries) => {
  const { DatabaseSync } = require('node:sqlite');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cowfarm-'));
  try {
    const copy = path.join(folder, 'farm.db');
    fs.copyFileSync(file, copy);
    // Recent changes may still be in the write-ahead log
    if (fs.existsSync(`${file}-wal`)) fs.copyFileSync(`${file}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
      return Object.fromEntries(Object.entries(queries).map(([name, sql]) => [name, db.prepare(sql).all()]));
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
};

/** Cow document for a cow of the old app that is not in MongoDB yet. */
const buildCow = (old, { gaushalaId, breeds, sheds }) => {
  const shed = sheds.find((s) => old.shed && [s.shedNumber, s.shedName].some((n) => normalize(n) === normalize(old.shed)));
  const active = old.status === 'active';
  return {
    _id: new mongoose.Types.ObjectId(),
    tag_id: String(old.tag_number).trim(),
    calf_name: String(old.name || '').trim(),
    gaushala_id: gaushalaId,
    breed: breeds.find((b) => normalize(b.breedName) === normalize(old.breed))?._id,
    shed_id: shed?._id || null,
    dob: parseExcelDate(old.birth_date),
    isFemale: normalize(old.gender) !== 'male',
    isMilking: active && old.milking_status === 'milking',
    isActive: active,
    isDied: old.status === 'deceased',
    remark: active ? '' : `Old app status: ${old.status}`,
  };
};

module.exports = { COWS_SQL, buildCow, normalize, readCowFarmDb };
