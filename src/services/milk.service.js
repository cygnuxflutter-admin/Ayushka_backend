const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const { parseExcelDate, readWorkbook } = require('../utils/date');
const MilkProduction = require('../models/MilkProduction');
const MilkDistribution = require('../models/MilkDistribution');
const MilkDisposal = require('../models/MilkDisposal');
const Cow = require('../models/cow.model');
const Shed = require('../models/Shed');
const Worker = require('../models/Worker');
const Gaushala = require('../models/Gaushala');
const Notification = require('../models/Notification');
const AppError = require('../utils/AppError');
const { isSuperAdmin, isAdmin } = require('../utils/roles');

class MilkService {
  /**
   * Helper: Get today's date formatted as YYYY-MM-DD
   */
  getTodayDateString() {
    try {
      const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      return formatter.format(new Date());
    } catch (e) {
      const d = new Date();
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
  }

  /**
   * Helper: Check if date string is in the future
   */
  isFutureDate(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return false;
    const today = this.getTodayDateString();
    return dateStr.trim() > today;
  }

  /**
   * Helper: Get previous calendar date as YYYY-MM-DD
   */
  getPreviousDateString(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    date.setDate(date.getDate() - 1);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // =========================================================================
  // 1. ALERT LOGIC (DAILY & MONTHLY)
  // =========================================================================

  /**
   * Check daily variance for a cow's production compared to previous record
   * Triggers an in-app alert if deviation is >= +-10%
   */
  async checkDailyMilkAlert({ gaushalaId, cowId, shift, date, quantity }) {
    try {
      if (quantity === undefined || quantity === null) return;

      const prevDate = this.getPreviousDateString(date);

      // 1. Look for previous day record in same shift
      let prevEntry = await MilkProduction.findOne({
        gaushalaId,
        cowId,
        shift,
        date: prevDate,
        isDeleted: false,
      });

      // If no yesterday entry, check most recent prior entry for same shift
      if (!prevEntry) {
        prevEntry = await MilkProduction.findOne({
          gaushalaId,
          cowId,
          shift,
          date: { $lt: date },
          isDeleted: false,
        }).sort({ date: -1 });
      }

      if (!prevEntry || prevEntry.quantity <= 0) {
        return; // First record or previous quantity 0, cannot calculate % change
      }

      const prevQty = prevEntry.quantity;
      const diff = quantity - prevQty;
      const percentChange = (diff / prevQty) * 100;

      // Check if variance is >= +-10%
      if (Math.abs(percentChange) >= 10) {
        const cow = await Cow.findById(cowId).select('tag_id calf_name');
        const cowTag = cow ? cow.tag_id || cow.calf_name || 'Cow' : 'Cow';

        const isDrop = percentChange < 0;
        const changeWord = isDrop ? 'drop' : 'increase';
        const formattedPercent = Math.abs(percentChange).toFixed(1);

        const title = `⚠️ Milk Production Alert: Cow #${cowTag}`;
        const message = `Cow #${cowTag} produced ${quantity}L in ${shift} shift on ${date}, which is a ${formattedPercent}% ${changeWord} compared to prior production (${prevQty}L).`;

        // Check if an identical notification was already generated today for this cow & shift
        const existingAlert = await Notification.findOne({
          gaushalaId,
          cowId,
          type: 'MILK_PRODUCTION_ALERT',
          title,
          isDeleted: false,
          createdAt: {
            $gte: new Date(new Date().setHours(0, 0, 0, 0)),
          },
        });

        if (!existingAlert) {
          await Notification.create({
            gaushalaId,
            recipientUserId: null, // Broadcast to all admins/managers
            title,
            message,
            type: 'MILK_PRODUCTION_ALERT',
            cowId,
            scheduledDate: new Date(),
          });
        }
      }
    } catch (err) {
      console.error('Error in checkDailyMilkAlert:', err);
    }
  }

  /**
   * Check monthly milk variance per cow (Month M vs Month M-1)
   * Triggers alert if monthly total varies by >= +-10%
   */
  async checkMonthlyMilkAlerts(gaushalaId, targetYear, targetMonth) {
    if (!gaushalaId || !mongoose.isValidObjectId(gaushalaId)) {
      throw new AppError('Valid Gaushala ID is required', 400);
    }

    const now = new Date();
    const year = Number(targetYear) || now.getFullYear();
    const month = Number(targetMonth) || now.getMonth() + 1; // 1-12

    // Format target month bounds (YYYY-MM-01 to YYYY-MM-31)
    const targetMonthStr = `${year}-${String(month).padStart(2, '0')}`;
    const targetStart = `${targetMonthStr}-01`;
    const targetEndDate = new Date(year, month, 0).getDate();
    const targetEnd = `${targetMonthStr}-${String(targetEndDate).padStart(2, '0')}`;

    // Previous month bounds
    const prevDateObj = new Date(year, month - 2, 1);
    const prevYear = prevDateObj.getFullYear();
    const prevMonth = prevDateObj.getMonth() + 1;
    const prevMonthStr = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
    const prevStart = `${prevMonthStr}-01`;
    const prevEndDate = new Date(prevYear, prevMonth, 0).getDate();
    const prevEnd = `${prevMonthStr}-${String(prevEndDate).padStart(2, '0')}`;

    // Aggregate monthly production per cow per shift for target month
    const targetMonthData = await MilkProduction.aggregate([
      {
        $match: {
          gaushalaId: new mongoose.Types.ObjectId(gaushalaId),
          date: { $gte: targetStart, $lte: targetEnd },
          isDeleted: false,
        },
      },
      {
        $group: {
          _id: { cowId: '$cowId', shift: '$shift' },
          totalQuantity: { $sum: '$quantity' },
        },
      },
    ]);

    // Aggregate monthly production per cow per shift for previous month
    const prevMonthData = await MilkProduction.aggregate([
      {
        $match: {
          gaushalaId: new mongoose.Types.ObjectId(gaushalaId),
          date: { $gte: prevStart, $lte: prevEnd },
          isDeleted: false,
        },
      },
      {
        $group: {
          _id: { cowId: '$cowId', shift: '$shift' },
          totalQuantity: { $sum: '$quantity' },
        },
      },
    ]);

    const prevMap = new Map();
    prevMonthData.forEach((item) => {
      prevMap.set(`${item._id.cowId}_${item._id.shift}`, item.totalQuantity);
    });

    const alertsGenerated = [];

    for (const item of targetMonthData) {
      const cowId = item._id.cowId;
      const shift = item._id.shift;
      const currentQty = item.totalQuantity;
      const key = `${cowId}_${shift}`;
      const prevQty = prevMap.get(key);

      if (prevQty && prevQty > 0) {
        const diff = currentQty - prevQty;
        const percentChange = (diff / prevQty) * 100;

        if (Math.abs(percentChange) >= 10) {
          const cow = await Cow.findById(cowId).select('tag_id calf_name');
          const cowTag = cow ? cow.tag_id || cow.calf_name || 'Cow' : 'Cow';
          const isDrop = percentChange < 0;
          const changeWord = isDrop ? 'decrease' : 'increase';
          const formattedPercent = Math.abs(percentChange).toFixed(1);

          const title = `📊 Monthly Milk Alert: Cow #${cowTag}`;
          const message = `Cow #${cowTag} monthly ${shift} milk for ${targetMonthStr} was ${currentQty.toFixed(1)}L vs previous month (${prevMonthStr}) ${prevQty.toFixed(1)}L (${formattedPercent}% ${changeWord}).`;

          // Check if already notified
          const existing = await Notification.findOne({
            gaushalaId,
            cowId,
            type: 'MILK_PRODUCTION_ALERT',
            title,
            isDeleted: false,
          });

          if (!existing) {
            await Notification.create({
              gaushalaId,
              recipientUserId: null,
              title,
              message,
              type: 'MILK_PRODUCTION_ALERT',
              cowId,
              scheduledDate: new Date(),
            });

            alertsGenerated.push({
              cowId,
              cowTag,
              shift,
              currentMonthQty: currentQty,
              prevMonthQty: prevQty,
              percentChange,
            });
          }
        }
      }
    }

    return {
      targetMonth: targetMonthStr,
      previousMonth: prevMonthStr,
      alertsCount: alertsGenerated.length,
      alerts: alertsGenerated,
    };
  }

  // =========================================================================
  // 2. MILK PRODUCTION (SINGLE & BULK)
  // =========================================================================

  /**
   * Record single cow milk production entry
   */
  async recordMilkProduction(data, user) {
    const { gaushalaId, date, shift, cowId, workerId, quantity, fat, snf, remarks } = data;

    if (this.isFutureDate(date)) {
      throw new AppError('Production date cannot be a future date', 400);
    }

    // Validate Cow exists & belongs to Gaushala
    const cow = await Cow.findOne({ _id: cowId, gaushala_id: gaushalaId, isDelete: false });
    if (!cow) {
      throw new AppError('Cow not found or inactive', 404);
    }

    // Validate Worker exists & belongs to Gaushala
    const worker = await Worker.findOne({
      _id: workerId,
      gaushalaId,
      isDelete: false,
      isActive: true,
    });
    if (!worker) {
      throw new AppError('Worker not found or inactive', 404);
    }

    // Upsert or create production record to prevent duplicate entries for same cow/shift/date
    let record = await MilkProduction.findOne({
      gaushalaId,
      date,
      shift,
      cowId,
      isDeleted: false,
    });

    if (record) {
      record.workerId = workerId;
      record.quantity = quantity;
      record.fat = fat !== undefined ? fat : record.fat;
      record.snf = snf !== undefined ? snf : record.snf;
      record.remarks = remarks !== undefined ? remarks : record.remarks;
      record.addedBy = user?._id || record.addedBy;
      await record.save();
    } else {
      record = await MilkProduction.create({
        gaushalaId,
        date,
        shift,
        cowId,
        workerId,
        quantity,
        fat,
        snf,
        remarks,
        addedBy: user?._id || null,
      });
    }

    // Trigger daily variance check asynchronously
    this.checkDailyMilkAlert({ gaushalaId, cowId, shift, date, quantity }).catch((err) =>
      console.error('Failed to check daily variance alert:', err),
    );

    return record.populate(['cow', 'worker']);
  }

  /**
   * Record bulk milk production entries (multiple cows in one shift session)
   */
  async recordBulkMilkProduction(data, user) {
    const { gaushalaId, date, shift, entries } = data;

    const savedRecords = [];

    for (const entry of entries) {
      const record = await this.recordMilkProduction(
        {
          gaushalaId,
          date,
          shift,
          cowId: entry.cowId,
          workerId: entry.workerId,
          quantity: entry.quantity,
          fat: entry.fat,
          snf: entry.snf,
          remarks: entry.remarks,
        },
        user,
      );
      savedRecords.push(record);
    }

    return {
      totalRecorded: savedRecords.length,
      records: savedRecords,
    };
  }

  // =========================================================================
  // 3. DAILY MILK SUMMARY & INVENTORY
  // =========================================================================

  /**
   * Calculate complete daily milk balance sheet for a specific date
   * Morning produced, Evening produced, Distributed, Disposed, Fridge remaining
   */
  async getDailyMilkSummary(gaushalaId, date) {
    if (!gaushalaId || !mongoose.isValidObjectId(gaushalaId)) {
      throw new AppError('Valid Gaushala ID is required', 400);
    }
    if (!date) {
      throw new AppError('Date is required (YYYY-MM-DD)', 400);
    }

    const gId = new mongoose.Types.ObjectId(gaushalaId);

    // 1. Production aggregation for this date
    const prodAggregate = await MilkProduction.aggregate([
      { $match: { gaushalaId: gId, date, isDeleted: false } },
      {
        $group: {
          _id: '$shift',
          totalQuantity: { $sum: '$quantity' },
          cowCount: { $addToSet: '$cowId' },
        },
      },
    ]);

    let morningProduced = 0;
    let eveningProduced = 0;
    let morningCowsCount = 0;
    let eveningCowsCount = 0;

    prodAggregate.forEach((item) => {
      if (item._id === 'morning') {
        morningProduced = Number(item.totalQuantity.toFixed(2));
        morningCowsCount = item.cowCount.length;
      } else if (item._id === 'evening') {
        eveningProduced = Number(item.totalQuantity.toFixed(2));
        eveningCowsCount = item.cowCount.length;
      }
    });

    const totalProduced = Number((morningProduced + eveningProduced).toFixed(2));

    // 2. Distribution aggregation for this target milk date
    const distAggregate = await MilkDistribution.aggregate([
      { $match: { gaushalaId: gId, milkDate: date, isDeleted: false } },
      {
        $group: {
          _id: '$shift',
          totalDistributed: { $sum: '$quantity' },
          totalAmount: { $sum: '$totalAmount' },
          count: { $sum: 1 },
        },
      },
    ]);

    let morningDistributed = 0;
    let eveningDistributed = 0;
    let allDistributed = 0;
    let totalRevenue = 0;

    distAggregate.forEach((item) => {
      totalRevenue += item.totalAmount || 0;
      if (item._id === 'morning') {
        morningDistributed = Number(item.totalDistributed.toFixed(2));
      } else if (item._id === 'evening') {
        eveningDistributed = Number(item.totalDistributed.toFixed(2));
      } else if (item._id === 'all') {
        allDistributed = Number(item.totalDistributed.toFixed(2));
      }
    });

    const totalDistributed = Number(
      (morningDistributed + eveningDistributed + allDistributed).toFixed(2),
    );

    // 3. Disposal aggregation for this target milk date
    const disposalAggregate = await MilkDisposal.aggregate([
      { $match: { gaushalaId: gId, milkDate: date, isDeleted: false } },
      {
        $group: {
          _id: null,
          totalDisposed: { $sum: '$quantity' },
          count: { $sum: 1 },
        },
      },
    ]);

    const totalDisposed = disposalAggregate.length
      ? Number(disposalAggregate[0].totalDisposed.toFixed(2))
      : 0;

    // 4. Calculations: Available stocks & Fridge Remaining
    const morningAvailable = Math.max(0, Number((morningProduced - morningDistributed).toFixed(2)));
    const eveningAvailable = Math.max(0, Number((eveningProduced - eveningDistributed).toFixed(2)));

    // Total remaining milk stored in fridge for this date
    const remainingFridgeMilk = Math.max(
      0,
      Number((totalProduced - (totalDistributed + totalDisposed)).toFixed(2)),
    );

    return {
      date,
      gaushalaId,
      production: {
        morningProduced,
        eveningProduced,
        totalProduced,
        morningCowsCount,
        eveningCowsCount,
      },
      distribution: {
        morningDistributed,
        eveningDistributed,
        allDistributed,
        totalDistributed,
        totalRevenue: Number(totalRevenue.toFixed(2)),
      },
      disposal: {
        totalDisposed,
      },
      stockBalance: {
        morningAvailable,
        eveningAvailable,
        remainingFridgeMilk, // Bachelu dudh in cold storage/fridge
      },
    };
  }

  // =========================================================================
  // 4. MILK DISTRIBUTION (SAME DAY VS DELAYED NEXT-DAY)
  // =========================================================================

  /**
   * Record milk distribution entry
   * If entered same day: deducts strictly from shift-specific production
   * If entered delayed/next day: deducts automatically from ALL milk pool of that date
   */
  async recordMilkDistribution(data, user) {
    const { gaushalaId, milkDate, quantity, recipientType, recipientName, customerId, ratePerLiter, remarks } =
      data;

    const todayStr = this.getTodayDateString();
    const isSameDay = milkDate === todayStr;

    // Get current milk balance for the target milkDate
    const summary = await this.getDailyMilkSummary(gaushalaId, milkDate);

    let assignedShift = data.shift;
    let isDelayedEntry = false;

    if (isSameDay) {
      // SAME DAY FLOW: Must deduct from morning or evening shift directly
      if (!assignedShift || !['morning', 'evening'].includes(assignedShift)) {
        throw new AppError(
          'For same-day distribution entry, shift must be explicitly specified (morning or evening)',
          400,
        );
      }

      if (assignedShift === 'morning') {
        const available = summary.stockBalance.morningAvailable;
        if (quantity > available) {
          throw new AppError(
            `Insufficient morning milk stock for date ${milkDate}. Available: ${available}L, requested: ${quantity}L`,
            400,
          );
        }
      } else if (assignedShift === 'evening') {
        const available = summary.stockBalance.eveningAvailable;
        if (quantity > available) {
          throw new AppError(
            `Insufficient evening milk stock for date ${milkDate}. Available: ${available}L, requested: ${quantity}L`,
            400,
          );
        }
      }
    } else {
      // DELAYED / NEXT-DAY FLOW:
      // If user forgot on that date and enters later, deducts automatically from ALL milk pool
      assignedShift = 'all';
      isDelayedEntry = true;

      const availableInFridge = summary.stockBalance.remainingFridgeMilk;
      if (quantity > availableInFridge) {
        throw new AppError(
          `Insufficient total milk stock for date ${milkDate}. Available in fridge: ${availableInFridge}L, requested: ${quantity}L`,
          400,
        );
      }
    }

    const rate = Number(ratePerLiter) || 0;
    const totalAmount = Number((rate * quantity).toFixed(2));

    const distribution = await MilkDistribution.create({
      gaushalaId,
      milkDate,
      entryDate: todayStr,
      shift: assignedShift,
      recipientType: recipientType || 'customer',
      recipientName: recipientName || '',
      customerId: customerId || null,
      quantity,
      ratePerLiter: rate,
      totalAmount,
      isDelayedEntry,
      remarks: remarks || '',
      addedBy: user?._id || null,
    });

    return distribution.populate(['customer']);
  }

  // =========================================================================
  // 5. MILK DISPOSAL / SPOILAGE (BAGDELU DOODH)
  // =========================================================================

  /**
   * Record disposal of spoiled/waste milk from cold storage/fridge
   */
  async recordMilkDisposal(data, user) {
    const { gaushalaId, milkDate, disposalDate, quantity, reason, reportedBy, remarks } = data;

    const actualDisposalDate = disposalDate || this.getTodayDateString();

    // Check current remaining fridge stock for this milk date
    const summary = await this.getDailyMilkSummary(gaushalaId, milkDate);
    const availableFridge = summary.stockBalance.remainingFridgeMilk;

    if (quantity > availableFridge) {
      throw new AppError(
        `Disposal quantity (${quantity}L) cannot exceed remaining fridge milk (${availableFridge}L) for date ${milkDate}`,
        400,
      );
    }

    const disposal = await MilkDisposal.create({
      gaushalaId,
      milkDate,
      disposalDate: actualDisposalDate,
      quantity,
      reason: reason || 'spoiled',
      reportedBy: reportedBy || null,
      remarks: remarks || '',
      addedBy: user?._id || null,
    });

    return disposal.populate(['worker']);
  }

  // =========================================================================
  // 6. FRIDGE STOCK REPORT (ALL DATES WITH REMAINING MILK)
  // =========================================================================

  /**
   * Get all dates that have remaining leftover milk in the fridge
   */
  async getFridgeStock(gaushalaId) {
    if (!gaushalaId || !mongoose.isValidObjectId(gaushalaId)) {
      throw new AppError('Valid Gaushala ID is required', 400);
    }

    const gId = new mongoose.Types.ObjectId(gaushalaId);

    // Find all distinct milk dates from production
    const dates = await MilkProduction.distinct('date', { gaushalaId: gId, isDeleted: false });
    dates.sort((a, b) => b.localeCompare(a)); // Newest first

    const fridgeStockList = [];
    let totalFridgeVolume = 0;

    for (const date of dates) {
      const summary = await this.getDailyMilkSummary(gaushalaId, date);
      const remaining = summary.stockBalance.remainingFridgeMilk;

      if (remaining > 0) {
        fridgeStockList.push({
          milkDate: date,
          totalProduced: summary.production.totalProduced,
          totalDistributed: summary.distribution.totalDistributed,
          totalDisposed: summary.disposal.totalDisposed,
          remainingFridgeMilk: remaining,
        });
        totalFridgeVolume += remaining;
      }
    }

    return {
      gaushalaId,
      totalFridgeVolume: Number(totalFridgeVolume.toFixed(2)),
      datesCount: fridgeStockList.length,
      stockByDate: fridgeStockList,
    };
  }

  // =========================================================================
  // 7. LISTING & PAGINATION APIS
  // =========================================================================

  /**
   * Get production records list with filters
   */
  async getProductionList(params = {}) {
    const { gaushalaId, date, startDate, endDate, shift, cowId, workerId, page = 1, limit = 20 } =
      params;

    const filter = { gaushalaId, isDeleted: false };

    if (date) {
      filter.date = date;
    } else if (startDate || endDate) {
      filter.date = {};
      if (startDate) filter.date.$gte = startDate;
      if (endDate) filter.date.$lte = endDate;
    }

    if (shift) filter.shift = shift;
    if (cowId && mongoose.isValidObjectId(cowId)) filter.cowId = cowId;
    if (workerId && mongoose.isValidObjectId(workerId)) filter.workerId = workerId;

    const skip = (Number(page) - 1) * Number(limit);
    const [records, total] = await Promise.all([
      MilkProduction.find(filter)
        .populate('cow', 'tag_id calf_name isFemale shed_id')
        .populate('worker', 'name departmentId')
        .sort({ date: -1, createdAt: -1 })
        .skip(skip)
        .limit(Number(limit)),
      MilkProduction.countDocuments(filter),
    ]);

    return {
      records,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / Number(limit)),
      },
    };
  }

  /**
   * Get distribution records list with filters
   */
  async getDistributionList(params = {}) {
    const { gaushalaId, milkDate, startDate, endDate, shift, recipientType, page = 1, limit = 20 } =
      params;

    const filter = { gaushalaId, isDeleted: false };

    if (milkDate) {
      filter.milkDate = milkDate;
    } else if (startDate || endDate) {
      filter.milkDate = {};
      if (startDate) filter.milkDate.$gte = startDate;
      if (endDate) filter.milkDate.$lte = endDate;
    }

    if (shift) filter.shift = shift;
    if (recipientType) filter.recipientType = recipientType;

    const skip = (Number(page) - 1) * Number(limit);
    const [records, total] = await Promise.all([
      MilkDistribution.find(filter)
        .populate('customer', 'name email phone')
        .sort({ milkDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(Number(limit)),
      MilkDistribution.countDocuments(filter),
    ]);

    return {
      records,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / Number(limit)),
      },
    };
  }

  /**
   * Get disposal records list with filters
   */
  async getDisposalList(params = {}) {
    const { gaushalaId, milkDate, disposalDate, reason, page = 1, limit = 20 } = params;

    const filter = { gaushalaId, isDeleted: false };

    if (milkDate) filter.milkDate = milkDate;
    if (disposalDate) filter.disposalDate = disposalDate;
    if (reason) filter.reason = reason;

    const skip = (Number(page) - 1) * Number(limit);
    const [records, total] = await Promise.all([
      MilkDisposal.find(filter)
        .populate('worker', 'name departmentId')
        .sort({ disposalDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(Number(limit)),
      MilkDisposal.countDocuments(filter),
    ]);

    return {
      records,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / Number(limit)),
      },
    };
  }

  // =========================================================================
  // 8. MILK PRODUCTION MATRIX (DATE RANGE GRID & EXCEL EXPORT)
  // =========================================================================

  /**
   * Get date-range cow-wise milk production matrix (Morning & Evening grid)
   *
   * @param {Object} params
   * @param {string} params.gaushalaId
   * @param {string} params.startDate YYYY-MM-DD
   * @param {string} params.endDate YYYY-MM-DD
   * @param {string} [params.cowId] Optional single cow filter
   * @param {string} [params.shedId] Optional shed ID filter
   * @param {string} [params.shedNumber] Optional shed number filter
   * @param {boolean} [params.includeAllCows] Whether to include cows without records in range
   */
  async getMilkProductionMatrix(params = {}) {
    const { gaushalaId, startDate, endDate, cowId, shedId, shedNumber, includeAllCows } = params;

    if (!gaushalaId || !mongoose.isValidObjectId(gaushalaId)) {
      throw new AppError('Valid gaushalaId is required', 400);
    }

    // Resolve effective shedId if shedNumber is provided
    let effectiveShedId = shedId && mongoose.isValidObjectId(shedId) ? shedId : null;
    let shedNotFound = false;

    if (shedNumber && typeof shedNumber === 'string' && shedNumber.trim()) {
      const escapedShedNum = shedNumber.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const shedFilter = {
        gaushalaId,
        shedNumber: new RegExp(`^${escapedShedNum}$`, 'i'),
      };
      if (effectiveShedId) {
        shedFilter._id = effectiveShedId;
      }
      const matchedShed = await Shed.findOne(shedFilter).select('_id').lean();
      if (!matchedShed) {
        shedNotFound = true;
      } else {
        effectiveShedId = matchedShed._id.toString();
      }
    }

    // 1. Generate full list of calendar dates between startDate and endDate
    const [sY, sM, sD] = startDate.split('-').map(Number);
    const [eY, eM, eD] = endDate.split('-').map(Number);
    const startUTC = Date.UTC(sY, sM - 1, sD);
    const endUTC = Date.UTC(eY, eM - 1, eD);

    const dates = [];
    const columns = [];
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    let curr = new Date(startUTC);
    const end = new Date(endUTC);
    while (curr <= end) {
      const y = curr.getUTCFullYear();
      const m = String(curr.getUTCMonth() + 1).padStart(2, '0');
      const d = String(curr.getUTCDate()).padStart(2, '0');
      const dateStr = `${y}-${m}-${d}`;
      const displayDate = `${m}/${d}/${y}`; // MM/DD/YYYY e.g. 10/18/2026
      const dayName = dayNames[curr.getUTCDay()];

      dates.push(dateStr);
      columns.push({
        date: dateStr,
        displayDate,
        dayName,
        shifts: ['morning', 'evening'],
      });

      curr.setUTCDate(curr.getUTCDate() + 1);
    }

    // 2. Fetch all production records in the date range
    const prodFilter = {
      gaushalaId: new mongoose.Types.ObjectId(gaushalaId),
      date: { $gte: startDate, $lte: endDate },
      isDeleted: false,
    };

    if (cowId && mongoose.isValidObjectId(cowId)) {
      prodFilter.cowId = new mongoose.Types.ObjectId(cowId);
    }

    const prodRecords = await MilkProduction.find(prodFilter)
      .select('cowId date shift quantity fat snf remarks')
      .lean();

    // 3. Map production by cowId -> date -> shift
    const cowRecordMap = new Map();
    const recordedCowIdSet = new Set();

    for (const rec of prodRecords) {
      if (!rec.cowId) continue;
      const cId = rec.cowId.toString();
      recordedCowIdSet.add(cId);

      if (!cowRecordMap.has(cId)) {
        cowRecordMap.set(cId, {});
      }
      const cowDates = cowRecordMap.get(cId);
      if (!cowDates[rec.date]) {
        cowDates[rec.date] = { morning: null, evening: null };
      }

      const shift = (rec.shift || '').toLowerCase().trim();
      if (shift === 'morning' || shift === 'evening') {
        const currentQty = cowDates[rec.date][shift];
        cowDates[rec.date][shift] =
          (currentQty !== null ? currentQty : 0) + (Number(rec.quantity) || 0);
      }
    }

    // 4. Resolve cows to display
    let cows = [];
    if (shedNotFound) {
      cows = [];
    } else if (cowId && mongoose.isValidObjectId(cowId)) {
      const singleCowQuery = {
        _id: cowId,
        gaushala_id: gaushalaId,
        isDelete: { $ne: true },
      };
      if (effectiveShedId) {
        singleCowQuery.shed_id = effectiveShedId;
      }
      const singleCow = await Cow.findOne(singleCowQuery)
        .select('tag_id calf_name shed_id isFemale breedingStatus avatarUrl')
        .populate('shed_id', 'shedNumber')
        .lean();
      if (singleCow) cows = [singleCow];
    } else if (includeAllCows) {
      const cowQuery = {
        gaushala_id: gaushalaId,
        isDelete: { $ne: true },
      };
      if (effectiveShedId) {
        cowQuery.shed_id = effectiveShedId;
      }
      cows = await Cow.find(cowQuery)
        .select('tag_id calf_name shed_id isFemale breedingStatus avatarUrl')
        .populate('shed_id', 'shedNumber')
        .lean();
    } else {
      // Include cows that have records in this date range
      const cowQuery = {
        _id: { $in: Array.from(recordedCowIdSet).map((id) => new mongoose.Types.ObjectId(id)) },
        isDelete: { $ne: true },
      };
      if (effectiveShedId) {
        cowQuery.shed_id = effectiveShedId;
      }
      cows = await Cow.find(cowQuery)
        .select('tag_id calf_name shed_id isFemale breedingStatus avatarUrl')
        .populate('shed_id', 'shedNumber')
        .lean();

      // Ensure any cow IDs in records that may not have matched cowQuery are still preserved
      const foundIds = new Set(cows.map((c) => c._id.toString()));
      for (const cId of recordedCowIdSet) {
        if (!foundIds.has(cId) && !effectiveShedId) {
          cows.push({
            _id: cId,
            tag_id: `ID_${cId.slice(-4)}`,
            calf_name: '',
            shed_id: null,
          });
        }
      }
    }

    // Natural sort cows by tag_id (e.g. 1, 4, 10, 14, 16)
    cows.sort((a, b) => {
      const tagA = (a.tag_id || '').toString();
      const tagB = (b.tag_id || '').toString();
      return tagA.localeCompare(tagB, undefined, { numeric: true, sensitivity: 'base' });
    });

    // 5. Build rows and summary totals
    const rows = [];
    const dayWiseTotals = {};

    dates.forEach((d) => {
      dayWiseTotals[d] = { morning: 0, evening: 0, total: 0 };
    });

    let grandTotalMilk = 0;
    let grandMorningTotal = 0;
    let grandEveningTotal = 0;

    for (const cow of cows) {
      const cId = cow._id.toString();
      const cowDates = cowRecordMap.get(cId) || {};

      let cowTotal = 0;
      let cowMorningTotal = 0;
      let cowEveningTotal = 0;
      const entries = {};

      dates.forEach((d) => {
        const dayData = cowDates[d] || {};
        const morningQty =
          dayData.morning !== undefined && dayData.morning !== null
            ? Number(dayData.morning.toFixed(2))
            : null;
        const eveningQty =
          dayData.evening !== undefined && dayData.evening !== null
            ? Number(dayData.evening.toFixed(2))
            : null;

        let dayTotal = null;
        if (morningQty !== null || eveningQty !== null) {
          dayTotal = Number(((morningQty || 0) + (eveningQty || 0)).toFixed(2));
        }

        entries[d] = {
          morning: morningQty,
          evening: eveningQty,
          total: dayTotal,
        };

        if (morningQty !== null) {
          cowMorningTotal += morningQty;
          cowTotal += morningQty;
          dayWiseTotals[d].morning += morningQty;
          dayWiseTotals[d].total += morningQty;
          grandMorningTotal += morningQty;
          grandTotalMilk += morningQty;
        }
        if (eveningQty !== null) {
          cowEveningTotal += eveningQty;
          cowTotal += eveningQty;
          dayWiseTotals[d].evening += eveningQty;
          dayWiseTotals[d].total += eveningQty;
          grandEveningTotal += eveningQty;
          grandTotalMilk += eveningQty;
        }
      });

      rows.push({
        cowId: cow._id,
        tag_id: cow.tag_id || '',
        cattleId: cow.tag_id || '',
        calf_name: cow.calf_name || '',
        shed: cow.shed_id
          ? {
              _id: cow.shed_id._id || cow.shed_id,
              shedNumber: cow.shed_id.shedNumber || '',
            }
          : null,
        totalMilk: Number(cowTotal.toFixed(2)),
        morningTotal: Number(cowMorningTotal.toFixed(2)),
        eveningTotal: Number(cowEveningTotal.toFixed(2)),
        entries,
      });
    }

    // Round day totals
    for (const d of dates) {
      dayWiseTotals[d].morning = Number(dayWiseTotals[d].morning.toFixed(2));
      dayWiseTotals[d].evening = Number(dayWiseTotals[d].evening.toFixed(2));
      dayWiseTotals[d].total = Number(dayWiseTotals[d].total.toFixed(2));
    }

    return {
      startDate,
      endDate,
      totalDays: dates.length,
      dates,
      columns,
      summary: {
        totalCows: rows.length,
        totalMilk: Number(grandTotalMilk.toFixed(2)),
        morningTotal: Number(grandMorningTotal.toFixed(2)),
        eveningTotal: Number(grandEveningTotal.toFixed(2)),
        dayWiseTotals,
      },
      rows,
    };
  }

  /**
   * Export date-range milk matrix to styled Excel buffer matching the reference layout
   *
   * @param {Object} params
   * @returns {Promise<Buffer>}
   */
  async exportMilkMatrixExcel(params = {}) {
    const data = await this.getMilkProductionMatrix(params);
    const { dates, columns, rows, summary } = data;

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Ayushka Gaushala System';
    workbook.created = new Date();

    const worksheet = workbook.addWorksheet('Milk_Production', {
      views: [{ showGridLines: true }],
    });

    // Soft alternating colors matching reference sheet
    const dateColor1 = 'FFFFF2CC'; // Soft yellow / peach
    const dateColor2 = 'FFE2EFDA'; // Soft green

    const thinBorder = {
      top: { style: 'thin', color: { argb: 'FF000000' } },
      left: { style: 'thin', color: { argb: 'FF000000' } },
      bottom: { style: 'thin', color: { argb: 'FF000000' } },
      right: { style: 'thin', color: { argb: 'FF000000' } },
    };

    const headerBottomBorder = {
      top: { style: 'thin', color: { argb: 'FF000000' } },
      left: { style: 'thin', color: { argb: 'FF000000' } },
      bottom: { style: 'double', color: { argb: 'FF000000' } },
      right: { style: 'thin', color: { argb: 'FF000000' } },
    };

    // 1. Cattle I'D header (merged A1:A2)
    worksheet.mergeCells('A1:A2');
    const cellA1 = worksheet.getCell('A1');
    cellA1.value = "Cattle I'D";
    cellA1.font = { name: 'Arial', size: 12, bold: true };
    cellA1.alignment = { vertical: 'middle', horizontal: 'center' };
    cellA1.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFFFFFFF' },
    };
    cellA1.border = headerBottomBorder;
    worksheet.getCell('A2').border = headerBottomBorder;
    worksheet.getColumn(1).width = 14;

    let colIndex = 2; // Column B starts at 2
    dates.forEach((dateStr, idx) => {
      const colStart = colIndex;
      const colEnd = colIndex + 1;
      const displayDate = columns[idx]?.displayDate || dateStr;
      const bgColor = idx % 2 === 0 ? dateColor1 : dateColor2;

      // Merge date header over Morning & Evening
      worksheet.mergeCells(1, colStart, 1, colEnd);
      const dateCell = worksheet.getCell(1, colStart);
      dateCell.value = displayDate;
      dateCell.font = { name: 'Arial', size: 11, bold: true };
      dateCell.alignment = { vertical: 'middle', horizontal: 'center' };
      dateCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };
      dateCell.border = thinBorder;
      worksheet.getCell(1, colEnd).border = thinBorder;

      // Row 2: Morning
      const morningCell = worksheet.getCell(2, colStart);
      morningCell.value = 'Morning';
      morningCell.font = { name: 'Arial', size: 10, bold: true };
      morningCell.alignment = { vertical: 'middle', horizontal: 'center' };
      morningCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };
      morningCell.border = headerBottomBorder;

      // Row 2: Evening
      const eveningCell = worksheet.getCell(2, colEnd);
      eveningCell.value = 'Evening';
      eveningCell.font = { name: 'Arial', size: 10, bold: true };
      eveningCell.alignment = { vertical: 'middle', horizontal: 'center' };
      eveningCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };
      eveningCell.border = headerBottomBorder;

      worksheet.getColumn(colStart).width = 11;
      worksheet.getColumn(colEnd).width = 11;

      colIndex += 2;
    });

    // Total Column at end
    const totalCol = colIndex;
    worksheet.mergeCells(1, totalCol, 2, totalCol);
    const totalHeaderCell = worksheet.getCell(1, totalCol);
    totalHeaderCell.value = 'Total (L)';
    totalHeaderCell.font = { name: 'Arial', size: 11, bold: true };
    totalHeaderCell.alignment = { vertical: 'middle', horizontal: 'center' };
    totalHeaderCell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFEAECEE' },
    };
    totalHeaderCell.border = headerBottomBorder;
    worksheet.getCell(2, totalCol).border = headerBottomBorder;
    worksheet.getColumn(totalCol).width = 13;

    worksheet.getRow(1).height = 24;
    worksheet.getRow(2).height = 22;

    // Data rows
    let currentExcelRow = 3;
    for (const row of rows) {
      const excelRow = worksheet.getRow(currentExcelRow);
      excelRow.height = 20;

      // Col A: Cattle ID
      const idCell = excelRow.getCell(1);
      idCell.value = row.tag_id || row.cattleId;
      idCell.font = { name: 'Arial', size: 11, bold: true };
      idCell.alignment = { vertical: 'middle', horizontal: 'center' };
      idCell.border = thinBorder;

      let cCol = 2;
      dates.forEach((dateStr, idx) => {
        const entry = row.entries[dateStr] || {};
        const bgColor = idx % 2 === 0 ? dateColor1 : dateColor2;

        // Morning
        const mCell = excelRow.getCell(cCol);
        mCell.value = entry.morning !== null ? entry.morning : '';
        mCell.alignment = { vertical: 'middle', horizontal: 'center' };
        mCell.font = { name: 'Arial', size: 10 };
        mCell.border = thinBorder;
        mCell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: bgColor },
        };

        // Evening
        const eCell = excelRow.getCell(cCol + 1);
        eCell.value = entry.evening !== null ? entry.evening : '';
        eCell.alignment = { vertical: 'middle', horizontal: 'center' };
        eCell.font = { name: 'Arial', size: 10 };
        eCell.border = thinBorder;
        eCell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: bgColor },
        };

        cCol += 2;
      });

      // Total cell
      const tCell = excelRow.getCell(totalCol);
      tCell.value = row.totalMilk;
      tCell.alignment = { vertical: 'middle', horizontal: 'center' };
      tCell.font = { name: 'Arial', size: 10, bold: true };
      tCell.border = thinBorder;
      tCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFF4F6F6' },
      };

      currentExcelRow++;
    }

    // Summary Totals row at bottom
    const summaryRow = worksheet.getRow(currentExcelRow);
    summaryRow.height = 22;

    const summaryLabelCell = summaryRow.getCell(1);
    summaryLabelCell.value = 'TOTAL';
    summaryLabelCell.font = { name: 'Arial', size: 11, bold: true };
    summaryLabelCell.alignment = { vertical: 'middle', horizontal: 'center' };
    summaryLabelCell.border = thinBorder;
    summaryLabelCell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFD5D8DC' },
    };

    let sumCol = 2;
    dates.forEach((dateStr) => {
      const dayTotal = summary.dayWiseTotals[dateStr] || { morning: 0, evening: 0 };

      const mSumCell = summaryRow.getCell(sumCol);
      mSumCell.value = dayTotal.morning;
      mSumCell.font = { name: 'Arial', size: 10, bold: true };
      mSumCell.alignment = { vertical: 'middle', horizontal: 'center' };
      mSumCell.border = thinBorder;
      mSumCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFEBEDEF' },
      };

      const eSumCell = summaryRow.getCell(sumCol + 1);
      eSumCell.value = dayTotal.evening;
      eSumCell.font = { name: 'Arial', size: 10, bold: true };
      eSumCell.alignment = { vertical: 'middle', horizontal: 'center' };
      eSumCell.border = thinBorder;
      eSumCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFEBEDEF' },
      };

      sumCol += 2;
    });

    const grandTotalCell = summaryRow.getCell(totalCol);
    grandTotalCell.value = summary.totalMilk;
    grandTotalCell.font = { name: 'Arial', size: 11, bold: true };
    grandTotalCell.alignment = { vertical: 'middle', horizontal: 'center' };
    grandTotalCell.border = thinBorder;
    grandTotalCell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFD5D8DC' },
    };

    return await workbook.xlsx.writeBuffer();
  }

  // =========================================================================
  // 9. BULK MILK PRODUCTION EXCEL IMPORT & TEMPLATE GENERATION
  // =========================================================================

  /**
   * Helper: Parse date value from Excel cell (Date object, Excel serial number, or string) into YYYY-MM-DD
   */
  parseExcelDateString(rawDate) {
    // The milk matrix export writes MM/DD/YYYY headers, so slash dates are read month first
    return parseExcelDate(rawDate, { monthFirst: true });
  }

  /**
   * Generate dynamic Milk Production Excel Import Template (Cow-wise Date Matrix:
   * each cow appears once, with Morning & Evening columns per date).
   *
   * @param {Object} params
   * @param {string} [params.gaushalaId]
   * @param {Object} [params.user]
   * @param {string} [params.startDate] YYYY-MM-DD
   * @param {string} [params.endDate] YYYY-MM-DD
   * @param {string} [params.date] YYYY-MM-DD (used as endDate if startDate/endDate omitted)
   * @param {number|string} [params.days] Number of days when startDate/endDate omitted (default 7, max 31)
   * @returns {Promise<Buffer>}
   */
  async generateMilkImportTemplate(params = {}) {
    const {
      gaushalaId = null,
      user = null,
      startDate = null,
      endDate = null,
      date = null,
      days = 7,
    } = params;

    let targetGaushalaId = null;
    if (user && !isSuperAdmin(user) && user.gaushalaId) {
      targetGaushalaId = (user.gaushalaId._id || user.gaushalaId).toString();
    } else if (gaushalaId) {
      targetGaushalaId = gaushalaId.toString();
    }

    // Resolve date range for template columns
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    const today = this.getTodayDateString();
    let resolvedEnd = today;
    if (endDate && dateRegex.test(String(endDate).trim())) {
      resolvedEnd = String(endDate).trim();
    } else if (date && dateRegex.test(String(date).trim())) {
      resolvedEnd = String(date).trim();
    }

    let resolvedStart = null;
    if (startDate && dateRegex.test(String(startDate).trim())) {
      resolvedStart = String(startDate).trim();
    } else {
      const numDays = Math.min(Math.max(parseInt(days, 10) || 7, 1), 31);
      const [eY, eM, eD] = resolvedEnd.split('-').map(Number);
      const startObj = new Date(Date.UTC(eY, eM - 1, eD));
      startObj.setUTCDate(startObj.getUTCDate() - (numDays - 1));
      resolvedStart = `${startObj.getUTCFullYear()}-${String(startObj.getUTCMonth() + 1).padStart(2, '0')}-${String(startObj.getUTCDate()).padStart(2, '0')}`;
    }

    if (resolvedStart > resolvedEnd) {
      throw new AppError('startDate cannot be after endDate', 400);
    }

    const [sY, sM, sD] = resolvedStart.split('-').map(Number);
    const [eY, eM, eD] = resolvedEnd.split('-').map(Number);
    const startUTC = Date.UTC(sY, sM - 1, sD);
    const endUTC = Date.UTC(eY, eM - 1, eD);
    const diffDays = Math.floor((endUTC - startUTC) / (1000 * 60 * 60 * 24)) + 1;
    if (diffDays > 31) {
      throw new AppError('Template date range cannot exceed 31 days', 400);
    }

    const dates = [];
    const currDate = new Date(startUTC);
    const endDateObj = new Date(endUTC);
    while (currDate <= endDateObj) {
      const y = currDate.getUTCFullYear();
      const m = String(currDate.getUTCMonth() + 1).padStart(2, '0');
      const d = String(currDate.getUTCDate()).padStart(2, '0');
      dates.push(`${y}-${m}-${d}`);
      currDate.setUTCDate(currDate.getUTCDate() + 1);
    }

    const gaushalaFilter = targetGaushalaId ? { _id: targetGaushalaId } : {};
    const workerFilter = { isDelete: { $ne: true }, isActive: true };

    if (targetGaushalaId) {
      workerFilter.gaushalaId = targetGaushalaId;
    }

    const [allGaushalas, allWorkers] = await Promise.all([
      Gaushala.find(gaushalaFilter).sort({ gaushalaName: 1 }).lean(),
      Worker.find(workerFilter).select('name gaushalaId departmentId').sort({ name: 1 }).lean(),
    ]);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Ayushka Gaushala System';
    workbook.created = new Date();

    // 1. Data Entry Worksheet (Matrix layout: 1 row per cow, date-wise Morning & Evening)
    const worksheet = workbook.addWorksheet('Milk_Production_Template', {
      views: [{ state: 'frozen', xSplit: 3, ySplit: 2, showGridLines: true }],
    });

    const dateColor1 = 'FFFFF2CC'; // Soft yellow
    const dateColor2 = 'FFE2EFDA'; // Soft green

    const thinBorder = {
      top: { style: 'thin', color: { argb: 'FFD0D7DE' } },
      left: { style: 'thin', color: { argb: 'FFD0D7DE' } },
      bottom: { style: 'thin', color: { argb: 'FFD0D7DE' } },
      right: { style: 'thin', color: { argb: 'FFD0D7DE' } },
    };

    const headerBorder = {
      top: { style: 'thin', color: { argb: 'FF0D47A1' } },
      left: { style: 'thin', color: { argb: 'FF0D47A1' } },
      bottom: { style: 'medium', color: { argb: 'FF0D47A1' } },
      right: { style: 'thin', color: { argb: 'FF0D47A1' } },
    };

    // Fixed left columns (A: tag_id, B: worker, C: gaushala) merged across rows 1-2
    const fixedHeaders = [
      { col: 1, title: 'tag_id', width: 18 },
      { col: 2, title: 'worker', width: 22 },
      { col: 3, title: 'gaushala', width: 24 },
    ];

    fixedHeaders.forEach(({ col, title, width }) => {
      worksheet.mergeCells(1, col, 2, col);
      const cell = worksheet.getCell(1, col);
      cell.value = title;
      cell.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF1E88E5' },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = headerBorder;
      worksheet.getCell(2, col).border = headerBorder;
      worksheet.getColumn(col).width = width;
    });

    // Date-wise Morning & Evening columns starting from Column D (4)
    let colIdx = 4;
    dates.forEach((dateStr, idx) => {
      const colStart = colIdx;
      const colEnd = colIdx + 1;
      const bgColor = idx % 2 === 0 ? dateColor1 : dateColor2;

      worksheet.mergeCells(1, colStart, 1, colEnd);
      const dateCell = worksheet.getCell(1, colStart);
      dateCell.value = dateStr;
      dateCell.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FF1F2937' } };
      dateCell.alignment = { vertical: 'middle', horizontal: 'center' };
      dateCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };
      dateCell.border = thinBorder;
      worksheet.getCell(1, colEnd).border = thinBorder;

      const morningCell = worksheet.getCell(2, colStart);
      morningCell.value = 'Morning';
      morningCell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF1F2937' } };
      morningCell.alignment = { vertical: 'middle', horizontal: 'center' };
      morningCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };
      morningCell.border = headerBorder;

      const eveningCell = worksheet.getCell(2, colEnd);
      eveningCell.value = 'Evening';
      eveningCell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF1F2937' } };
      eveningCell.alignment = { vertical: 'middle', horizontal: 'center' };
      eveningCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };
      eveningCell.border = headerBorder;

      worksheet.getColumn(colStart).width = 12;
      worksheet.getColumn(colEnd).width = 12;
      colIdx += 2;
    });

    worksheet.getRow(1).height = 24;
    worksheet.getRow(2).height = 22;

    // 2. Reference Data Sheet (for Dropdowns)
    const refSheet = workbook.addWorksheet('Dropdown_Options', {
      views: [{ showGridLines: true }],
    });

    const workerNames = allWorkers.map((w) => w.name).filter(Boolean);
    const gaushalaNames = allGaushalas.map((g) => g.gaushalaName).filter(Boolean);

    refSheet.getCell('A1').value = 'Milking Workers';
    refSheet.getCell('B1').value = 'Gaushalas';

    workerNames.forEach((w, idx) => {
      refSheet.getCell(`A${idx + 2}`).value = w;
    });
    gaushalaNames.forEach((g, idx) => {
      refSheet.getCell(`B${idx + 2}`).value = g;
    });

    const refHeader = refSheet.getRow(1);
    refHeader.height = 24;
    refHeader.eachCell((cell) => {
      cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF455A64' },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });

    const workerRange = workerNames.length > 0 ? `Dropdown_Options!$A$2:$A$${workerNames.length + 1}` : null;
    const gaushalaRange = gaushalaNames.length > 0 ? `Dropdown_Options!$B$2:$B$${gaushalaNames.length + 1}` : null;
    const defaultGaushalaName = allGaushalas.length === 1 ? allGaushalas[0].gaushalaName : '';
    const defaultWorkerName = allWorkers.length === 1 ? allWorkers[0].name : '';

    // Style empty data entry rows (3 to 52) for manual tag_id entry
    for (let r = 3; r <= 52; r++) {
      const excelRow = worksheet.getRow(r);
      excelRow.height = 20;

      const cCell = excelRow.getCell(1);
      cCell.value = '';
      cCell.font = { name: 'Arial', size: 10, bold: true };
      cCell.alignment = { vertical: 'middle', horizontal: 'center' };
      cCell.border = thinBorder;

      const wCell = excelRow.getCell(2);
      wCell.value = defaultWorkerName;
      wCell.font = { name: 'Arial', size: 10 };
      wCell.alignment = { vertical: 'middle', horizontal: 'center' };
      wCell.border = thinBorder;

      const gCell = excelRow.getCell(3);
      gCell.value = defaultGaushalaName;
      gCell.font = { name: 'Arial', size: 10 };
      gCell.alignment = { vertical: 'middle', horizontal: 'center' };
      gCell.border = thinBorder;

      let dCol = 4;
      dates.forEach((_, idx) => {
        const bgColor = idx % 2 === 0 ? dateColor1 : dateColor2;
        [dCol, dCol + 1].forEach((c) => {
          const qCell = excelRow.getCell(c);
          qCell.value = '';
          qCell.font = { name: 'Arial', size: 10 };
          qCell.alignment = { vertical: 'middle', horizontal: 'center' };
          qCell.border = thinBorder;
          qCell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: bgColor },
          };
        });
        dCol += 2;
      });
    }

    // Set Data Validations on rows 3 to 500 (no dropdown on Col A: tag_id is entered manually)
    for (let r = 3; r <= 500; r++) {
      if (workerRange) {
        worksheet.getCell(`B${r}`).dataValidation = {
          type: 'list',
          allowBlank: true,
          formulae: [workerRange],
          showErrorMessage: true,
          errorTitle: 'Invalid Worker',
          error: 'Please select a valid Milking Worker from the list.',
        };
      }

      if (gaushalaRange) {
        worksheet.getCell(`C${r}`).dataValidation = {
          type: 'list',
          allowBlank: true,
          formulae: [gaushalaRange],
          showErrorMessage: true,
          errorTitle: 'Invalid Gaushala',
          error: 'Please select a valid Gaushala from the list.',
        };
      }
    }

    return await workbook.xlsx.writeBuffer();
  }

  /**
   * Bulk import milk production records from an uploaded Excel or CSV file.
   * Supports both:
   * 1. Cow-wise Date Matrix format (Row 1: Dates, Row 2: Morning / Evening, 1 row per cow)
   * 2. Legacy flat row-per-shift format (cow_name, date, shift, worker, quantity, ...)
   *
   * @param {Object} params
   * @param {Buffer} params.fileBuffer
   * @param {string} params.addedBy User ID
   * @param {string} [params.defaultGaushalaId]
   * @param {string} [params.defaultWorkerId]
   * @param {Object} [params.user] Authenticated user object
   * @returns {Promise<Object>}
   */
  async importMilkProductionFromExcel(params = {}) {
    const {
      fileBuffer,
      addedBy,
      defaultGaushalaId = null,
      defaultWorkerId = null,
      user = null,
    } = params;

    if (!fileBuffer || !Buffer.isBuffer(fileBuffer)) {
      throw new AppError('A valid Excel file buffer is required', 400);
    }

    let workbook;
    try {
      workbook = readWorkbook(fileBuffer);
    } catch (err) {
      throw new AppError('Failed to parse Excel file. Please ensure it is a valid .xlsx or .xls file.', 400);
    }

    const sheetName = workbook.SheetNames[0];
    if (!sheetName) {
      throw new AppError('The Excel file does not contain any sheets', 400);
    }

    const sheet = workbook.Sheets[sheetName];
    const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

    // Detect Matrix Format: Row 2 (grid[1]) contains 'morning' or 'evening' sub-headers
    const row1 = Array.isArray(grid[0]) ? grid[0] : [];
    const row2 = Array.isArray(grid[1]) ? grid[1] : [];
    // The flat format also has morning/evening in row 2, but under a 'shift' column
    const isFlatFormat = row1.some((cell) => String(cell || '').trim().toLowerCase() === 'shift');
    const isMatrixFormat =
      !isFlatFormat &&
      row2.some((cell) => {
        const val = String(cell || '').trim().toLowerCase();
        return val === 'morning' || val === 'evening';
      });

    // Preload DB collections
    const [allGaushalas, allCows, allWorkers] = await Promise.all([
      Gaushala.find().lean(),
      Cow.find({ isDelete: { $ne: true } }).select('tag_id calf_name gaushala_id').lean(),
      Worker.find({ isDelete: { $ne: true }, isActive: true }).select('name gaushalaId').lean(),
    ]);

    const imported = [];
    const errors = [];

    if (isMatrixFormat) {
      const maxCols = Math.max(row1.length, row2.length);
      let cowCol = -1;
      let workerCol = -1;
      let gaushalaCol = -1;
      const dateShiftCols = [];
      let lastDateStr = '';

      for (let c = 0; c < maxCols; c++) {
        const h1 = String(row1[c] || '').trim();
        const h1Lower = h1.toLowerCase();
        const h2Lower = String(row2[c] || '').trim().toLowerCase();

        if (
          ['cattle id', "cattle i'd", 'cow_id', 'cow id', 'tag_id', 'tag id', 'cow_name', 'cow name', 'cow'].includes(
            h1Lower,
          )
        ) {
          cowCol = c;
          continue;
        }
        if (['worker', 'worker_name', 'worker name'].includes(h1Lower)) {
          workerCol = c;
          continue;
        }
        if (['gaushala', 'gaushala_name', 'gaushala name'].includes(h1Lower)) {
          gaushalaCol = c;
          continue;
        }

        const parsedHeaderDate = this.parseExcelDateString(row1[c]);
        if (parsedHeaderDate) {
          lastDateStr = parsedHeaderDate;
        }

        if (h2Lower === 'morning' || h2Lower === 'evening') {
          const effectiveDate = parsedHeaderDate || lastDateStr;
          if (effectiveDate) {
            dateShiftCols.push({ colIdx: c, date: effectiveDate, shift: h2Lower });
          }
        }
      }

      if (cowCol === -1) cowCol = 0;

      if (dateShiftCols.length === 0) {
        throw new AppError(
          'No valid date and Morning/Evening columns found in the uploaded matrix sheet',
          400,
        );
      }

      const dataRows = grid.slice(2);
      const nonBlankDataRows = dataRows.filter(
        (r) => Array.isArray(r) && r.some((v) => v !== '' && v !== null && v !== undefined && String(v).trim() !== ''),
      );

      if (nonBlankDataRows.length === 0) {
        throw new AppError('No data found in uploaded Excel file', 400);
      }

      let processedRows = 0;
      for (let i = 0; i < dataRows.length; i++) {
        const rowNumber = i + 3; // Excel row index (1-based, data starts at row 3)
        const row = dataRows[i];
        if (
          !Array.isArray(row) ||
          !row.some((v) => v !== '' && v !== null && v !== undefined && String(v).trim() !== '')
        ) {
          continue;
        }

        const rawCow = String(row[cowCol] || '').trim();
        if (!rawCow) {
          // Only report error if there is milk data in this row
          const hasMilkEntries = dateShiftCols.some(
            ({ colIdx }) => row[colIdx] !== '' && row[colIdx] !== null && row[colIdx] !== undefined && String(row[colIdx]).trim() !== '',
          );
          if (hasMilkEntries) {
            errors.push({ row: rowNumber, cow_name: 'N/A', error: 'Cattle ID is required' });
          }
          continue;
        }

        const cowUpper = rawCow.toUpperCase();
        if (cowUpper === 'SAMPLE' || cowUpper.startsWith('SAMPLE_') || cowUpper === 'TOTAL') {
          continue;
        }

        // Skip rows that have no milk quantity filled for any date/shift
        const filledCells = dateShiftCols.filter(({ colIdx }) => {
          const val = row[colIdx];
          return val !== '' && val !== null && val !== undefined && String(val).trim() !== '';
        });
        if (filledCells.length === 0) {
          continue;
        }

        processedRows++;

        // Resolve Gaushala first so tag_id matching is scoped to the right gaushala
        let targetGaushalaId = defaultGaushalaId;
        const rawGaushala = gaushalaCol !== -1 ? String(row[gaushalaCol] || '').trim() : '';
        if (rawGaushala) {
          const matchedG = allGaushalas.find(
            (g) =>
              g._id.toString() === rawGaushala ||
              g.gaushalaName.toLowerCase() === rawGaushala.toLowerCase() ||
              g.gaushalaName.toLowerCase().replace(/[^a-zA-Z0-9_]/g, '_') ===
                rawGaushala.toLowerCase().replace(/[^a-zA-Z0-9_]/g, '_'),
          );
          if (matchedG) targetGaushalaId = matchedG._id.toString();
        }
        if (!targetGaushalaId && user && !isSuperAdmin(user) && user.gaushalaId) {
          targetGaushalaId = (user.gaushalaId._id || user.gaushalaId).toString();
        }

        // Match Cow primarily by tag_id (scoped to targetGaushalaId if known)
        const cowPool = targetGaushalaId
          ? allCows.filter((c) => c.gaushala_id?.toString() === targetGaushalaId)
          : allCows;

        const matchedCow =
          cowPool.find((c) => c.tag_id && c.tag_id.toString().trim().toUpperCase() === cowUpper) ||
          cowPool.find((c) => c.calf_name && c.calf_name.toLowerCase().trim() === rawCow.toLowerCase()) ||
          cowPool.find((c) => c._id.toString() === rawCow);

        if (!matchedCow) {
          errors.push({ row: rowNumber, cow_name: rawCow, error: `Cow with tag_id '${rawCow}' not found in database` });
          continue;
        }

        if (!targetGaushalaId && matchedCow.gaushala_id) {
          targetGaushalaId = matchedCow.gaushala_id.toString();
        }
        if (!targetGaushalaId) {
          errors.push({ row: rowNumber, cow_name: rawCow, error: 'Gaushala is required' });
          continue;
        }

        // Role check for gaushala
        if (user && !isSuperAdmin(user) && user.gaushalaId) {
          const userGaushalaStr = (user.gaushalaId._id || user.gaushalaId).toString();
          if (targetGaushalaId !== userGaushalaStr) {
            const roleLabel = isAdmin(user) ? 'Admin' : 'User';
            errors.push({
              row: rowNumber,
              cow_name: rawCow,
              error: `Access denied: ${roleLabel} can only import milk records for their assigned gaushala`,
            });
            continue;
          }
        }

        // Resolve Worker (from Excel row -> defaultWorkerId -> single active worker of gaushala)
        const rawWorker = workerCol !== -1 ? String(row[workerCol] || '').trim() : '';
        let matchedWorker = null;
        if (rawWorker) {
          matchedWorker = allWorkers.find(
            (w) =>
              w.gaushalaId?.toString() === targetGaushalaId &&
              (w._id.toString() === rawWorker ||
                w.name.toLowerCase().trim() === rawWorker.toLowerCase().trim()),
          );
          if (!matchedWorker) {
            errors.push({
              row: rowNumber,
              cow_name: rawCow,
              error: `Worker '${rawWorker}' not found or inactive in database`,
            });
            continue;
          }
        } else if (defaultWorkerId) {
          const defW = String(defaultWorkerId).trim();
          matchedWorker = allWorkers.find(
            (w) =>
              w.gaushalaId?.toString() === targetGaushalaId &&
              (w._id.toString() === defW ||
                w.name.toLowerCase().trim() === defW.toLowerCase().trim()),
          );
          if (!matchedWorker) {
            errors.push({
              row: rowNumber,
              cow_name: rawCow,
              error: `Default worker '${defW}' not found or inactive in database`,
            });
            continue;
          }
        } else {
          const gWorkers = allWorkers.filter(
            (w) => w.gaushalaId && w.gaushalaId.toString() === targetGaushalaId,
          );
          if (gWorkers.length === 1) {
            matchedWorker = gWorkers[0];
          }
        }

        if (!matchedWorker) {
          errors.push({
            row: rowNumber,
            cow_name: rawCow,
            error: 'Worker is required (select in worker column or pass workerId)',
          });
          continue;
        }

        // Process each filled date/shift cell for this cow
        for (const { colIdx, date: dateStr, shift } of filledCells) {
          const rawQty = row[colIdx];
          const quantity = Number(rawQty);
          if (isNaN(quantity) || quantity <= 0) {
            errors.push({
              row: rowNumber,
              cow_name: rawCow,
              date: dateStr,
              shift,
              error: `Milk quantity must be a valid number greater than 0 (${dateStr} ${shift})`,
            });
            continue;
          }

          if (this.isFutureDate(dateStr)) {
            errors.push({
              row: rowNumber,
              cow_name: rawCow,
              date: dateStr,
              shift,
              error: `Production date (${dateStr}) cannot be a future date`,
            });
            continue;
          }

          try {
            const record = await this.recordMilkProduction(
              {
                gaushalaId: targetGaushalaId,
                date: dateStr,
                shift,
                cowId: matchedCow._id,
                workerId: matchedWorker._id,
                quantity,
              },
              user || { _id: addedBy },
            );

            imported.push({
              row: rowNumber,
              cow_name: matchedCow.calf_name || matchedCow.tag_id,
              tag_id: matchedCow.tag_id,
              date: dateStr,
              shift,
              quantity,
              recordId: record._id,
            });
          } catch (err) {
            errors.push({
              row: rowNumber,
              cow_name: rawCow,
              date: dateStr,
              shift,
              error: err.message || 'Failed to record milk production',
            });
          }
        }
      }

      return {
        format: 'matrix',
        totalRows: processedRows,
        importedCount: imported.length,
        failedCount: errors.length,
        imported,
        errors,
      };
    }

    // Legacy flat row-per-shift format
    const rawRows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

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
      throw new AppError('No data found in uploaded Excel file', 400);
    }

    for (let i = 0; i < rows.length; i++) {
      const rowNumber = i + 2;
      const row = rows[i];

      // 1. cow_name / tag_id
      const rawCow = String(
        row.cow_name ||
        row['cow_name'] ||
        row['Cow Name'] ||
        row['cow'] ||
        row['Cow'] ||
        row.tag_id ||
        row['Tag ID'] ||
        row['tag'] ||
        row['Cattle ID'] ||
        ''
      ).trim();

      if (!rawCow) {
        errors.push({ row: rowNumber, cow_name: 'N/A', error: 'Cow Name / Tag ID is required' });
        continue;
      }

      // Skip sample placeholder if user left it in
      const cowUpper = rawCow.toUpperCase();
      if (cowUpper === 'SAMPLE' || cowUpper.startsWith('SAMPLE_')) {
        continue;
      }

      // Resolve Gaushala first so cow matching is scoped to it
      let targetGaushalaId = defaultGaushalaId;
      const rawGaushala = String(
        row.gaushala || row.gaushalaName || row['Gaushala'] || row['gaushala'] || ''
      ).trim();

      if (rawGaushala) {
        const matchedG = allGaushalas.find(
          (g) =>
            g._id.toString() === rawGaushala ||
            g.gaushalaName.toLowerCase() === rawGaushala.toLowerCase() ||
            g.gaushalaName.toLowerCase().replace(/[^a-zA-Z0-9_]/g, '_') ===
              rawGaushala.toLowerCase().replace(/[^a-zA-Z0-9_]/g, '_')
        );
        if (matchedG) targetGaushalaId = matchedG._id.toString();
      }

      const cowPool = targetGaushalaId
        ? allCows.filter((c) => c.gaushala_id?.toString() === targetGaushalaId)
        : allCows;

      // Match Cow:
      // 1. By calf_name (case-insensitive)
      // 2. By tag_id (case-insensitive)
      // 3. By _id
      const matchedCow = cowPool.find(
        (c) =>
          (c.calf_name && c.calf_name.toLowerCase().trim() === rawCow.toLowerCase()) ||
          (c.tag_id && c.tag_id.toString().trim().toUpperCase() === cowUpper) ||
          c._id.toString() === rawCow
      );

      if (!matchedCow) {
        errors.push({ row: rowNumber, cow_name: rawCow, error: `Cow '${rawCow}' not found in database` });
        continue;
      }

      if (!targetGaushalaId && matchedCow.gaushala_id) {
        targetGaushalaId = matchedCow.gaushala_id.toString();
      }

      if (!targetGaushalaId) {
        errors.push({ row: rowNumber, cow_name: rawCow, error: 'Gaushala is required' });
        continue;
      }

      // Role check for gaushala
      if (user && !isSuperAdmin(user) && user.gaushalaId) {
        const userGaushalaStr = (user.gaushalaId._id || user.gaushalaId).toString();
        if (targetGaushalaId !== userGaushalaStr) {
          const roleLabel = isAdmin(user) ? 'Admin' : 'User';
          errors.push({
            row: rowNumber,
            cow_name: rawCow,
            error: `Access denied: ${roleLabel} can only import milk records for their assigned gaushala`,
          });
          continue;
        }
      }

      // 3. Date
      const rawDate = row.date ?? row['Date'] ?? row['Production Date'] ?? row['production_date'] ?? '';
      const dateStr = this.parseExcelDateString(rawDate);

      if (!dateStr) {
        errors.push({
          row: rowNumber,
          cow_name: rawCow,
          error: 'Valid production date (YYYY-MM-DD) is required',
        });
        continue;
      }

      if (this.isFutureDate(dateStr)) {
        errors.push({
          row: rowNumber,
          cow_name: rawCow,
          error: 'Production date cannot be a future date',
        });
        continue;
      }

      // 4. Shift
      const shift = String(row.shift || row['Shift'] || '').toLowerCase().trim();
      if (!['morning', 'evening'].includes(shift)) {
        errors.push({
          row: rowNumber,
          cow_name: rawCow,
          error: "Shift must be either 'morning' or 'evening'",
        });
        continue;
      }

      // 5. Worker
      const rawWorker = String(
        row.worker || row.worker_name || row['Worker'] || row['Worker Name'] || ''
      ).trim();

      if (!rawWorker) {
        errors.push({ row: rowNumber, cow_name: rawCow, error: 'Worker is required' });
        continue;
      }

      const matchedWorker = allWorkers.find(
        (w) =>
          w.gaushalaId?.toString() === targetGaushalaId &&
          (w._id.toString() === rawWorker ||
            w.name.toLowerCase().trim() === rawWorker.toLowerCase().trim()),
      );

      if (!matchedWorker) {
        errors.push({
          row: rowNumber,
          cow_name: rawCow,
          error: `Worker '${rawWorker}' not found or inactive in database`,
        });
        continue;
      }

      // 6. Quantity
      const rawQty = row.quantity ?? row['Quantity'] ?? row['Quantity (L)'] ?? row['milk'] ?? '';
      const quantity = Number(rawQty);
      if (isNaN(quantity) || quantity <= 0) {
        errors.push({
          row: rowNumber,
          cow_name: rawCow,
          error: 'Milk quantity must be a valid number greater than 0',
        });
        continue;
      }

      // 7. Fat & SNF & Remarks
      // Blank cells stay undefined so a re-import keeps the values already saved
      const optionalNumber = (value) =>
        value !== undefined && String(value).trim() !== '' ? Number(value) || 0 : undefined;
      const fat = optionalNumber(row.fat);
      const snf = optionalNumber(row.snf);
      const remarks = String(row.remarks || row['Remarks'] || '').trim() || undefined;

      // Record production entry
      try {
        const record = await this.recordMilkProduction(
          {
            gaushalaId: targetGaushalaId,
            date: dateStr,
            shift,
            cowId: matchedCow._id,
            workerId: matchedWorker._id,
            quantity,
            fat,
            snf,
            remarks,
          },
          user || { _id: addedBy },
        );

        imported.push({
          row: rowNumber,
          cow_name: matchedCow.calf_name || matchedCow.tag_id,
          tag_id: matchedCow.tag_id,
          date: dateStr,
          shift,
          quantity,
          recordId: record._id,
        });
      } catch (err) {
        errors.push({
          row: rowNumber,
          cow_name: rawCow,
          error: err.message || 'Failed to record milk production',
        });
      }
    }

    return {
      totalRows: rows.length,
      importedCount: imported.length,
      failedCount: errors.length,
      imported,
      errors,
    };
  }
}

module.exports = new MilkService();
