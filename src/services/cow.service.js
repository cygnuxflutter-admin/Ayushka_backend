const mongoose = require('mongoose');
const Cow = require('../models/cow.model');
const BreedType = require('../models/BreedType');
const Gaushala = require('../models/Gaushala');
const Type = require('../models/Type');
const Shed = require('../models/Shed');
const User = require('../models/User');
const ShedTransferHistory = require('../models/ShedTransferHistory');
const CowMating = require('../models/CowMating');
const AppError = require('../utils/AppError');
const { isSuperAdmin, isAdmin } = require('../utils/roles');

/**
 * Service to add a new cow.
 * Performs reference checks, uniqueness verification, creation, and population.
 *
 * @param {Object} cowData Validated cow data
 * @param {Object} [user] Authenticated user document (req.user)
 * @returns {Promise<Object>} Populated cow document
 */
const addCow = async (cowData, user = null) => {
  // Check Gaushala access for non-superadmin
  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    const userGaushalaStr = (user.gaushalaId._id || user.gaushalaId).toString();
    if (cowData.gaushala_id && cowData.gaushala_id.toString() !== userGaushalaStr) {
      const roleLabel = isAdmin(user) ? 'Admin' : 'User';
      throw new AppError(`Access denied: ${roleLabel} can only add cows to their assigned gaushala`, 403);
    }
  }

  // 1. Verify referenced documents exist in MongoDB
  const [breedExists, gaushalaExists, typeExists, userExists] = await Promise.all([
    BreedType.findById(cowData.breed),
    Gaushala.findById(cowData.gaushala_id),
    Type.findById(cowData.type),
    User.findOne({ _id: cowData.addedBy, isDeleted: false }),
  ]);

  if (!breedExists) {
    throw new AppError('Breed type not found', 404);
  }
  if (!gaushalaExists) {
    throw new AppError('Gaushala not found', 404);
  }
  if (!typeExists) {
    throw new AppError('Cow type not found', 404);
  }
  if (!userExists) {
    throw new AppError('User not found', 404);
  }

  // Validate optional references if provided
  if (cowData.shed_id) {
    const shedExists = await Shed.findById(cowData.shed_id);
    if (!shedExists) {
      throw new AppError('Shed not found', 404);
    }
    if (
      shedExists.gaushalaId &&
      shedExists.gaushalaId.toString() !== cowData.gaushala_id.toString()
    ) {
      throw new AppError(
        'The provided shed does not belong to the selected gaushala',
        400,
      );
    }
  }

  if (cowData.dam_id) {
    const damExists = await Cow.findOne({ _id: cowData.dam_id, isDelete: { $ne: true } });
    if (!damExists) {
      throw new AppError('Dam cow not found', 404);
    }
  }

  if (cowData.sair_id) {
    const sireExists = await Cow.findOne({ _id: cowData.sair_id, isDelete: { $ne: true } });
    if (!sireExists) {
      throw new AppError('Sire cow not found', 404);
    }
  }

  // 2. Check duplicate tag_id for active cows
  const existingCow = await Cow.findOne({
    tag_id: cowData.tag_id,
    isDelete: { $ne: true },
  });
  if (existingCow) {
    throw new AppError('Cow with this tag ID already exists', 409);
  }

  // 3. Create Cow document (handling potential E11000 duplicate key race condition)
  let createdCow;
  try {
    createdCow = await Cow.create({
      breed: cowData.breed,
      gaushala_id: cowData.gaushala_id,
      type: cowData.type,
      shed_id: cowData.shed_id || null,
      tag_id: cowData.tag_id,
      dob: cowData.dob || '',
      calf_name: cowData.calf_name || '',
      isFemale: cowData.isFemale,
      isDelete: false,
      addedBy: cowData.addedBy,
      calf_weight: cowData.calf_weight ?? 0,
      avatarUrl: cowData.avatarUrl || '',
      dam_id: cowData.dam_id || null,
      sair_id: cowData.sair_id || null,
      delivery_time: cowData.delivery_time || '',
      send_died_date: cowData.send_died_date || '',
      purchase_date: cowData.purchase_date || '',
      remark: cowData.remark || '',
    });
  } catch (error) {
    if (error.code === 11000) {
      throw new AppError('Cow with this tag ID already exists', 409);
    }
    throw error;
  }

  // 4. Populate related documents (excluding sensitive User credentials)
  const populatedCow = await Cow.findById(createdCow._id)
    .populate('breed')
    .populate('gaushala_id')
    .populate('type')
    .populate('shed_id')
    .populate('addedBy', 'name username emailId roleId gaushalaId')
    .populate('dam_id')
    .populate('sair_id');


  const populatedObj = populatedCow?.toObject ? populatedCow.toObject() : populatedCow;

  return {
    ...populatedObj,
  };
};

/**
 * Helper to construct Cow filter query
 */
const buildCowQuery = (query = {}) => {
  const { gaushala_id, shed_id, breed, type, isActive, isDelete, isDeleted, isDied, search } = query;
  const baseQuery = {};

  if (gaushala_id) baseQuery.gaushala_id = gaushala_id;
  if (shed_id) baseQuery.shed_id = shed_id;
  if (breed) baseQuery.breed = breed;
  if (type) baseQuery.type = type;

  // Active status filter (if 'true'/'false'/boolean, omitted or 'all' includes all)
  if (typeof isActive !== 'undefined' && isActive !== 'all' && isActive !== '') {
    baseQuery.isActive = isActive === 'true' || isActive === true;
  }

  // Delete status filter (if 'true'/'false'/boolean, omitted or 'all' includes all)
  const deleteVal = typeof isDelete !== 'undefined' ? isDelete : isDeleted;
  if (typeof deleteVal !== 'undefined' && deleteVal !== 'all' && deleteVal !== '') {
    const isDel = deleteVal === 'true' || deleteVal === true;
    if (isDel) {
      baseQuery.$or = [{ isDelete: true }, { isDeleted: true }];
    } else {
      baseQuery.isDelete = { $ne: true };
      baseQuery.isDeleted = { $ne: true };
    }
  }

  // Died status filter (if 'true'/'false'/boolean, omitted or 'all' includes all)
  if (typeof isDied !== 'undefined' && isDied !== 'all' && isDied !== '') {
    const isDiedVal = isDied === 'true' || isDied === true;
    if (isDiedVal) {
      baseQuery.isDied = true;
    } else {
      baseQuery.isDied = { $ne: true };
    }
  }

  // Search by tag_id or calf_name if provided
  if (search && typeof search === 'string' && search.trim()) {
    const searchRegex = new RegExp(search.trim(), 'i');
    if (baseQuery.$or) {
      baseQuery.$and = [
        { $or: baseQuery.$or },
        { $or: [{ tag_id: searchRegex }, { calf_name: searchRegex }] },
      ];
      delete baseQuery.$or;
    } else {
      baseQuery.$or = [
        { tag_id: searchRegex },
        { calf_name: searchRegex },
      ];
    }
  }

  return baseQuery;
};

/**
 * Helper to calculate total, female (cow), and male (bull) counts.
 *
 * @param {string|null} gaushala_id Optional Gaushala ID to scope counts
 * @param {Object} filterQuery Filter parameters
 * @returns {Promise<{ total: number, female: number, male: number, cow: number, bull: number }>}
 */
const getCowCounts = async (gaushala_id = null, filterQuery = {}) => {
  const baseQuery = buildCowQuery({ ...filterQuery, gaushala_id });

  const [femaleCount, maleCount] = await Promise.all([
    Cow.countDocuments({ ...baseQuery, isFemale: true }),
    Cow.countDocuments({ ...baseQuery, isFemale: false }),
  ]);

  const total = femaleCount + maleCount;

  return {
    total,
    female: femaleCount,
    male: maleCount,
    cow: femaleCount,
    bull: maleCount,
  };
};

/**
 * Service to fetch cows grouped by gender or filtered by gender, including total counts.
 *
 * @param {Object} query Query params (gender, gaushala_id, shed_id, breed, type, isDelete, etc.)
 * @returns {Promise<{ total: number, femaleCount: number, maleCount: number, counts: Object, female: Array, male: Array }>}
 */
const getCowsByGender = async (query = {}) => {
  const { gender, gaushala_id } = query;
  const baseQuery = buildCowQuery(query);

  const populateOptions = [
    { path: 'breed' },
    { path: 'gaushala_id' },
    { path: 'type' },
    { path: 'shed_id' },
    { path: 'addedBy', select: 'name username emailId roleId gaushalaId' },
    { path: 'dam_id' },
    { path: 'sair_id' },
  ];

  const normalizedGender = typeof gender === 'string' ? gender.trim().toLowerCase() : '';

  const [female, male, counts] = await Promise.all([
    normalizedGender === 'male' || normalizedGender === 'false'
      ? Promise.resolve([])
      : Cow.find({ ...baseQuery, isFemale: true })
          .populate(populateOptions)
          .sort({ createdAt: -1 }),
    normalizedGender === 'female' || normalizedGender === 'true'
      ? Promise.resolve([])
      : Cow.find({ ...baseQuery, isFemale: false })
          .populate(populateOptions)
          .sort({ createdAt: -1 }),
    getCowCounts(gaushala_id, query),
  ]);

  return {
    total: counts.total,
    femaleCount: counts.female,
    maleCount: counts.male,
    counts,
    female,
    male,
  };
};

const XLSX = require('xlsx');

const parseDateValue = (val) => {
  if (!val) return '';
  if (val instanceof Date) {
    return val.toISOString().split('T')[0];
  }
  if (typeof val === 'number') {
    const date = new Date((val - (25567 + 2)) * 86400 * 1000);
    return date.toISOString().split('T')[0];
  }
  return String(val).trim();
};

const parseBooleanField = (val) => {
  if (typeof val === 'boolean') return val;
  const str = String(val).trim().toLowerCase();
  if (['true', 'female', 'f', 'cow', '1', 'yes'].includes(str)) return true;
  if (['false', 'male', 'm', 'bull', '0', 'no'].includes(str)) return false;
  return null;
};

/**
 * Service to import multiple cows from an Excel or CSV buffer.
 *
 * @param {Object} options Options containing fileBuffer, addedBy, defaultGaushalaId, and user
 * @returns {Promise<{ totalRows: number, importedCount: number, failedCount: number, imported: Array, errors: Array }>}
 */
const importCowsFromExcel = async ({ fileBuffer, addedBy, defaultGaushalaId = null, user = null }) => {
  if (!fileBuffer || !Buffer.isBuffer(fileBuffer)) {
    throw new AppError('A valid Excel file buffer is required', 400);
  }

  let workbook;
  try {
    workbook = XLSX.read(fileBuffer, { type: 'buffer', cellDates: true });
  } catch (err) {
    throw new AppError('Failed to parse Excel file. Please ensure it is a valid .xlsx or .xls file.', 400);
  }

  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new AppError('The Excel file does not contain any sheets', 400);
  }

  const rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });

  // Filter out completely blank rows
  const rows = rawRows.filter((row) => {
    const nonBlankValues = Object.values(row).filter((v) => {
      if (v === '' || v === null || v === undefined) return false;
      if (typeof v === 'string' && v.trim() === '') return false;
      return true;
    });
    return nonBlankValues.length > 0;
  });

  if (!rows || rows.length === 0) {
    throw new AppError('No any data in excel', 400);
  }

  // Preload DB collections including ALL existing tag IDs (both active & deleted)
  const [allGaushalas, allBreeds, allTypes, allSheds, existingCows] = await Promise.all([
    Gaushala.find(),
    BreedType.find(),
    Type.find(),
    Shed.find(),
    Cow.find({}, 'tag_id'),
  ]);

  const existingTagSet = new Set(
    existingCows
      .map((c) => (c.tag_id ? String(c.tag_id).trim().toUpperCase() : null))
      .filter(Boolean),
  );
  const newTagSet = new Set();

  const imported = [];
  const errors = [];
  const validCowsToInsert = [];

  for (let i = 0; i < rows.length; i++) {
    const rowNumber = i + 2; // Excel row number (1-based + 1 header)
    const row = rows[i];

    // 1. tag_id (Required)
    const tag_id = String(row.tag_id || row.tagId || row['Tag ID'] || row['Tag'] || row['tag_id'] || '').trim();
    if (!tag_id) {
      errors.push({ row: rowNumber, tag_id: 'N/A', error: 'tag_id is required' });
      continue;
    }

    const tagUpper = tag_id.toUpperCase();

    // Skip sample/template placeholder rows if user kept them in the sheet
    if (tagUpper.startsWith('SAMPLE-') || tagUpper.startsWith('SAMPLE_') || tagUpper === 'SAMPLE') {
      continue;
    }

    if (existingTagSet.has(tagUpper) || newTagSet.has(tagUpper)) {
      errors.push({ row: rowNumber, tag_id, error: 'Cow with this tag ID already exists' });
      continue;
    }

    // 2. isFemale / Gender (Required)
    const rawGender = row.isFemale ?? row['isFemale'] ?? row['is_female'] ?? row['Gender'] ?? row['gender'] ?? '';
    const isFemale = parseBooleanField(rawGender);
    if (isFemale === null) {
      errors.push({ row: rowNumber, tag_id, error: 'isFemale/gender is required (true/female or false/male)' });
      continue;
    }

    // 3. Gaushala (Required)
    const rawGaushala = String(
      row.gaushala ||
      row.gaushalaId ||
      row.gaushala_id ||
      row['Gaushala'] ||
      row['gaushala'] ||
      row['gaushalaId'] ||
      defaultGaushalaId ||
      '',
    ).trim();
    if (!rawGaushala) {
      errors.push({ row: rowNumber, tag_id, error: 'gaushala is required' });
      continue;
    }

    const matchedGaushala = allGaushalas.find(
      (g) =>
        g._id.toString() === rawGaushala ||
        g.gaushalaName.toLowerCase() === rawGaushala.toLowerCase() ||
        g.gaushalaName.toLowerCase().replace(/[^a-zA-Z0-9_]/g, '_') === rawGaushala.toLowerCase().replace(/[^a-zA-Z0-9_]/g, '_'),
    );
    if (!matchedGaushala) {
      errors.push({ row: rowNumber, tag_id, error: `Gaushala '${rawGaushala}' not found` });
      continue;
    }

    // Role-based Gaushala check:
    // - SUPERADMIN: Can import cows to ANY gaushala.
    // - ADMIN & USER: Can ONLY import cows to their assigned gaushala.
    if (user && !isSuperAdmin(user) && user.gaushalaId) {
      const userGaushalaStr = (user.gaushalaId._id || user.gaushalaId).toString();
      if (matchedGaushala._id.toString() !== userGaushalaStr) {
        const roleLabel = isAdmin(user) ? 'Admin' : 'User';
        errors.push({
          row: rowNumber,
          tag_id,
          error: `Access denied: ${roleLabel} can only import cows to their assigned gaushala`,
        });
        continue;
      }
    }

    // 4. Breed (Required)
    const rawBreed = String(row.breed || row.breedName || row.breed_id || row['Breed'] || row['breed'] || '').trim();
    if (!rawBreed) {
      errors.push({ row: rowNumber, tag_id, error: 'breed is required' });
      continue;
    }

    const matchedBreed = allBreeds.find(
      (b) => b._id.toString() === rawBreed || b.breedName.toLowerCase() === rawBreed.toLowerCase(),
    );
    if (!matchedBreed) {
      errors.push({ row: rowNumber, tag_id, error: `Breed '${rawBreed}' not found` });
      continue;
    }

    // 5. Type (Required)
    const rawType = String(row.type || row.typeName || row.type_id || row['Type'] || row['type'] || '').trim();
    if (!rawType) {
      errors.push({ row: rowNumber, tag_id, error: 'type is required' });
      continue;
    }

    const matchedType = allTypes.find(
      (t) => t._id.toString() === rawType || t.typeName.toLowerCase() === rawType.toLowerCase(),
    );
    if (!matchedType) {
      errors.push({ row: rowNumber, tag_id, error: `Cow type '${rawType}' not found` });
      continue;
    }

    // 6. Shed (Optional, but if provided, must belong to gaushala)
    const rawShed = String(
      row.shedNumber ||
      row.shed_number ||
      row.shedName ||
      row.shed_name ||
      row.shed_id ||
      row.shed ||
      row['Shed'] ||
      row['shedNumber'] ||
      '',
    ).trim();
    let matchedShed = null;
    if (rawShed && rawShed.toLowerCase() !== 'no_shed') {
      matchedShed = allSheds.find((s) => {
        const isGaushalaMatch = s.gaushalaId?.toString() === matchedGaushala._id.toString();
        const isShedMatch =
          s._id.toString() === rawShed ||
          s.shedNumber.toLowerCase() === rawShed.toLowerCase() ||
          s.shedName.toLowerCase() === rawShed.toLowerCase();
        return isShedMatch && isGaushalaMatch;
      });

      if (!matchedShed) {
        // Check if shed exists in another gaushala
        const shedInOtherGaushala = allSheds.find(
          (s) =>
            s._id.toString() === rawShed ||
            s.shedNumber.toLowerCase() === rawShed.toLowerCase() ||
            s.shedName.toLowerCase() === rawShed.toLowerCase(),
        );
        if (shedInOtherGaushala) {
          errors.push({
            row: rowNumber,
            tag_id,
            error: 'The provided shed does not belong to the selected gaushala',
          });
          continue;
        } else {
          errors.push({ row: rowNumber, tag_id, error: `Shed '${rawShed}' not found` });
          continue;
        }
      }
    }

    // 7. Optional fields
    const calf_name = String(row.calf_name || row.calfName || row['Name'] || row['calf_name'] || '').trim();
    const calf_weight = !isNaN(Number(row.calf_weight ?? row.calfWeight)) ? Number(row.calf_weight ?? row.calfWeight) : 0;
    const dob = parseDateValue(row.dob || row.DOB);
    const purchase_date = parseDateValue(row.purchase_date || row.purchaseDate);
    const delivery_time = String(row.delivery_time || row.deliveryTime || '').trim();
    const remark = String(row.remark || row.remarks || row['Remark'] || row['Remarks'] || '').trim();

    newTagSet.add(tagUpper);

    validCowsToInsert.push({
      breed: matchedBreed._id,
      gaushala_id: matchedGaushala._id,
      type: matchedType._id,
      shed_id: matchedShed ? matchedShed._id : null,
      tag_id,
      calf_name,
      isFemale,
      addedBy,
      calf_weight,
      dob,
      purchase_date,
      delivery_time,
      remark,
      isActive: true,
      isDelete: false,
      isDied: false,
      rowNumber,
    });
  }

  if (validCowsToInsert.length > 0) {
    try {
      const docsToInsert = validCowsToInsert.map(({ rowNumber, ...doc }) => doc);
      const insertedCows = await Cow.insertMany(docsToInsert, { ordered: false });
      for (let j = 0; j < insertedCows.length; j++) {
        imported.push({
          row: validCowsToInsert[j].rowNumber,
          tag_id: insertedCows[j].tag_id,
          calf_name: insertedCows[j].calf_name,
          _id: insertedCows[j]._id,
          status: 'Imported',
        });
      }
    } catch (insertErr) {
      if (insertErr.insertedDocs && insertErr.insertedDocs.length > 0) {
        for (const doc of insertErr.insertedDocs) {
          const original = validCowsToInsert.find((v) => v.tag_id === doc.tag_id);
          imported.push({
            row: original ? original.rowNumber : 'N/A',
            tag_id: doc.tag_id,
            calf_name: doc.calf_name,
            _id: doc._id,
            status: 'Imported',
          });
        }
      }
      if (insertErr.writeErrors && insertErr.writeErrors.length > 0) {
        for (const writeErr of insertErr.writeErrors) {
          const failedDoc = validCowsToInsert[writeErr.index];
          errors.push({
            row: failedDoc ? failedDoc.rowNumber : writeErr.index + 2,
            tag_id: failedDoc ? failedDoc.tag_id : 'N/A',
            error: writeErr.code === 11000 ? 'Cow with this tag ID already exists' : (writeErr.errmsg || 'Failed to insert cow'),
          });
        }
      } else if (!insertErr.insertedDocs || insertErr.insertedDocs.length === 0) {
        throw insertErr;
      }
    }
  }

  return {
    totalRows: rows.length,
    importedCount: imported.length,
    failedCount: errors.length,
    imported,
    errors,
  };
};

const ExcelJS = require('exceljs');

/**
 * Service to dynamically generate an Excel template pre-loaded with
 * Dropdown data validation for breeds, cow types, gaushalas, and sheds.
 *
 * @param {Object} options Optional gaushalaId filter and user
 * @returns {Promise<Buffer>} Excel file buffer
 */
const generateCowImportTemplate = async ({ gaushalaId = null, user = null } = {}) => {
  let gaushalaFilter = {};
  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    gaushalaFilter = { _id: user.gaushalaId._id || user.gaushalaId };
  } else if (gaushalaId) {
    gaushalaFilter = { _id: gaushalaId };
  }

  const [allGaushalas, allBreeds, allTypes, allSheds] = await Promise.all([
    Gaushala.find(gaushalaFilter).sort({ gaushalaName: 1 }),
    BreedType.find().sort({ breedName: 1 }),
    Type.find().sort({ typeName: 1 }),
    Shed.find().populate('gaushalaId', 'gaushalaName').sort({ shedNumber: 1 }),
  ]);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Ayushka Gaushala System';
  workbook.created = new Date();

  // 1. Data Entry Sheet
  const worksheet = workbook.addWorksheet('Cows_Template', {
    views: [{ showGridLines: true }],
  });

  worksheet.columns = [
    { header: 'tag_id', key: 'tag_id', width: 16 },
    { header: 'calf_name', key: 'calf_name', width: 18 },
    { header: 'isFemale', key: 'isFemale', width: 14 },
    { header: 'breed', key: 'breed', width: 18 },
    { header: 'type', key: 'type', width: 18 },
    { header: 'gaushala', key: 'gaushala', width: 26 },
    { header: 'shedNumber', key: 'shedNumber', width: 22 },
    { header: 'dob', key: 'dob', width: 15 },
    { header: 'calf_weight', key: 'calf_weight', width: 15 },
    { header: 'purchase_date', key: 'purchase_date', width: 16 },
    { header: 'delivery_time', key: 'delivery_time', width: 16 },
    { header: 'remark', key: 'remark', width: 35 },
  ];

  // Style Header Row
  const headerRow = worksheet.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1E88E5' }, // Blue
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'medium' },
      right: { style: 'thin' },
    };
  });

  // Helper to convert column index (1-based) to Excel column letters (A, B, ..., Z, AA, AB, ...)
  const getColLetter = (colIdx) => {
    let letter = '';
    let temp = colIdx;
    while (temp > 0) {
      const mod = (temp - 1) % 26;
      letter = String.fromCharCode(65 + mod) + letter;
      temp = Math.floor((temp - mod) / 26);
    }
    return letter;
  };

  const sanitizeName = (name) => {
    return String(name || '').trim().replace(/[^a-zA-Z0-9_]/g, '_');
  };

  // 2. Reference Data Sheet (for Dropdowns)
  const refSheet = workbook.addWorksheet('Dropdown_Options', {
    views: [{ showGridLines: true }],
  });

  const genders = ['female', 'male'];
  const breedNames = allBreeds.map((b) => b.breedName).filter(Boolean);
  const typeNames = allTypes.map((t) => t.typeName).filter(Boolean);
  const gaushalaNames = allGaushalas.map((g) => g.gaushalaName).filter(Boolean);

  // Set initial columns for Gender, Breeds, Types, Gaushalas
  refSheet.getCell('A1').value = 'Gender';
  refSheet.getCell('B1').value = 'Breeds';
  refSheet.getCell('C1').value = 'Cow Types';
  refSheet.getCell('D1').value = 'Gaushalas';

  // Fill Gender
  genders.forEach((val, idx) => {
    refSheet.getCell(`A${idx + 2}`).value = val;
  });

  // Fill Breeds
  breedNames.forEach((val, idx) => {
    refSheet.getCell(`B${idx + 2}`).value = val;
  });

  // Fill Cow Types
  typeNames.forEach((val, idx) => {
    refSheet.getCell(`C${idx + 2}`).value = val;
  });

  // Fill Gaushalas
  gaushalaNames.forEach((val, idx) => {
    refSheet.getCell(`D${idx + 2}`).value = val;
  });

  // For each Gaushala, create a dedicated Sheds column and register an Excel Defined Name
  // This enables dynamic cascading dropdowns: Shed list changes based on selected Gaushala
  allGaushalas.forEach((g, gIdx) => {
    const colIdx = 5 + gIdx; // starts at Col E (5)
    const colLetter = getColLetter(colIdx);
    const sanitizedGName = sanitizeName(g.gaushalaName);

    refSheet.getCell(`${colLetter}1`).value = `Sheds_${sanitizedGName}`;

    // Find sheds belonging to this gaushala
    const gSheds = allSheds.filter((s) => {
      const gId = s.gaushalaId?._id ? s.gaushalaId._id.toString() : s.gaushalaId?.toString();
      return gId === g._id.toString();
    });

    const shedList = gSheds.map((s) => s.shedNumber).filter(Boolean);
    const listToInsert = shedList.length > 0 ? shedList : ['No_Shed'];

    listToInsert.forEach((shedNum, sIdx) => {
      refSheet.getCell(`${colLetter}${sIdx + 2}`).value = shedNum;
    });

    const endRow = listToInsert.length + 1;
    // Register Defined Name in workbook for Excel INDIRECT formula mapping
    workbook.definedNames.add(`Dropdown_Options!$${colLetter}$2:$${colLetter}$${endRow}`, sanitizedGName);
  });

  // Style reference header row
  const refHeader = refSheet.getRow(1);
  refHeader.height = 24;
  refHeader.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF455A64' }, // Grey-Blue
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  // Define data validations on Cows_Template
  const genderRange = `Dropdown_Options!$A$2:$A$${genders.length + 1}`;
  const breedRange = breedNames.length > 0 ? `Dropdown_Options!$B$2:$B$${breedNames.length + 1}` : null;
  const typeRange = typeNames.length > 0 ? `Dropdown_Options!$C$2:$C$${typeNames.length + 1}` : null;
  const gaushalaRange = gaushalaNames.length > 0 ? `Dropdown_Options!$D$2:$D$${gaushalaNames.length + 1}` : null;

  // Add Data Validations to rows 2 to 500
  for (let rowIdx = 2; rowIdx <= 500; rowIdx++) {
    // Column C: isFemale
    worksheet.getCell(`C${rowIdx}`).dataValidation = {
      type: 'list',
      allowBlank: false,
      formulae: [genderRange],
      showErrorMessage: true,
      errorTitle: 'Invalid Gender',
      error: 'Please select female or male from the dropdown list.',
    };

    // Column D: breed
    if (breedRange) {
      worksheet.getCell(`D${rowIdx}`).dataValidation = {
        type: 'list',
        allowBlank: false,
        formulae: [breedRange],
        showErrorMessage: true,
        errorTitle: 'Invalid Breed',
        error: 'Please select a valid Breed from the dropdown list.',
      };
    }

    // Column E: type
    if (typeRange) {
      worksheet.getCell(`E${rowIdx}`).dataValidation = {
        type: 'list',
        allowBlank: false,
        formulae: [typeRange],
        showErrorMessage: true,
        errorTitle: 'Invalid Type',
        error: 'Please select a valid Cow Type from the dropdown list.',
      };
    }

    // Column F: gaushala
    if (gaushalaRange) {
      worksheet.getCell(`F${rowIdx}`).dataValidation = {
        type: 'list',
        allowBlank: false,
        formulae: [gaushalaRange],
        showErrorMessage: true,
        errorTitle: 'Invalid Gaushala',
        error: 'Please select a valid Gaushala from the dropdown list.',
      };
    }

    // Column G: shedNumber (Dynamic Cascading Dropdown using INDIRECT formula)
    if (allGaushalas.length > 0) {
      worksheet.getCell(`G${rowIdx}`).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: [`INDIRECT(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(F${rowIdx}, " ", "_"), "-", "_"), ".", "_"), "/", "_"))`],
        showErrorMessage: true,
        errorTitle: 'Invalid Shed',
        error: 'Please select a valid Shed belonging to the selected Gaushala.',
      };
    }
  }

  return await workbook.xlsx.writeBuffer();
};

/**
 * Helper to calculate time difference in YY-MM-DD format (Years-Months-Days).
 * Matches the Gaushala Ayushka format: e.g. 07-04-15 or 00-01-22.
 *
 * @param {string|Date} startDateStr Start date (e.g., DOB or calving date)
 * @param {Date|string} [endDate] Reference end date (default: today)
 * @returns {string} Formatted difference (YY-MM-DD) or empty string
 */
const calculateDiffYYMMDD = (startDateStr, endDate = new Date()) => {
  if (!startDateStr || typeof startDateStr !== 'string') return '';
  const trimmed = startDateStr.trim();
  if (!trimmed || trimmed === '-') return '';

  const start = new Date(trimmed);
  if (isNaN(start.getTime())) return '';

  const end = endDate instanceof Date ? endDate : new Date(endDate);
  if (isNaN(end.getTime())) return '';

  let years = end.getFullYear() - start.getFullYear();
  let months = end.getMonth() - start.getMonth();
  let days = end.getDate() - start.getDate();

  if (days < 0) {
    months -= 1;
    const prevMonthDays = new Date(end.getFullYear(), end.getMonth(), 0).getDate();
    days += prevMonthDays;
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  if (years < 0) return '';

  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(years)}-${pad(months)}-${pad(days)}`;
};

/**
 * Service to export complete Gaushala Cattle Records into Excel matching the uploaded template.
 * Includes:
 * 1. Title Row: "Gaushala Ayushka _ All Cattle Record" + Date
 * 2. Gujarati Header Row: ક્રમ, ગાય નંબર, ગાયનું નામ, ગાયનો પ્રકાર, જન્મ તારીખ, ઉંમર, માતાનો નંબર, માતાનું નામ, પિતાનો નંબર, પિતાનું નામ, વેતર, છેલ્લી વિયાણની તારીખ, વિયાણનો સમય, વાછરડું, ફલિત તારીખ, ગાભણનો સમય, રિમાર્ક
 * 3. English Header Row: SL. NO., CATTLE ID, CATTLE NAME, CATTLE TYPE, D.O.B., Age (YY-MM-DD), DAM ID, DAM NAME, SIRE ID, SIRE NAME, Calving, LAST D. DATE, D. TIME (yy-mm-dd), Calf (M/F), PREG. DATE, PREG. DAYS (yy-mm-dd), Remark
 * 4. Female Cows Table
 * 5. Bull Record Table (નંદી રેકોર્ડ)
 *
 * @param {Object} options Options containing gaushalaId, user, date
 * @returns {Promise<Buffer>} Excel file buffer
 */
const exportCowsExcel = async ({ gaushalaId = null, user = null, date = null } = {}) => {
  let cowFilter = { isDelete: { $ne: true } };

  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    cowFilter.gaushala_id = user.gaushalaId._id || user.gaushalaId;
  } else if (gaushalaId) {
    cowFilter.gaushala_id = gaushalaId;
  }

  const referenceDate = date && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
    ? new Date(date.trim())
    : new Date();

  const reportDateStr = referenceDate.toISOString().split('T')[0];

  // 1. Fetch all cows with populated relationships
  const allCows = await Cow.find(cowFilter)
    .populate('breed', 'breedName')
    .populate('type', 'typeName')
    .populate('shed_id', 'shedNumber')
    .populate('gaushala_id', 'gaushalaName')
    .populate('dam_id', 'tag_id calf_name')
    .populate('sair_id', 'tag_id calf_name');

  const cowIds = allCows.map((c) => c._id);

  // 2. Fetch all mating records for pregnancy and calving details
  const matings = await CowMating.find({
    cowId: { $in: cowIds },
    isDeleted: false,
  }).sort({ matingDate: -1, actualCalvingDate: -1, createdAt: -1 });

  const matingsByCowId = {};
  for (const m of matings) {
    const cid = m.cowId?.toString();
    if (!cid) continue;
    if (!matingsByCowId[cid]) matingsByCowId[cid] = [];
    matingsByCowId[cid].push(m);
  }

  // 3. Fetch all offspring (calves) whose dam_id is one of these cows
  const calves = await Cow.find({
    dam_id: { $in: cowIds },
    isDelete: { $ne: true },
  }).sort({ dob: -1, createdAt: -1 });

  const calvesByDamId = {};
  for (const c of calves) {
    const did = c.dam_id?._id ? c.dam_id._id.toString() : c.dam_id?.toString();
    if (!did) continue;
    if (!calvesByDamId[did]) calvesByDamId[did] = [];
    calvesByDamId[did].push(c);
  }

  // 4. Separate female cows and bulls
  const femaleCows = allCows.filter((c) => c.isFemale !== false);
  const bulls = allCows.filter((c) => c.isFemale === false);

  const sortByTag = (a, b) => {
    const numA = parseInt(a.tag_id, 10);
    const numB = parseInt(b.tag_id, 10);
    if (!isNaN(numA) && !isNaN(numB)) {
      return numA - numB;
    }
    return String(a.tag_id || '').localeCompare(String(b.tag_id || ''), undefined, { numeric: true });
  };

  femaleCows.sort(sortByTag);
  bulls.sort(sortByTag);

  // 5. Build Excel Workbook
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Ayushka Gaushala System';
  workbook.created = new Date();

  const worksheet = workbook.addWorksheet('All_Cattle_Record', {
    views: [{ showGridLines: true }],
  });

  // Set Column Widths (A to Q)
  worksheet.columns = [
    { key: 'col1', width: 8 },   // SL. NO.
    { key: 'col2', width: 14 },  // CATTLE ID
    { key: 'col3', width: 18 },  // CATTLE NAME
    { key: 'col4', width: 16 },  // CATTLE TYPE
    { key: 'col5', width: 14 },  // D.O.B.
    { key: 'col6', width: 18 },  // Age (YY-MM-DD)
    { key: 'col7', width: 13 },  // DAM ID
    { key: 'col8', width: 16 },  // DAM NAME
    { key: 'col9', width: 13 },  // SIRE ID
    { key: 'col10', width: 16 }, // SIRE NAME
    { key: 'col11', width: 10 }, // Calving
    { key: 'col12', width: 16 }, // LAST D. DATE
    { key: 'col13', width: 18 }, // D. TIME (yy-mm-dd)
    { key: 'col14', width: 13 }, // Calf (M/F)
    { key: 'col15', width: 16 }, // PREG. DATE
    { key: 'col16', width: 18 }, // PREG. DAYS (yy-mm-dd)
    { key: 'col17', width: 26 }, // Remark
  ];

  const thinBorder = {
    top: { style: 'thin', color: { argb: 'FFD0D7DE' } },
    left: { style: 'thin', color: { argb: 'FFD0D7DE' } },
    bottom: { style: 'thin', color: { argb: 'FFD0D7DE' } },
    right: { style: 'thin', color: { argb: 'FFD0D7DE' } },
  };

  // Row 1: Title
  const titleRow = worksheet.addRow(['Gaushala Ayushka _ All Cattle Record', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', reportDateStr]);
  titleRow.height = 30;
  worksheet.mergeCells('A1:P1');
  const titleCell = worksheet.getCell('A1');
  titleCell.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FF1B5E20' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left' };

  const dateCell = worksheet.getCell('Q1');
  dateCell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF333333' } };
  dateCell.alignment = { vertical: 'middle', horizontal: 'right' };

  // Row 2: Gujarati Header Row
  const gujaratiHeaders = [
    'ક્રમ',
    'ગાય નંબર',
    'ગાયનું નામ',
    'ગાયનો પ્રકાર',
    'જન્મ તારીખ',
    'ઉંમર',
    'માતાનો નંબર',
    'માતાનું નામ',
    'પિતાનો નંબર',
    'પિતાનું નામ',
    'વેતર',
    'છેલ્લી વિયાણની તારીખ',
    'વિયાણનો સમય',
    'વાછરડું ',
    'ફલિત તારીખ',
    'ગાભણનો સમય',
    'રિમાર્ક',
  ];
  const row2 = worksheet.addRow(gujaratiHeaders);
  row2.height = 24;
  row2.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2E7D32' } }; // Green
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = thinBorder;
  });

  // Row 3: English Header Row
  const englishHeaders = [
    'SL. NO.',
    'CATTLE ID',
    'CATTLE NAME',
    'CATTLE TYPE',
    'D.O.B.',
    '….. Age ….. (YY-MM-DD)',
    'DAM ID',
    'DAM NAME',
    'SIRE ID',
    'SIRE NAME',
    'Calving',
    'LAST D. DATE',
    '….. D. TIME ….. (yy-mm-dd)',
    'Calf (M/F)',
    'PREG. DATE',
    '...PREG. DAYS... (yy-mm-dd)',
    'Remark',
  ];
  const row3 = worksheet.addRow(englishHeaders);
  row3.height = 22;
  row3.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF388E3C' } }; // Lighter Green
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = thinBorder;
  });

  // Helper to format a single cow's data row
  const formatCowRowData = (cow, index) => {
    const cId = cow._id.toString();
    const cowMatings = matingsByCowId[cId] || [];
    const calvedMatings = cowMatings.filter((m) => m.status === 'CALVED' || m.actualCalvingDate);
    const cowCalves = calvesByDamId[cId] || [];

    // Age
    const age = calculateDiffYYMMDD(cow.dob, referenceDate);

    // Calving count (વેતર)
    let calvingCount = '';
    if (calvedMatings.length > 0) {
      calvingCount = calvedMatings.length;
    } else if (cowCalves.length > 0) {
      calvingCount = cowCalves.length;
    }

    // Last delivery date
    let lastDeliveryDate = '';
    const latestCalved = calvedMatings[0];
    if (latestCalved?.actualCalvingDate) {
      lastDeliveryDate = latestCalved.actualCalvingDate;
    } else if (cowCalves[0]?.dob) {
      lastDeliveryDate = cowCalves[0].dob;
    } else if (cow.delivery_time && /^\d{4}-\d{2}-\d{2}$/.test(cow.delivery_time.trim())) {
      lastDeliveryDate = cow.delivery_time.trim();
    }

    // Delivery time elapsed (D. TIME)
    const deliveryTimeElapsed = lastDeliveryDate
      ? calculateDiffYYMMDD(lastDeliveryDate, referenceDate)
      : cow.delivery_time || '';

    // Latest Calf status
    let calfStatus = '';
    if (cowCalves.length > 0) {
      const latestCalf = cowCalves[0];
      if (latestCalf.isDied) {
        calfStatus = 'Died';
      } else if (latestCalf.remark && /donate/i.test(latestCalf.remark)) {
        calfStatus = 'Donate';
      } else if (latestCalf.isFemale === true) {
        calfStatus = 'F';
      } else if (latestCalf.isFemale === false) {
        calfStatus = 'M';
      }
    }

    // Pregnancy Date & Pregnancy Days
    const pregnantMating = cowMatings.find((m) => m.status === 'PREGNANT' || m.pdResult === 'POSITIVE') || cowMatings[0];
    let pregDate = '';
    let pregDaysElapsed = '';
    if (pregnantMating?.matingDate) {
      pregDate = pregnantMating.matingDate;
      pregDaysElapsed = calculateDiffYYMMDD(pregDate, referenceDate);
    }

    // Dam & Sire info
    const damId = cow.dam_id?.tag_id || (typeof cow.dam_id === 'string' ? cow.dam_id : '');
    const damName = cow.dam_id?.calf_name || '';
    const sireId = cow.sair_id?.tag_id || (typeof cow.sair_id === 'string' ? cow.sair_id : '');
    const sireName = cow.sair_id?.calf_name || '';
    const cattleType = cow.type?.typeName || (typeof cow.type === 'string' ? cow.type : '') || '';

    return [
      index + 1,
      cow.tag_id || '',
      cow.calf_name || '',
      cattleType,
      cow.dob || '',
      age,
      damId,
      damName,
      sireId,
      sireName,
      calvingCount,
      lastDeliveryDate,
      deliveryTimeElapsed,
      calfStatus,
      pregDate,
      pregDaysElapsed,
      cow.remark || '',
    ];
  };

  // Populate Female Cows
  femaleCows.forEach((cow, idx) => {
    const rowValues = formatCowRowData(cow, idx);
    const row = worksheet.addRow(rowValues);
    row.height = 20;

    const isEven = idx % 2 === 0;
    const bgArgb = isEven ? 'FFFFFFFF' : 'FFF9FBF9';

    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
      cell.border = thinBorder;

      if ([3, 4, 8, 10, 17].includes(colNumber)) {
        cell.alignment = { vertical: 'middle', horizontal: 'left' };
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      }
    });
  });

  // Empty Separator Rows
  worksheet.addRow([]);
  worksheet.addRow([]);

  // Bull Section
  const bullGujaratiHeaders = [
    'ક્રમ',
    'નંદીનો નંબર',
    'નંદીનું નામ',
    'નંદીનો પ્રકાર',
    'જન્મ તારીખ',
    'ઉંમર',
    'માતાનો નંબર',
    'માતાનું નામ',
    'પિતાનો નંબર',
    'પિતાનું નામ',
    'રિમાર્ક',
  ];

  const bullEnglishHeaders = [
    'SL. NO.',
    'BULL ID',
    'CATTLE NAME',
    'CATTLE TYPE',
    'D.O.B.',
    '….. Age ….. (YY-MM-DD)',
    'DAM ID',
    'DAM NAME',
    'SIRE ID',
    'SIRE NAME',
    'Remark',
  ];

  const bullRow1 = worksheet.addRow(bullGujaratiHeaders);
  bullRow1.height = 24;
  bullRow1.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1565C0' } }; // Blue
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = thinBorder;
  });

  const bullRow2 = worksheet.addRow(bullEnglishHeaders);
  bullRow2.height = 22;
  bullRow2.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1976D2' } }; // Lighter Blue
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = thinBorder;
  });

  bulls.forEach((bull, idx) => {
    const age = calculateDiffYYMMDD(bull.dob, referenceDate);
    const damId = bull.dam_id?.tag_id || (typeof bull.dam_id === 'string' ? bull.dam_id : '');
    const damName = bull.dam_id?.calf_name || '';
    const sireId = bull.sair_id?.tag_id || (typeof bull.sair_id === 'string' ? bull.sair_id : '');
    const sireName = bull.sair_id?.calf_name || '';
    const bullType = bull.type?.typeName || (typeof bull.type === 'string' ? bull.type : '') || '';

    const rowValues = [
      idx + 1,
      bull.tag_id || '',
      bull.calf_name || '',
      bullType,
      bull.dob || '',
      age,
      damId,
      damName,
      sireId,
      sireName,
      bull.remark || '',
    ];

    const row = worksheet.addRow(rowValues);
    row.height = 20;

    const isEven = idx % 2 === 0;
    const bgArgb = isEven ? 'FFFFFFFF' : 'FFF3F8FD';

    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
      cell.border = thinBorder;

      if ([3, 4, 8, 10, 11].includes(colNumber)) {
        cell.alignment = { vertical: 'middle', horizontal: 'left' };
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      }
    });
  });

  return await workbook.xlsx.writeBuffer();
};

/**
 * Service to update an existing cow.
 *
 * @param {string} cowId ID of the cow to update
 * @param {Object} updateData Validated update payload
 * @param {Object} [user] Authenticated user document (req.user)
 * @returns {Promise<Object>} Populated updated cow document
 */
const updateCow = async (cowId, updateData, user = null) => {


  // 1. Check if cow exists
  const existingCow = await Cow.findOne({ _id: cowId, isDelete: { $ne: true } });
  if (!existingCow) {
    throw new AppError('Cow not found', 404);
  }

  // Check Gaushala access for non-superadmin
  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    const userGaushalaStr = user.gaushalaId.toString();
    const cowGaushalaStr = existingCow.gaushala_id?.toString();
    if (cowGaushalaStr && cowGaushalaStr !== userGaushalaStr) {
      const roleLabel = isAdmin(user) ? 'Admin' : 'User';
      throw new AppError(`Access denied: ${roleLabel} can only update cows within their assigned gaushala`, 403);
    }
  }

  // 2. Validate references if changing
  const targetGaushalaId = updateData.gaushala_id || existingCow.gaushala_id;

  if (updateData.breed) {
    const breedExists = await BreedType.findById(updateData.breed);
    if (!breedExists) {
      throw new AppError('Breed type not found', 404);
    }
  }

  if (updateData.gaushala_id) {
    const gaushalaExists = await Gaushala.findById(updateData.gaushala_id);
    if (!gaushalaExists) {
      throw new AppError('Gaushala not found', 404);
    }
  }

  if (updateData.type) {
    const typeExists = await Type.findById(updateData.type);
    if (!typeExists) {
      throw new AppError('Cow type not found', 404);
    }
  }

  // Validate shed if provided or if gaushala changed
  if (updateData.shed_id !== undefined) {
    if (updateData.shed_id) {
      const shedExists = await Shed.findById(updateData.shed_id);
      if (!shedExists) {
        throw new AppError('Shed not found', 404);
      }
      if (
        shedExists.gaushalaId &&
        targetGaushalaId &&
        shedExists.gaushalaId.toString() !== targetGaushalaId.toString()
      ) {
        throw new AppError('The provided shed does not belong to the selected gaushala', 400);
      }
    }
  } else if (updateData.gaushala_id && existingCow.shed_id) {
    // Gaushala changed, but shed_id was not explicitly passed: check if current shed belongs to new gaushala
    const currentShed = await Shed.findById(existingCow.shed_id);
    if (
      currentShed &&
      currentShed.gaushalaId &&
      currentShed.gaushalaId.toString() !== updateData.gaushala_id.toString()
    ) {
      throw new AppError('Existing shed does not belong to the newly selected gaushala. Please provide a valid shed_id or null.', 400);
    }
  }

  if (updateData.dam_id) {
    if (updateData.dam_id.toString() === cowId.toString()) {
      throw new AppError('A cow cannot be its own dam', 400);
    }
    const damExists = await Cow.findOne({ _id: updateData.dam_id, isDelete: { $ne: true } });
    if (!damExists) {
      throw new AppError('Dam cow not found', 404);
    }
  }

  if (updateData.sair_id) {
    if (updateData.sair_id.toString() === cowId.toString()) {
      throw new AppError('A cow cannot be its own sire', 400);
    }
    const sireExists = await Cow.findOne({ _id: updateData.sair_id, isDelete: { $ne: true } });
    if (!sireExists) {
      throw new AppError('Sire cow not found', 404);
    }
  }

  // 3. Check tag_id uniqueness if tag_id changed
  if (updateData.tag_id && updateData.tag_id !== existingCow.tag_id) {
    const duplicateTag = await Cow.findOne({
      tag_id: updateData.tag_id,
      _id: { $ne: cowId },
      isDelete: { $ne: true },
    });
    if (duplicateTag) {
      throw new AppError('Cow with this tag ID already exists', 409);
    }
  }

  // 4. Update the cow document
  Object.assign(existingCow, updateData);
  await existingCow.save();

  // 5. Populate and return
  const updatedCow = await Cow.findById(cowId)
    .populate('breed')
    .populate('gaushala_id')
    .populate('type')
    .populate('shed_id')
    .populate('dam_id')
    .populate('sair_id')
    .populate('addedBy', 'name');

  return updatedCow;
};

/**
 * Service to soft-delete a cow.
 *
 * @param {string} cowId ID of the cow to soft-delete
 * @param {string|ObjectId} userId ID of the authenticated user performing the deletion
 * @param {Object} [user] Authenticated user document (req.user)
 * @returns {Promise<{ id: string }>} Result containing the deleted cow id
 */
const deleteCow = async (cowId, userId, user = null) => {
  if (!cowId || !mongoose.isValidObjectId(cowId)) {
    throw new AppError('Invalid Cow ID format', 400);
  }

  const cow = await Cow.findById(cowId);
  if (!cow) {
    throw new AppError('Cow not found', 404);
  }

  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    const userGaushalaStr = user.gaushalaId.toString();
    const cowGaushalaStr = cow.gaushala_id?.toString();
    if (cowGaushalaStr && cowGaushalaStr !== userGaushalaStr) {
      const roleLabel = isAdmin(user) ? 'Admin' : 'User';
      throw new AppError(`Access denied: ${roleLabel} can only delete cows within their assigned gaushala`, 403);
    }
  }

  if (cow.isDelete === true || cow.isDeleted === true) {
    throw new AppError('Cow is already deleted', 400);
  }

  await Cow.findByIdAndUpdate(
    cowId,
    {
      $set: {
        isActive: false,
        isDelete: true,
        isDeleted: true,
        deletedBy: userId,
      },
    },
    { new: true },
  );

  return { id: cowId.toString() };
};

/**
 * Service to mark a cow as died.
 *
 * @param {string} cowId ID of the cow to mark as died
 * @param {string} sendDiedDate Date string when the cow died
 * @param {Object} [user] Authenticated user document (req.user)
 * @returns {Promise<{ id: string, send_died_date: string }>} Result
 */
const markCowAsDied = async (cowId, sendDiedDate, user = null) => {
  if (!cowId || !mongoose.isValidObjectId(cowId)) {
    throw new AppError('Invalid Cow ID format', 400);
  }

  if (!sendDiedDate || (typeof sendDiedDate === 'string' && !sendDiedDate.trim())) {
    throw new AppError('send_died_date is required', 400);
  }

  const parsedDate = new Date(sendDiedDate);
  if (isNaN(parsedDate.getTime())) {
    throw new AppError('Invalid date format for send_died_date', 400);
  }

  const cow = await Cow.findById(cowId);
  if (!cow) {
    throw new AppError('Cow not found', 404);
  }

  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    const userGaushalaStr = user.gaushalaId.toString();
    const cowGaushalaStr = cow.gaushala_id?.toString();
    if (cowGaushalaStr && cowGaushalaStr !== userGaushalaStr) {
      const roleLabel = isAdmin(user) ? 'Admin' : 'User';
      throw new AppError(`Access denied: ${roleLabel} can only modify cows within their assigned gaushala`, 403);
    }
  }

  if (cow.isDelete === true || cow.isDeleted === true) {
    throw new AppError('Cannot mark deleted cow as died', 400);
  }

  if (cow.isDied === true) {
    throw new AppError('Cow is already marked as died', 400);
  }

  const formattedDate = typeof sendDiedDate === 'string' ? sendDiedDate.trim() : parsedDate.toISOString().split('T')[0];

  await Cow.findByIdAndUpdate(
    cowId,
    {
      $set: {
        isActive: false,
        isDied: true,
        send_died_date: formattedDate,
      },
    },
    { new: true },
  );

  return {
    id: cowId.toString(),
    send_died_date: formattedDate,
  };
};

/**
 * Service to activate or deactivate a cow.
 *
 * @param {string} cowId ID of the cow
 * @param {boolean|string|undefined} explicitStatus Optional explicit isActive status
 * @param {Object} [user] Authenticated user document (req.user)
 * @returns {Promise<{ id: string, isActive: boolean }>} Result
 */
const toggleCowStatus = async (cowId, explicitStatus, user = null) => {
  if (!cowId || !mongoose.isValidObjectId(cowId)) {
    throw new AppError('Invalid Cow ID format', 400);
  }

  const cow = await Cow.findById(cowId);
  if (!cow) {
    throw new AppError('Cow not found', 404);
  }

  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    const userGaushalaStr = (user.gaushalaId._id || user.gaushalaId).toString();
    const cowGaushalaStr = (cow.gaushala_id?._id || cow.gaushala_id)?.toString();
    if (cowGaushalaStr && cowGaushalaStr !== userGaushalaStr) {
      const roleLabel = isAdmin(user) ? 'Admin' : 'User';
      throw new AppError(`Access denied: ${roleLabel} can only modify cows within their assigned gaushala`, 403);
    }
  }

  if (cow.isDelete === true || cow.isDeleted === true) {
    throw new AppError('Cannot change status of a deleted cow', 400);
  }

  if (cow.isDied === true) {
    throw new AppError('Cannot change status of a died cow', 400);
  }

  let newStatus;
  if (explicitStatus !== undefined && explicitStatus !== null && explicitStatus !== '') {
    if (typeof explicitStatus === 'boolean') {
      newStatus = explicitStatus;
    } else if (explicitStatus === 'true' || explicitStatus === 'false') {
      newStatus = explicitStatus === 'true';
    } else {
      throw new AppError('isActive must be a boolean (true or false)', 400);
    }
  } else {
    newStatus = !cow.isActive;
  }

  await Cow.findByIdAndUpdate(
    cowId,
    {
      $set: {
        isActive: newStatus,
      },
    },
    { new: true },
  );

  return {
    id: cowId.toString(),
    isActive: newStatus,
  };
};

/**
 * Transfer cow(s) to a new shed and record transfer history.
 *
 * @param {Object} transferData
 * @param {string|Array<string>} [transferData.cowId]
 * @param {Array<string>} [transferData.cowIds]
 * @param {string} transferData.toShedId
 * @param {string} [transferData.fromShedId]
 * @param {string} [transferData.gaushalaId]
 * @param {string} transferData.transferredBy
 * @param {Date|string} [transferData.transferDate]
 * @param {string} [transferData.reason]
 * @param {Object} [transferData.user]
 * @returns {Promise<Object>} Transfer result with updated cows and history records
 */
const transferShed = async ({
  cowId,
  cowIds,
  toShedId,
  fromShedId,
  gaushalaId,
  transferredBy,
  transferDate,
  reason,
  user = null,
}) => {
  // 1. Validate gaushalaId
  if (!gaushalaId || !mongoose.Types.ObjectId.isValid(gaushalaId)) {
    throw new AppError('Valid gaushalaId is required', 400);
  }

  if (user && !isSuperAdmin(user) && user.gaushalaId) {
    const userGaushalaStr = (user.gaushalaId._id || user.gaushalaId).toString();
    if (gaushalaId.toString() !== userGaushalaStr) {
      const roleLabel = isAdmin(user) ? 'Admin' : 'User';
      throw new AppError(`Access denied: ${roleLabel} can only transfer cows in their assigned gaushala`, 403);
    }
  }

  const gaushala = await Gaushala.findById(gaushalaId);
  if (!gaushala) {
    throw new AppError('Gaushala not found', 404);
  }

  // 2. Validate destination shed
  if (!toShedId || !mongoose.Types.ObjectId.isValid(toShedId)) {
    throw new AppError('Valid destination shed ID (toShedId) is required', 400);
  }

  const toShed = await Shed.findById(toShedId);
  if (!toShed) {
    throw new AppError('Destination shed not found', 404);
  }

  // Check that new shed is within the entered gaushala
  if (!toShed.gaushalaId || toShed.gaushalaId.toString() !== gaushalaId.toString()) {
    throw new AppError(
      `The destination shed (${toShed.shedName || toShed.shedNumber || toShed._id}) does not belong to the entered gaushala`,
      400,
    );
  }

  // 3. Validate transferredBy user
  if (!transferredBy || !mongoose.Types.ObjectId.isValid(transferredBy)) {
    throw new AppError('Valid transferredBy user ID is required', 400);
  }

  const userExists = await User.findOne({ _id: transferredBy, isDeleted: false });
  if (!userExists) {
    throw new AppError('TransferredBy user not found', 404);
  }

  // 4. Normalize cow IDs
  let rawIds = [];
  if (Array.isArray(cowIds) && cowIds.length > 0) {
    rawIds = cowIds;
  } else if (cowId) {
    rawIds = Array.isArray(cowId) ? cowId : [cowId];
  }

  const targetCowIds = rawIds
    .map((id) => (typeof id === 'string' ? id.trim() : id?.toString()))
    .filter(Boolean);

  if (targetCowIds.length === 0) {
    throw new AppError('At least one cow ID is required for shed transfer', 400);
  }

  // 5. Validate all cow IDs format
  for (const id of targetCowIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(`Invalid Cow ID format: ${id}`, 400);
    }
  }

  const effectiveTransferDate = transferDate ? new Date(transferDate) : new Date();
  const effectiveReason = typeof reason === 'string' ? reason.trim() : '';

  const transferredRecords = [];
  const updatedCows = [];

  for (const singleCowId of targetCowIds) {
    const cow = await Cow.findById(singleCowId);

    if (!cow) {
      throw new AppError(`Cow not found with ID: ${singleCowId}`, 404);
    }

    if (cow.isDelete === true || cow.isDeleted === true) {
      throw new AppError(`Cannot transfer deleted cow (Tag: ${cow.tag_id || singleCowId}). The cow is marked as deleted.`, 400);
    }

    if (cow.isDied === true) {
      throw new AppError(`Cannot transfer deceased cow (Tag: ${cow.tag_id || singleCowId})`, 400);
    }

    // Verify cow is under the entered gaushalaId
    if (!cow.gaushala_id || cow.gaushala_id.toString() !== gaushalaId.toString()) {
      throw new AppError(
        `Cow (Tag: ${cow.tag_id || singleCowId}) does not belong to the entered gaushala`,
        400,
      );
    }

    // Check if cow is already in the destination shed
    if (cow.shed_id && cow.shed_id.toString() === toShed._id.toString()) {
      const shedLabel = toShed.shedName
        ? (toShed.shedNumber ? `${toShed.shedName} (${toShed.shedNumber})` : toShed.shedName)
        : (toShed.shedNumber || toShed._id);
      throw new AppError(
        `Cow (Tag: ${cow.tag_id || singleCowId}) is already in shed ${shedLabel}`,
        400,
      );
    }

    const previousShedId = fromShedId || cow.shed_id || null;

    // Update cow shed and gaushala
    cow.shed_id = toShed._id;
    cow.gaushala_id = gaushalaId;
    await cow.save();

    // Create ShedTransferHistory record
    const historyEntry = await ShedTransferHistory.create({
      cow_id: cow._id,
      from_shed_id: previousShedId,
      to_shed_id: toShed._id,
      gaushala_id: gaushalaId,
      transferredBy,
      transferDate: effectiveTransferDate,
      reason: effectiveReason,
    });

    // Populate created history entry
    const populatedHistory = await ShedTransferHistory.findById(historyEntry._id)
      .populate({
        path: 'cow_id',
        select: 'tag_id calf_name breed type isFemale avatarUrl isDied',
        populate: [
          { path: 'breed', select: 'breedName' },
          { path: 'type', select: 'typeName' },
        ],
      })
      .populate('from_shed_id', 'shedName shedNumber')
      .populate('to_shed_id', 'shedName shedNumber')
      .populate('gaushala_id', 'gaushalaName')
      .populate('transferredBy', 'name username emailId');

    transferredRecords.push(populatedHistory);
    updatedCows.push(cow);
  }

  if (targetCowIds.length === 1 && !Array.isArray(cowIds)) {
    return {
      history: transferredRecords[0],
      cow: updatedCows[0],
    };
  }

  return {
    transferredCount: transferredRecords.length,
    transfers: transferredRecords,
    cows: updatedCows,
  };
};

/**
 * Get shed transfer history with filtering and pagination.
 *
 * @param {Object} queryParams
 * @returns {Promise<Object>} History records and pagination metadata
 */
const getShedTransferHistory = async (queryParams = {}) => {
  const {
    cow_id,
    cowId,
    gaushala_id,
    gaushalaId,
    from_shed_id,
    fromShedId,
    to_shed_id,
    toShedId,
    startDate,
    endDate,
    start_date,
    end_date,
    page,
    limit,
  } = queryParams;

  const filter = {};

  const effectiveCowId = cow_id || cowId;
  if (effectiveCowId && mongoose.Types.ObjectId.isValid(effectiveCowId)) {
    filter.cow_id = effectiveCowId;
  }

  const effectiveGaushalaId = gaushala_id || gaushalaId;
  if (effectiveGaushalaId && mongoose.Types.ObjectId.isValid(effectiveGaushalaId)) {
    filter.gaushala_id = effectiveGaushalaId;
  }

  const effectiveFromShed = from_shed_id || fromShedId;
  if (effectiveFromShed && mongoose.Types.ObjectId.isValid(effectiveFromShed)) {
    filter.from_shed_id = effectiveFromShed;
  }

  const effectiveToShed = to_shed_id || toShedId;
  if (effectiveToShed && mongoose.Types.ObjectId.isValid(effectiveToShed)) {
    filter.to_shed_id = effectiveToShed;
  }

  const fromDate = startDate || start_date;
  const toDate = endDate || end_date;
  if (fromDate || toDate) {
    filter.transferDate = {};
    if (fromDate) {
      filter.transferDate.$gte = new Date(fromDate);
    }
    if (toDate) {
      filter.transferDate.$lte = new Date(toDate);
    }
  }

  const pageNum = parseInt(page, 10) || 1;
  const limitNum = parseInt(limit, 10) || (page ? 10 : 0);

  let query = ShedTransferHistory.find(filter)
    .sort({ transferDate: -1, createdAt: -1 })
    .populate({
      path: 'cow_id',
      select: 'tag_id calf_name breed type isFemale avatarUrl isDied',
      populate: [
        { path: 'breed', select: 'breedName' },
        { path: 'type', select: 'typeName' },
      ],
    })
    .populate('from_shed_id', 'shedName shedNumber')
    .populate('to_shed_id', 'shedName shedNumber')
    .populate('gaushala_id', 'gaushalaName')
    .populate('transferredBy', 'name username emailId');

  const total = await ShedTransferHistory.countDocuments(filter);

  if (limitNum > 0) {
    query = query.skip((pageNum - 1) * limitNum).limit(limitNum);
  }

  const records = await query.exec();

  return {
    records,
    total,
    page: pageNum,
    limit: limitNum > 0 ? limitNum : total,
    totalPages: limitNum > 0 ? Math.ceil(total / limitNum) : 1,
  };
};

/**
 * Get shed transfer history for a specific cow.
 *
 * @param {string} cowId
 * @param {Object} [queryParams]
 * @returns {Promise<Object>} History records for the specific cow
 */
const getCowShedHistory = async (cowId, queryParams = {}) => {
  if (!cowId || !mongoose.Types.ObjectId.isValid(cowId)) {
    throw new AppError('Valid Cow ID format is required', 400);
  }

  const cow = await Cow.findById(cowId);

  if (!cow) {
    throw new AppError('Cow not found', 404);
  }

  return await getShedTransferHistory({
    ...queryParams,
    cow_id: cowId,
  });
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const formatDisplayDateDDMMYYYY = (yyyyMmDd) => {
  if (!yyyyMmDd || typeof yyyyMmDd !== 'string') return '';
  const parts = yyyyMmDd.trim().split('-');
  if (parts.length !== 3) return yyyyMmDd;
  return `${parts[2]}-${parts[1]}-${parts[0]}`;
};

/**
 * Get shed-wise cow report by type with last pregnant time (YY-MM-DD).
 *
 * @param {Object} params
 * @param {string} params.gaushalaId
 * @param {string} [params.typeId]
 * @param {string} [params.typeName]
 * @param {string} [params.shedId]
 * @param {string} [params.shedNumber]
 * @param {string} [params.date] Reference date (YYYY-MM-DD), defaults to today
 */
const getCowPregnantReport = async ({
  gaushalaId,
  typeId = null,
  typeName = null,
  shedId = null,
  shedNumber = null,
  date = null,
} = {}) => {
  if (!gaushalaId || !mongoose.Types.ObjectId.isValid(gaushalaId)) {
    throw new AppError('Valid gaushalaId is required', 400);
  }

  const referenceDateStr =
    date && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
      ? date.trim()
      : new Date().toISOString().split('T')[0];

  const referenceDate = new Date(`${referenceDateStr}T00:00:00.000Z`);

  const gaushala = await Gaushala.findById(gaushalaId).select('gaushalaName').lean();
  if (!gaushala) {
    throw new AppError('Gaushala not found', 404);
  }

  // Resolve Shed filter
  let effectiveShedId = shedId && mongoose.Types.ObjectId.isValid(shedId) ? shedId : null;
  let resolvedShed = null;
  let shedNotFound = false;

  if (shedNumber && typeof shedNumber === 'string' && shedNumber.trim()) {
    const shedFilter = {
      gaushalaId,
      shedNumber: new RegExp(`^${escapeRegex(shedNumber.trim())}$`, 'i'),
    };
    if (effectiveShedId) {
      shedFilter._id = effectiveShedId;
    }
    resolvedShed = await Shed.findOne(shedFilter).select('_id shedName shedNumber').lean();
    if (!resolvedShed) {
      shedNotFound = true;
    } else {
      effectiveShedId = resolvedShed._id.toString();
    }
  } else if (effectiveShedId) {
    resolvedShed = await Shed.findOne({ _id: effectiveShedId, gaushalaId })
      .select('_id shedName shedNumber')
      .lean();
    if (!resolvedShed) {
      shedNotFound = true;
    }
  }

  // Resolve Type filter
  let effectiveTypeId = typeId && mongoose.Types.ObjectId.isValid(typeId) ? typeId : null;
  let resolvedType = null;
  let typeNotFound = false;

  if (!effectiveTypeId && typeName && typeof typeName === 'string' && typeName.trim()) {
    resolvedType = await Type.findOne({
      gaushalaId,
      typeName: new RegExp(`^${escapeRegex(typeName.trim())}$`, 'i'),
    })
      .select('_id typeName')
      .lean();
    if (!resolvedType) {
      typeNotFound = true;
    } else {
      effectiveTypeId = resolvedType._id.toString();
    }
  } else if (effectiveTypeId) {
    resolvedType = await Type.findById(effectiveTypeId).select('_id typeName').lean();
  }

  if (shedNotFound || typeNotFound) {
    return {
      gaushalaId,
      gaushalaName: gaushala.gaushalaName || '',
      date: referenceDateStr,
      displayDate: formatDisplayDateDDMMYYYY(referenceDateStr),
      filters: {
        type: resolvedType,
        shed: resolvedShed,
      },
      totalCows: 0,
      sheds: [],
      rows: [],
    };
  }

  const cowQuery = {
    gaushala_id: gaushalaId,
    isFemale: true,
    isDelete: { $ne: true },
    isDied: { $ne: true },
  };
  if (effectiveShedId) {
    cowQuery.shed_id = effectiveShedId;
  }
  if (effectiveTypeId) {
    cowQuery.type = effectiveTypeId;
  }

  const cows = await Cow.find(cowQuery)
    .select('tag_id calf_name type shed_id breedingStatus')
    .populate('type', 'typeName')
    .populate('shed_id', 'shedName shedNumber')
    .lean();

  const cowIds = cows.map((c) => c._id);
  const matings = cowIds.length
    ? await CowMating.find({
        gaushalaId,
        cowId: { $in: cowIds },
        isDeleted: false,
      })
        .select('cowId matingDate status pdResult createdAt')
        .sort({ matingDate: -1, createdAt: -1 })
        .lean()
    : [];

  const matingsByCow = new Map();
  for (const m of matings) {
    const key = m.cowId.toString();
    if (!matingsByCow.has(key)) {
      matingsByCow.set(key, []);
    }
    matingsByCow.get(key).push(m);
  }

  const rawRows = cows.map((cow) => {
    const cowMatings = matingsByCow.get(cow._id.toString()) || [];
    const pregnantMating =
      cowMatings.find((m) => m.status === 'PREGNANT' || m.pdResult === 'POSITIVE') ||
      cowMatings[0] ||
      null;

    const pregDate = pregnantMating?.matingDate || '';
    const pregTime = pregDate ? calculateDiffYYMMDD(pregDate, referenceDate) : '';

    return {
      cowId: cow._id,
      tag_id: cow.tag_id || '',
      cattleId: cow.tag_id || '',
      calf_name: cow.calf_name || '',
      type: cow.type
        ? { _id: cow.type._id, typeName: cow.type.typeName || '' }
        : null,
      shed: cow.shed_id
        ? {
            _id: cow.shed_id._id,
            shedName: cow.shed_id.shedName || '',
            shedNumber: cow.shed_id.shedNumber || '',
          }
        : null,
      breedingStatus: cow.breedingStatus || '',
      pregDate,
      pregTime,
    };
  });

  const sortReportRows = (a, b) => {
    if (a.pregTime && b.pregTime) {
      const cmp = b.pregTime.localeCompare(a.pregTime);
      if (cmp !== 0) return cmp;
    } else if (a.pregTime) {
      return -1;
    } else if (b.pregTime) {
      return 1;
    }
    return (a.tag_id || '').localeCompare(b.tag_id || '', undefined, {
      numeric: true,
      sensitivity: 'base',
    });
  };

  rawRows.sort(sortReportRows);
  const rows = rawRows.map((row, idx) => ({
    slNo: idx + 1,
    ...row,
  }));

  // Group shed-wise
  const shedGroupMap = new Map();
  for (const row of rawRows) {
    const key = row.shed?._id ? row.shed._id.toString() : 'unassigned';
    if (!shedGroupMap.has(key)) {
      shedGroupMap.set(key, {
        shedId: row.shed?._id || null,
        shedName: row.shed?.shedName || 'Unassigned',
        shedNumber: row.shed?.shedNumber || '',
        rows: [],
      });
    }
    shedGroupMap.get(key).rows.push(row);
  }

  const sheds = Array.from(shedGroupMap.values())
    .sort((a, b) => {
      if (!a.shedId && b.shedId) return 1;
      if (a.shedId && !b.shedId) return -1;
      return (a.shedNumber || a.shedName).localeCompare(
        b.shedNumber || b.shedName,
        undefined,
        { numeric: true, sensitivity: 'base' },
      );
    })
    .map((group) => ({
      ...group,
      totalCows: group.rows.length,
      rows: group.rows.map((r, idx) => ({ slNo: idx + 1, ...r })),
    }));

  return {
    gaushalaId,
    gaushalaName: gaushala.gaushalaName || '',
    date: referenceDateStr,
    displayDate: formatDisplayDateDDMMYYYY(referenceDateStr),
    filters: {
      type: resolvedType,
      shed: resolvedShed,
    },
    totalCows: rows.length,
    sheds,
    rows,
  };
};

/**
 * Export shed-wise cow pregnant report to styled Excel matching the sample sheet.
 */
const exportCowPregnantReportExcel = async (params = {}) => {
  const ExcelJS = require('exceljs');
  const report = await getCowPregnantReport(params);
  const { rows, displayDate, gaushalaName, filters } = report;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Ayushka Gaushala System';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Pregnant Cattle List', {
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true },
  });

  const titleParts = [gaushalaName || 'Gaushala_Ayushka'];
  if (filters?.type?.typeName) {
    titleParts.push(filters.type.typeName);
  } else {
    titleParts.push('Pregnant Cattle List');
  }
  if (filters?.shed?.shedNumber) {
    titleParts.push(`Shed ${filters.shed.shedNumber}`);
  }
  const titleText = titleParts.join(' - ');

  const thinBorder = {
    top: { style: 'thin', color: { argb: 'FF333333' } },
    left: { style: 'thin', color: { argb: 'FF333333' } },
    bottom: { style: 'thin', color: { argb: 'FF333333' } },
    right: { style: 'thin', color: { argb: 'FF333333' } },
  };

  const useTwoColumns = rows.length > 30;

  if (useTwoColumns) {
    sheet.columns = [
      { width: 8 },
      { width: 12 },
      { width: 14 },
      { width: 3 },
      { width: 8 },
      { width: 12 },
      { width: 14 },
    ];

    sheet.mergeCells('A1:E1');
    sheet.mergeCells('F1:G1');
    sheet.getCell('A1').value = titleText;
    sheet.getCell('A1').font = { name: 'Arial', size: 12, bold: true };
    sheet.getCell('A1').alignment = { vertical: 'middle', horizontal: 'left' };
    sheet.getCell('F1').value = displayDate;
    sheet.getCell('F1').font = { name: 'Arial', size: 11, bold: true };
    sheet.getCell('F1').alignment = { vertical: 'middle', horizontal: 'right' };
    sheet.getRow(1).height = 24;

    const headers = ['SL. No.', "Cattle I'D", 'PREG. Time', '', 'SL. No.', "Cattle I'D", 'PREG. Time'];
    const headerRow = sheet.addRow(headers);
    headerRow.height = 22;
    [1, 2, 3, 5, 6, 7].forEach((colIdx) => {
      const cell = headerRow.getCell(colIdx);
      cell.font = { name: 'Arial', size: 10, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = thinBorder;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
    });

    const half = Math.ceil(rows.length / 2);
    for (let i = 0; i < half; i++) {
      const left = rows[i];
      const right = rows[i + half];
      const r = sheet.addRow([
        left ? left.slNo : '',
        left ? left.cattleId : '',
        left ? left.pregTime : '',
        '',
        right ? right.slNo : '',
        right ? right.cattleId : '',
        right ? right.pregTime : '',
      ]);
      r.height = 19;
      [1, 2, 3, 5, 6, 7].forEach((colIdx) => {
        const cell = r.getCell(colIdx);
        cell.font = { name: 'Arial', size: 10, bold: colIdx === 2 || colIdx === 6 };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = thinBorder;
      });
    }
  } else {
    sheet.columns = [
      { width: 10 },
      { width: 16 },
      { width: 16 },
      { width: 16 },
      { width: 22 },
    ];

    sheet.mergeCells('A1:C1');
    sheet.mergeCells('D1:E1');
    sheet.getCell('A1').value = titleText;
    sheet.getCell('A1').font = { name: 'Arial', size: 12, bold: true };
    sheet.getCell('A1').alignment = { vertical: 'middle', horizontal: 'left' };
    sheet.getCell('D1').value = displayDate;
    sheet.getCell('D1').font = { name: 'Arial', size: 11, bold: true };
    sheet.getCell('D1').alignment = { vertical: 'middle', horizontal: 'right' };
    sheet.getRow(1).height = 24;

    const headerRow = sheet.addRow(['SL. No.', "Cattle I'D", 'PREG. Time', 'Shed No.', 'Type']);
    headerRow.height = 22;
    headerRow.eachCell((cell) => {
      cell.font = { name: 'Arial', size: 10, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = thinBorder;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
    });

    for (const row of rows) {
      const r = sheet.addRow([
        row.slNo,
        row.cattleId,
        row.pregTime,
        row.shed?.shedNumber || '',
        row.type?.typeName || '',
      ]);
      r.height = 19;
      r.eachCell((cell, colIdx) => {
        cell.font = { name: 'Arial', size: 10, bold: colIdx === 2 };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = thinBorder;
      });
    }
  }

  return await workbook.xlsx.writeBuffer();
};

module.exports = {
  addCow,
  updateCow,
  deleteCow,
  markCowAsDied,
  toggleCowStatus,
  getCowsByGender,
  getCowCounts,
  importCowsFromExcel,
  generateCowImportTemplate,
  exportCowsExcel,
  transferShed,
  getShedTransferHistory,
  getCowShedHistory,
  getCowPregnantReport,
  exportCowPregnantReportExcel,
};

