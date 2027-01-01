const express = require('express');
const router = express.Router();
const { requireAuth, requireModule } = require('../middleware/auth');
const { query, withTransaction } = require('../config/database');
const { sendError } = require('../utils/safeError');

function clientError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

// ---------------------------------------------------------------------------
// Pre-Form One permanent delete support.
// Tables that reference preform_one_students(id). preform_one_scores is the
// only one declared without ON DELETE CASCADE, so it must be cleaned up
// explicitly; the rest are deleted defensively in case the live schema lacks
// the cascade.
// ---------------------------------------------------------------------------
const PRE_FORM_ONE_CHILD_TABLES = [
  'preform_one_scores',
  'preform_one_interview_scores',
  'preform_one_continuing_scores',
  'preform_one_interview_results',
  'preform_one_continuing_results',
  'preform_one_comments',
  'preform_one_tabia_mwenendo',
];

// ---------------------------------------------------------------------------
// Pre-Form One year access for non-admin users.
// Mirrors the frontend AuthContext.getAllowedPreFormOneModuleYears():
// restricts to permissions.preformone_module_years, falling back to years
// derived from preformone_score_subjects allocations. null = unrestricted.
// ---------------------------------------------------------------------------

// Express middleware: reject a non-admin user who lacks access to the requested year.
function requirePreFormOneYear(req, res, next) {
  const { year } = req.params;
  if (year === undefined) return next();
  if (!userHasPreFormOneYearAccess(req.user, year)) {
    return res.status(403).json({
      message: NO_YEAR_ACCESS_MESSAGE,
    });
  }
  return next();
}

// ---------------------------------------------------------------------------
// Schema bridge: detect whether the legacy `adm_no` column still exists so
// INSERTs work before AND after migration 1779960000000 runs on production.
// ---------------------------------------------------------------------------
let _admNoCheckDone = false;
let _admNoExists = false;

async function admNoExists(client) {
  if (!_admNoCheckDone) {
    try {
      const r = await client.query(
        "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='preform_one_students' AND column_name='adm_no') AS exists"
      );
      _admNoExists = !!r.rows[0]?.exists;
    } catch {
      _admNoExists = false;
    }
    _admNoCheckDone = true;
  }
  return _admNoExists;
}

function singleInsertParts(hasAdmNo) {
  if (hasAdmNo) {
    return {
      cols: '(admission_number, adm_no, serial_number, first_name, middle_name, surname, sex, parish, year)',
      placeholders: '($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    };
  }
  return {
    cols: '(admission_number, serial_number, first_name, middle_name, surname, sex, parish, year)',
    placeholders: '($1, $2, $3, $4, $5, $6, $7, $8)',
  };
}

// ---------------------------------------------------------------------------
// CSV bulk-registration helpers.
//
// CSV uploads are idempotent: a student who is already registered is matched by
// admission_number (when the CSV carries one) or by S/N (serial_number) and is
// UPDATED in place. The existing admission_number is never regenerated, so
// re-uploading a corrected CSV can never create a duplicate student.
// ---------------------------------------------------------------------------

function csvText(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function serialKey(value) {
  return csvText(value).toUpperCase();
}

function normalizeSex(value) {
  const v = csvText(value).toLowerCase();
  if (v === 'male' || v === 'm') return 'Male';
  if (v === 'female' || v === 'f') return 'Female';
  return '';
}

function generateAdmissionNumber(serialNumber, usedNumbers) {
  const prefix = '789ABC';
  const serial = csvText(serialNumber).replace(/\s+/g, '') || 'SN';
  let candidate;
  let attempts = 0;
  do {
    candidate = `${prefix}${serial}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    attempts += 1;
  } while (usedNumbers.has(candidate) && attempts < 50);
  usedNumbers.add(candidate);
  return candidate;
}

function buildSerialYearIndex(rows) {
  const index = new Map();
  for (const row of rows) {
    const key = `${serialKey(row.serial_number)}::${row.year}`;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(row);
  }
  return index;
}

function pickExisting(rows) {
  if (!rows || rows.length === 0) return null;
  return [...rows].sort((a, b) => Number(a.id) - Number(b.id))[0];
}

function findExistingStudent(row, indexes) {
  // 1. An explicit admission number is the strongest identifier.
  if (row.admission_number) {
    const byAdmission = indexes.byAdmission.get(row.admission_number);
    if (byAdmission) return { student: byAdmission, ambiguous: false };
  }

  // 2. Same S/N in the same year.
  const sameYear = indexes.bySerialYear.get(`${serialKey(row.serial_number)}::${row.year}`);
  const sameYearStudent = pickExisting(sameYear);
  if (sameYearStudent) return { student: sameYearStudent, ambiguous: false };

  // 3. Same S/N in another year (year changed in the uploaded CSV). Only use
  //    this when the S/N unambiguously identifies one student, otherwise we
  //    could overwrite a different intake's record.
  const allYears = indexes.bySerial.get(serialKey(row.serial_number)) || [];
  if (allYears.length === 1) return { student: allYears[0], ambiguous: false };
  if (allYears.length > 1) return { student: null, ambiguous: true };

  return { student: null, ambiguous: false };
}

const { saveUserActivity } = require('../utils/activityLogger');
const {
  buildInterviewResultsPdfData,
  buildContinuingResultsPdfData,
  buildParishResultsData,
  generateInterviewResultsPdfHtml,
  generateContinuingResultsPdfHtml,
  generateParishResultsPdfHtml,
  resolveSchoolLogoForPdf,
  renderHtmlToPdfBuffer,
} = require('../utils/preFormOneInterviewResultsPdf');
const { calculateAndSavePreFormOneResults } = require('../utils/preFormOneResultsCalculate');
const { calculateGrade, getRemarks, validateScore } = require('../utils/preFormOneGrading');
const {
  calculateOLevelGrade,
  getOLevelRemarks,
  O_LEVEL_C_LOW_THRESHOLD,
} = require('../utils/oLevelGrading');
const {
  NO_YEAR_ACCESS_MESSAGE,
  NOT_ALLOCATED_MESSAGE,
  getPreFormOneModuleYears,
  userHasPreFormOneYearAccess,
  isUserAllocatedToPreFormOneSubject,
} = require('../utils/preFormOneAccess');
const { generateIndividualInterviewPDF } = require('../utils/individualInterviewPdfGenerator');
const { buildIndividualInterviewReportHtml } = require('../utils/individualInterviewPdfGenerator');
const { resolveAuthoritySignatureDataUri, resolveSchoolStampDataUri } = require('../utils/authoritySignature');
const {
  buildPreFormOneContinuingReportData,
  buildPreFormOneContinuingBulkReportData,
} = require('../utils/preFormOneContinuingReportData');
const {
  generatePreFormOneContinuingReportHtml,
  buildPreFormOneContinuingBulkHtml,
} = require('../utils/preFormOneContinuingReportHtml');

/** Shared Puppeteer margins/options for the Pre-Form One continuing report cards (A4 portrait). */
const CONTINUING_REPORT_PDF_OPTIONS = {
  landscape: false,
  margin: { top: '5mm', right: '2.5mm', bottom: '5mm', left: '2.5mm' },
};

/**
 * Pre-Form One Routes
 * Handles all Pre-Form One student management operations
 */

// Get all Pre-Form One students for a specific year
router.get('/:year', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    // Validate year parameter
    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const result = await query(
      'SELECT * FROM preform_one_students WHERE year = $1 ORDER BY first_name ASC, middle_name ASC NULLS LAST, surname ASC',
      [year]
    );

    res.json({
      success: true,
      data: result.rows,
      count: result.rowCount
    });
  } catch (error) {
    console.error('Error fetching Pre-Form One students:', error);
    sendError(res, error, 500);
  }
});

// Create a new Pre-Form One student
router.post('/', requireAuth, async (req, res) => {

  try {
    const result = await withTransaction(async (client) => {
      try {
        const {
          admission_number,
          serial_number,
          first_name,
          middle_name,
          surname,
          sex,
          parish
        } = req.body;
        // Validate required fields
        if (!admission_number || !serial_number || !first_name || !surname || !sex) {
          return { success: false, message: 'Missing required fields: admission number, serial number, first name, surname, and sex' };
        }
        // Validate sex value
        if (!['Male', 'Female'].includes(sex)) {
          return { success: false, message: 'Sex must be either Male or Female' };
        }
        // Get current year or use provided year
        const studentYear = req.body.year || new Date().getFullYear();
        const hasAdm = await admNoExists(client);
        const parts = singleInsertParts(hasAdm);
        const insertQuery = `INSERT INTO preform_one_students ${parts.cols} VALUES ${parts.placeholders} RETURNING *`;
        const insertValues = hasAdm
          ? [admission_number, admission_number, serial_number, first_name, middle_name, surname, sex, parish, studentYear]
          : [admission_number, serial_number, first_name, middle_name, surname, sex, parish, studentYear];
        const result = await client.query(insertQuery, insertValues);
        return { success: true, data: result.rows[0] };
      } catch (error) {
        console.error('Error creating Pre-Form One student:', error);

        // Handle specific database errors
        if (error.code === '23505') {
          if (error.constraint === 'preform_one_students_admission_number_key') {
            return { success: false, message: 'Admission number already exists. Please try again with a different serial number.' };
          }

          return { success: false, message: 'Duplicate data detected. Please check your input and try again.' };
        }

        throw error;
      }
    });
    res.json(result);
  } catch (error) {
    sendError(res, error, 500);
  }
});

// Create or update multiple Pre-Form One students (bulk CSV registration)
//
// Re-uploading a CSV never creates a second admission number for a student who
// already exists. Existing students are matched by admission_number or S/N and
// their details are corrected in place (name, sex, parish, year). Only genuinely
// new students get a new admission number.
router.post('/bulk', requireAuth, async (req, res) => {

  try {
    const result = await withTransaction(async (client) => {
      try {
        const { students } = req.body;
        if (!students || !Array.isArray(students) || students.length === 0) {
          return { success: false, message: 'Invalid students data' };
        }

        const fallbackYear = Number.parseInt(req.body.year, 10) || new Date().getFullYear();
        const hasAdm = await admNoExists(client);

        // Normalise every CSV row first. Fields that were not present in the
        // CSV stay `undefined` so an update does not blank existing data.
        const rows = students.map((student, index) => {
          const rawYear = student?.year;
          const parsedYear = Number.parseInt(rawYear, 10);
          const hasExplicitYear = rawYear !== undefined && rawYear !== null && csvText(rawYear) !== '' && Number.isFinite(parsedYear);
          return {
            index,
            admission_number: csvText(student?.admission_number),
            serial_number: csvText(student?.serial_number),
            first_name: csvText(student?.first_name),
            middle_name: student?.middle_name === undefined ? undefined : csvText(student.middle_name),
            surname: csvText(student?.surname),
            sex: normalizeSex(student?.sex),
            parish: student?.parish === undefined ? undefined : csvText(student.parish),
            year: hasExplicitYear ? parsedYear : fallbackYear,
            hasExplicitYear,
          };
        });

        // Load every potentially matching student in one query: same year, an
        // explicit admission number, or the same S/N (any year).
        const years = [...new Set(rows.map((r) => r.year).filter((y) => Number.isFinite(y)))];
        const admissionNumbers = [...new Set(rows.map((r) => r.admission_number).filter(Boolean))];
        const serials = [...new Set(rows.map((r) => r.serial_number).filter(Boolean).map((s) => s.toUpperCase()))];

        const conditions = [];
        const params = [];
        if (years.length > 0) {
          params.push(years);
          conditions.push(`year = ANY($${params.length}::int[])`);
        }
        if (admissionNumbers.length > 0) {
          params.push(admissionNumbers);
          conditions.push(`admission_number = ANY($${params.length}::text[])`);
        }
        if (serials.length > 0) {
          params.push(serials);
          conditions.push(`UPPER(TRIM(serial_number)) = ANY($${params.length}::text[])`);
        }

        const existingRows = conditions.length > 0
          ? (await client.query(
            `SELECT * FROM preform_one_students WHERE ${conditions.join(' OR ')}`,
            params
          )).rows
          : [];

        const indexes = {
          byAdmission: new Map(),
          bySerial: new Map(),
          bySerialYear: buildSerialYearIndex(existingRows),
        };
        for (const student of existingRows) {
          if (student.admission_number && !indexes.byAdmission.has(student.admission_number)) {
            indexes.byAdmission.set(student.admission_number, student);
          }
          const key = serialKey(student.serial_number);
          if (!indexes.bySerial.has(key)) indexes.bySerial.set(key, []);
          indexes.bySerial.get(key).push(student);
        }

        const usedNumbers = new Set(existingRows.map((s) => s.admission_number).filter(Boolean));
        const savedById = new Map();
        const insertedIds = new Set();
        const updatedIds = new Set();
        const errors = [];
        const changes = [];

        const rememberStudent = (studentRow) => {
          savedById.set(studentRow.id, studentRow);
          indexes.byAdmission.set(studentRow.admission_number, studentRow);

          const serial = serialKey(studentRow.serial_number);
          const yearKey = `${serial}::${studentRow.year}`;
          if (!indexes.bySerial.has(serial)) indexes.bySerial.set(serial, []);
          const serialList = indexes.bySerial.get(serial);
          const existingIdx = serialList.findIndex((s) => s.id === studentRow.id);
          if (existingIdx === -1) serialList.push(studentRow);
          else serialList[existingIdx] = studentRow;

          if (!indexes.bySerialYear.has(yearKey)) indexes.bySerialYear.set(yearKey, []);
          const yearList = indexes.bySerialYear.get(yearKey);
          const yearIdx = yearList.findIndex((s) => s.id === studentRow.id);
          if (yearIdx === -1) yearList.push(studentRow);
          else yearList[yearIdx] = studentRow;
        };

        for (const row of rows) {
          const csvRowNumber = row.index + 2; // +1 header, +1 for 1-based rows

          if (!row.serial_number) {
            errors.push({ row: csvRowNumber, message: 'S/N is required' });
            continue;
          }
          if (!row.first_name || !row.surname) {
            errors.push({ row: csvRowNumber, serial_number: row.serial_number, message: 'First name and surname are required' });
            continue;
          }
          if (!row.sex) {
            errors.push({ row: csvRowNumber, serial_number: row.serial_number, message: 'Sex must be Male or Female' });
            continue;
          }

          const { student: existing, ambiguous } = findExistingStudent(row, indexes);

          if (!existing && ambiguous) {
            errors.push({
              row: csvRowNumber,
              serial_number: row.serial_number,
              message: 'S/N matches more than one year. Add the Year column or the AdmissionNumber to choose the right student.',
            });
            continue;
          }

          if (existing) {
            // Build an UPDATE only for the fields the CSV actually supplied.
            const setParts = [];
            const updateParams = [];
            const push = (column, value) => {
              updateParams.push(value);
              setParts.push(`${column} = $${updateParams.length}`);
            };

            if (row.serial_number && row.serial_number !== existing.serial_number) push('serial_number', row.serial_number);
            if (row.first_name && row.first_name !== existing.first_name) push('first_name', row.first_name);
            if (row.middle_name !== undefined && row.middle_name !== (existing.middle_name || '')) push('middle_name', row.middle_name);
            if (row.surname && row.surname !== existing.surname) push('surname', row.surname);
            if (row.sex && row.sex !== existing.sex) push('sex', row.sex);
            if (row.parish !== undefined && row.parish !== (existing.parish || '')) push('parish', row.parish);
            // Year only moves when the CSV explicitly supplied a Year column.
            if (row.hasExplicitYear && row.year !== existing.year) push('year', row.year);

            let saved = existing;
            if (setParts.length > 0) {
              updateParams.push(existing.id);
              const updateResult = await client.query(
                `UPDATE preform_one_students SET ${setParts.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${updateParams.length} RETURNING *`,
                updateParams
              );
              saved = updateResult.rows[0];

              const fieldChanges = {};
              if (row.first_name && row.first_name !== existing.first_name) fieldChanges.first_name = { from: existing.first_name, to: row.first_name };
              if (row.middle_name !== undefined && row.middle_name !== (existing.middle_name || '')) fieldChanges.middle_name = { from: existing.middle_name || '', to: row.middle_name };
              if (row.surname && row.surname !== existing.surname) fieldChanges.surname = { from: existing.surname, to: row.surname };
              if (row.sex && row.sex !== existing.sex) fieldChanges.sex = { from: existing.sex, to: row.sex };
              if (row.parish !== undefined && row.parish !== (existing.parish || '')) fieldChanges.parish = { from: existing.parish || '', to: row.parish };
              if (row.hasExplicitYear && row.year !== existing.year) fieldChanges.year = { from: existing.year, to: row.year };
              if (Object.keys(fieldChanges).length > 0) {
                changes.push({
                  admission_number: saved.admission_number,
                  serial_number: saved.serial_number,
                  changes: fieldChanges,
                });
              }
            }

            updatedIds.add(saved.id);
            rememberStudent(saved);
          } else {
            // New student: reuse an admission number supplied in the CSV,
            // otherwise generate one exactly once and keep it forever.
            const admissionNumber = row.admission_number || generateAdmissionNumber(row.serial_number, usedNumbers);
            const insertParts = singleInsertParts(hasAdm);
            const insertValues = hasAdm
              ? [admissionNumber, admissionNumber, row.serial_number, row.first_name, row.middle_name || '', row.surname, row.sex, row.parish || '', row.year]
              : [admissionNumber, row.serial_number, row.first_name, row.middle_name || '', row.surname, row.sex, row.parish || '', row.year];
            const insertResult = await client.query(
              `INSERT INTO preform_one_students ${insertParts.cols} VALUES ${insertParts.placeholders} RETURNING *`,
              insertValues
            );
            const saved = insertResult.rows[0];
            insertedIds.add(saved.id);
            rememberStudent(saved);
          }
        }

        return {
          success: true,
          students: [...savedById.values()],
          count: savedById.size,
          createdCount: insertedIds.size,
          updatedCount: [...updatedIds].filter((id) => !insertedIds.has(id)).length,
          changes,
          errors,
        };
      } catch (error) {
        console.error('Error creating bulk Pre-Form One students:', error);
        throw error;
      }
    });
    res.json(result);
  } catch (error) {
    sendError(res, error, 500);
  }
});

// Bulk update parishes for multiple students
router.put('/bulk-parish', requireAuth, async (req, res) => {
  try {
    const result = await withTransaction(async (client) => {
      try {
        const { updates, year } = req.body;
        if (!updates || !Array.isArray(updates) || updates.length === 0) {
          return { success: false, message: 'Invalid updates data' };
        }
        if (!year) {
          return { success: false, message: 'Year is required' };
        }
        // Process each update individually for better debugging
        const updatedStudents = [];
        for (let i = 0; i < updates.length; i++) {
          const update = updates[i];
          // First find the student by serial number (scoped to the selected year)
          const findQuery = 'SELECT * FROM preform_one_students WHERE serial_number = $1 AND year = $2';
          const findResult = await client.query(findQuery, [update.serial_number, year]);
          if (findResult.rowCount === 0) {
            continue; // Skip this update but continue with others
          }

          // Update the parish
          const updateQuery = 'UPDATE preform_one_students SET parish = $1 WHERE serial_number = $2 AND year = $3 RETURNING *';
          const updateResult = await client.query(updateQuery, [update.parish, update.serial_number, year]);
          updatedStudents.push(updateResult.rows[0]);
        }

        return { success: true, students: updatedStudents, count: updatedStudents.length };
      } catch (error) {
        console.error('Error bulk updating parishes:', error);
        throw error;
      }
    });
    res.json(result);
  } catch (error) {
    sendError(res, error, 500);
  }
});

// Update a Pre-Form One student's details
router.put('/:id', requireAuth, async (req, res) => {

  try {
    const result = await withTransaction(async (client) => {
      try {
        const { id } = req.params;
        const {
          serial_number,
          first_name,
          middle_name,
          surname,
          sex,
          parish
        } = req.body;
        // Validate required fields
        if (!id || isNaN(parseInt(id)) || !serial_number || !first_name || !surname || !sex) {
          return { success: false, message: 'Missing required fields: serial number, first name, surname, and sex' };
        }

        // Validate sex value
        if (!['Male', 'Female'].includes(sex)) {
          return { success: false, message: 'Sex must be either Male or Female' };
        }
        // First check if student exists
        const checkQuery = 'SELECT * FROM preform_one_students WHERE id = $1';
        const checkResult = await client.query(checkQuery, [id]);

        if (checkResult.rowCount === 0) {
          return { success: false, message: 'Student not found' };
        }

        const updateQuery = 'UPDATE preform_one_students SET serial_number = $1, first_name = $2, middle_name = $3, surname = $4, sex = $5, parish = $6, updated_at = CURRENT_TIMESTAMP WHERE id = $7 RETURNING *';
        const updateValues = [serial_number, first_name, middle_name, surname, sex, parish || '', id];
        const result = await client.query(updateQuery, updateValues);
        return { success: true, data: result.rows[0] };
      } catch (error) {
        console.error('Error updating Pre-Form One student:', error);

        // Handle specific database errors
        if (error.code === '23505') {
          if (error.constraint === 'preform_one_students_serial_number_key') {
            return { success: false, message: 'Serial number already exists. Please use a different serial number.' };
          }

          return { success: false, message: 'Duplicate data detected. Please check your input and try again.' };
        }

        throw error;
      }
    });
    res.json(result);
  } catch (error) {
    sendError(res, error, 500);
  }
});

// Update a Pre-Form One student's parish
router.put('/:id/parish', requireAuth, async (req, res) => {
  try {
    const result = await withTransaction(async (client) => {
      try {
        const { id } = req.params;
        const { parish } = req.body;
        if (!id || isNaN(parseInt(id))) {
          return { success: false, message: 'Student ID is required' };
        }

        // Allow empty parish (for removal) but not undefined/null
        if (parish === undefined || parish === null) {
          return { success: false, message: 'Parish value is required' };
        }
        // First check if student exists
        const checkQuery = 'SELECT * FROM preform_one_students WHERE id = $1';
        const checkResult = await client.query(checkQuery, [id]);
        if (checkResult.rowCount === 0) {
          return { success: false, message: 'Student not found' };
        }

        const updateQuery = 'UPDATE preform_one_students SET parish = $1 WHERE id = $2 RETURNING *';
        const updateValues = [parish, id];
        const result = await client.query(updateQuery, updateValues);
        return { success: true, data: result.rows[0] };
      } catch (error) {
        console.error('Error updating student parish:', error);
        throw error;
      }
    });
    res.json(result);
  } catch (error) {
    sendError(res, error, 500);
  }
});

// Permanently delete multiple Pre-Form One students at once, including all
// associated Pre-Form One data. Promoted records in other classes (Form One,
// etc.) are not touched.
// NOTE: this route MUST be registered before the `/:id` route below so the
// literal path "bulk" is not captured as the `:id` param.
router.delete('/bulk', requireAuth, requireModule('student_registration_pre_form'), async (req, res) => {
  try {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    if (ids.length === 0) {
      return res.json({ success: false, message: 'No students selected for deletion' });
    }

    const numericIds = [...new Set(
      ids
        .map((id) => parseInt(id, 10))
        .filter((id) => Number.isInteger(id) && id > 0)
    )];

    if (numericIds.length === 0) {
      return res.json({ success: false, message: 'Invalid student IDs provided' });
    }

    const MAX_BULK_DELETE = 500;
    if (numericIds.length > MAX_BULK_DELETE) {
      return res.json({ success: false, message: `Cannot delete more than ${MAX_BULK_DELETE} students at once` });
    }

    const result = await withTransaction(async (client) => {
      try {
        for (const table of PRE_FORM_ONE_CHILD_TABLES) {
          await client.query(
            `DELETE FROM ${table} WHERE student_id = ANY($1::int[])`,
            [numericIds]
          );
        }

        const deleteResult = await client.query(
          'DELETE FROM preform_one_students WHERE id = ANY($1::int[]) RETURNING id, admission_number, first_name, surname',
          [numericIds]
        );

        const deletedCount = deleteResult.rowCount || 0;

        return {
          success: true,
          message: `${deletedCount} student${deletedCount === 1 ? '' : 's'} deleted successfully`,
          deletedCount,
          requestedCount: numericIds.length,
          data: deleteResult.rows,
        };
      } catch (error) {
        console.error('Error bulk deleting Pre-Form One students:', error);
        throw error;
      }
    });
    res.json(result);
  } catch (error) {
    sendError(res, error, 500);
  }
});

// Delete a Pre-Form One student permanently, including all associated
// Pre-Form One data (scores, results, etc.). If the student was already
// promoted to Form One or any other class, only the Pre-Form One record is
// removed here; the promoted record in its other class is left untouched and
// is only deletable from that class's own module.
router.delete('/:id', requireAuth, requireModule('student_registration_pre_form'), async (req, res) => {

  try {
    const result = await withTransaction(async (client) => {
      try {
        const { id } = req.params;
        if (!id || isNaN(parseInt(id))) {
          return { success: false, message: 'Student ID is required' };
        }
        // First check if student exists
        const checkQuery = 'SELECT * FROM preform_one_students WHERE id = $1';
        const checkResult = await client.query(checkQuery, [id]);

        if (checkResult.rowCount === 0) {
          return { success: false, message: 'Student not found' };
        }

        const studentId = parseInt(id, 10);

        // Remove all Pre-Form One child data first (preform_one_scores has no
        // ON DELETE CASCADE, so this is required to avoid FK violations).
        for (const table of PRE_FORM_ONE_CHILD_TABLES) {
          await client.query(`DELETE FROM ${table} WHERE student_id = $1`, [studentId]);
        }

        const result = await client.query(
          'DELETE FROM preform_one_students WHERE id = $1 RETURNING *',
          [studentId]
        );

        // NOTE: the promoted record in `students` (e.g. FORM I) is intentionally
        // NOT deleted here so the student is only removed from Pre-Form One.

        return { success: true, message: 'Student deleted successfully', data: result.rows[0] };
      } catch (error) {
        console.error('Error deleting Pre-Form One student:', error);
        throw error;
      }
    });
    res.json(result);
  } catch (error) {
    sendError(res, error, 500);
  }
});

// Export Pre-Form One students to CSV
router.get('/:year/export', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const result = await query(
      'SELECT * FROM preform_one_students WHERE year = $1 ORDER BY first_name ASC, middle_name ASC NULLS LAST, surname ASC',
      [year]
    );

    // Create CSV content
    const headers = ['admission_number', 'serial_number', 'first_name', 'middle_name', 'surname', 'sex', 'parish', 'year'];
    const csvContent = [
      headers.join(','),
      ...result.rows.map(student => [
        student.admission_number,
        student.serial_number,
        student.first_name,
        student.middle_name,
        student.surname,
        student.sex,
        student.parish,
        student.year
      ].map(field => field || ''))
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="preform-one-students-${year}.csv"`);
    res.send(csvContent);
  } catch (error) {
    console.error('Error exporting Pre-Form One students:', error);
    sendError(res, error, 500);
  }
});

// Get interview results for a specific year
router.get('/:year/interview-results', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    // Validate year parameter
    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const result = await query(
      'SELECT * FROM preform_one_interview_results WHERE year = $1 ORDER BY position',
      [year]
    );

    res.json({
      success: true,
      data: result.rows,
      count: result.rowCount
    });
  } catch (error) {
    console.error('Error fetching Pre-Form One interview results:', error);
    sendError(res, error, 500);
  }
});

// Get continuing results for a specific year
router.get('/:year/continuing-results', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    // Validate year parameter
    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const result = await query(
      'SELECT * FROM preform_one_continuing_results WHERE year = $1 ORDER BY position',
      [year]
    );

    res.json({
      success: true,
      data: result.rows,
      count: result.rowCount
    });
  } catch (error) {
    console.error('Error fetching Pre-Form One continuing results:', error);
    sendError(res, error, 500);
  }
});

// Calculate interview results
router.post('/:year/interview-results/calculate', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    if (!year || isNaN(parseInt(year, 10))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const results = await withTransaction(async (client) =>
      calculateAndSavePreFormOneResults(client, {
        year,
        scoreType: 'interview',
        subjectsTable: 'preformone_interview_subjects',
        resultsTable: 'preform_one_interview_results',
      })
    );

    res.json({
      success: true,
      message: 'Interview results calculated and saved successfully!',
      results,
    });
  } catch (error) {
    console.error('Error calculating interview results:', error);
    sendError(res, error, 500);
  }
});

// Calculate continuing results
router.post('/:year/continuing-results/calculate', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    if (!year || isNaN(parseInt(year, 10))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const results = await withTransaction(async (client) =>
      calculateAndSavePreFormOneResults(client, {
        year,
        scoreType: 'continuing',
        subjectsTable: 'preformone_continuing_subjects',
        resultsTable: 'preform_one_continuing_results',
        grading: 'oLevel',
      })
    );

    res.json({
      success: true,
      message: 'Continuing results calculated and saved successfully!',
      results,
    });
  } catch (error) {
    console.error('Error calculating continuing results:', error);
    sendError(res, error, 500);
  }
});

// Get individual interview score
router.get('/interview-score/:studentId/:subjectId', requireAuth, async (req, res) => {
  try {
    const { studentId, subjectId } = req.params;

    const result = await query(
      'SELECT score FROM preform_one_scores WHERE student_id = $1 AND subject_id = $2 AND subject_type = $3',
      [studentId, subjectId, 'interview']
    );

    res.json({
      success: true,
      data: result.rows[0]?.score || 0
    });
  } catch (error) {
    console.error('Error fetching interview score:', error);
    sendError(res, error, 500);
  }
});

// Get individual continuing score
router.get('/continuing-score/:studentId/:subjectId', requireAuth, async (req, res) => {
  try {
    const { studentId, subjectId } = req.params;

    const result = await query(
      'SELECT score FROM preform_one_scores WHERE student_id = $1 AND subject_id = $2 AND subject_type = $3',
      [studentId, subjectId, 'continuing']
    );

    res.json({
      success: true,
      data: result.rows[0]?.score || 0
    });
  } catch (error) {
    console.error('Error fetching continuing score:', error);
    sendError(res, error, 500);
  }
});

// Save individual interview score
router.post('/interview-score/:studentId/:subjectId', requireAuth, (req, res) =>
  saveIndividualPreFormOneScore(req, res, 'interview')
);

// Save individual continuing score
router.post('/continuing-score/:studentId/:subjectId', requireAuth, (req, res) =>
  saveIndividualPreFormOneScore(req, res, 'continuing')
);

/**
 * preform_one_scores.created_by references users.id (INTEGER) while the JWT only
 * carries the username, so the numeric id has to be resolved before the write.
 */
async function resolvePreFormOneCreatedBy(user) {
  const username =
    (user && (user.username || (typeof user.user_id === 'string' ? user.user_id : null))) || null;
  if (!username) return null;
  try {
    const result = await query('SELECT id FROM users WHERE username = $1', [username]);
    return result.rows.length > 0 ? result.rows[0].id : null;
  } catch (error) {
    console.warn('Could not resolve Pre-Form One created_by user id:', error.message);
    return null;
  }
}

async function saveIndividualPreFormOneScore(req, res, scoreType) {
  try {
    const { studentId, subjectId } = req.params;
    const subjectsTable =
      scoreType === 'continuing' ? 'preformone_continuing_subjects' : 'preformone_interview_subjects';

    if (!studentId || !subjectId || isNaN(parseInt(studentId)) || isNaN(parseInt(subjectId))) {
      return sendError(res, clientError('Invalid student or subject ID'), 400);
    }

    const scoreCheck = validateScore(req.body && req.body.score);
    if (!scoreCheck.ok) {
      return sendError(res, clientError(scoreCheck.message), 400);
    }
    const score = scoreCheck.value;

    const subject = await query(
      `SELECT id FROM ${subjectsTable} WHERE id = $1 AND is_active = true`,
      [subjectId]
    );
    if (subject.rows.length === 0) {
      return sendError(res, clientError('Subject not found'), 404);
    }

    const student = await query('SELECT id, year FROM preform_one_students WHERE id = $1', [studentId]);
    if (student.rows.length === 0) {
      return sendError(res, clientError('Student not found'), 404);
    }

    const studentYear = student.rows[0].year;
    if (!userHasPreFormOneYearAccess(req.user, studentYear)) {
      return sendError(res, clientError(NO_YEAR_ACCESS_MESSAGE, 403), 403);
    }
    if (!isUserAllocatedToPreFormOneSubject(req.user, studentYear, subjectId, scoreType)) {
      return sendError(res, clientError(NOT_ALLOCATED_MESSAGE, 403), 403);
    }

    const grade = scoreType === 'continuing' ? calculateOLevelGrade(score) : calculateGrade(score);
    const created_by = await resolvePreFormOneCreatedBy(req.user);

    const savedRow = await withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO preform_one_scores (student_id, subject_id, subject_type, score, grade, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (student_id, subject_id, subject_type)
         DO UPDATE SET score = EXCLUDED.score, grade = EXCLUDED.grade, updated_at = CURRENT_TIMESTAMP
         RETURNING *`,
        [studentId, subjectId, scoreType, score, grade, created_by]
      );
      return result.rows[0];
    });

    return res.json({
      success: true,
      message: `${scoreType === 'continuing' ? 'Continuing' : 'Interview'} score saved successfully!`,
      data: savedRow,
    });
  } catch (error) {
    console.error(`Error saving ${scoreType} score:`, error);
    return sendError(res, error, 500);
  }
}

// Download interview results PDF (matches admin page preview)
router.get('/:year/interview-results/pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const { students, subjects, rows } = await buildInterviewResultsPdfData(year, query);

    if (students.length === 0) {
      return sendError(
        res,
        clientError('No Pre-Form One students found for this year.'),
        404
      );
    }

    let logoUrl = null;
    try {
      logoUrl = await resolveSchoolLogoForPdf(query);
      if (!logoUrl) {
        console.warn('Interview results PDF: school logo not embedded (missing or failed to load)');
      }
    } catch (logoErr) {
      console.warn('Interview results PDF: could not load school logo:', logoErr.message);
    }

    const htmlContent = generateInterviewResultsPdfHtml({
      subjects,
      rows,
      year,
      logoUrl,
    });

    if (!htmlContent || htmlContent.length === 0) {
      return sendError(res, clientError('Failed to build PDF content', 500), 500);
    }

    try {
      const pdfBuffer = Buffer.from(await renderHtmlToPdfBuffer(htmlContent));

      if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
        return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="preform-one-interview-results-${year}.pdf"`
      );
      res.setHeader('Content-Length', pdfBuffer.length);
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Interview results PDF generation failed:', error);
      const message =
        error.message?.includes('Chrome') || error.message?.includes('Puppeteer')
          ? error.message
          : `PDF generation failed: ${error.message}`;
      return sendError(res, clientError(message, 500), 500);
    }
  } catch (error) {
    console.error('Error generating interview results PDF:', error);
    sendError(res, error, 500);
  }
});

// Download Pre-Form One interview parish results PDF
router.get('/:year/interview-results/parish-pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const { rows } = await buildInterviewResultsPdfData(year, query);

    if (!rows.length) {
      return sendError(
        res,
        clientError('No Pre-Form One students found for this year.'),
        404
      );
    }

    const parishRows = buildParishResultsData(rows);

    let logoUrl = null;
    try {
      logoUrl = await resolveSchoolLogoForPdf(query);
      if (!logoUrl) {
        console.warn('Interview parish results PDF: school logo not embedded (missing or failed to load)');
      }
    } catch (logoErr) {
      console.warn('Interview parish results PDF: could not load school logo:', logoErr.message);
    }

    const htmlContent = generateParishResultsPdfHtml({
      rows: parishRows,
      year,
      logoUrl,
      barLabel: 'PRE-FORM ONE INTERVIEW RESULTS — PARISH PERFORMANCE',
      pageTitle: 'Pre-Form One Interview Parish Results',
    });

    if (!htmlContent || htmlContent.length === 0) {
      return sendError(res, clientError('Failed to build PDF content', 500), 500);
    }

    try {
      const pdfBuffer = Buffer.from(await renderHtmlToPdfBuffer(htmlContent));

      if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
        return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="preform-one-interview-parish-results-${year}.pdf"`
      );
      res.setHeader('Content-Length', pdfBuffer.length);
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Interview parish results PDF generation failed:', error);
      const message =
        error.message?.includes('Chrome') || error.message?.includes('Puppeteer')
          ? error.message
          : `PDF generation failed: ${error.message}`;
      return sendError(res, clientError(message, 500), 500);
    }
  } catch (error) {
    console.error('Error generating interview parish results PDF:', error);
    sendError(res, error, 500);
  }
});

// Download individual interview results PDF for a specific student
router.get('/:year/interview-results/:studentId/pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year, studentId } = req.params;

    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    if (!studentId || isNaN(parseInt(studentId))) {
      return sendError(res, clientError('Invalid student ID parameter'), 400);
    }

    // Get student information
    const student = await query('SELECT * FROM preform_one_students WHERE id = $1 AND year = $2', [studentId, year]);

    if (student.rows.length === 0) {
      return sendError(res, clientError('Student not found'), 404);
    }

    const studentData = student.rows[0];

    // Get interview results for this student
    const results = await query('SELECT r.*, s.first_name, s.middle_name, s.surname, s.admission_number, s.parish FROM preform_one_interview_results r JOIN preform_one_students s ON r.student_id = s.id WHERE r.student_id = $1 AND r.year = $2', [studentId, year]);

    if (results.rows.length === 0) {
      return sendError(res, clientError('No interview results found for this student. Please enter scores and calculate results first.'), 404);
    }

    const resultData = results.rows[0];

    // Get subject scores for this student (with subject info)
    const scores = await query(`
      SELECT sc.score, sc.student_id, sub.id AS subject_id, sub.subject_code, sub.subject_name
        FROM preform_one_scores sc
        JOIN preformone_interview_subjects sub ON sc.subject_id = sub.id
        WHERE sc.subject_type = 'interview' AND sub.is_active = true AND sc.score IS NOT NULL AND sc.student_id = $1
    `, [studentId]);

    // Derive subjects from scores
    const subjectSeen = new Map();
    scores.rows.forEach(row => {
      if (row.subject_id && !subjectSeen.has(row.subject_id)) {
        subjectSeen.set(row.subject_id, {
          id: row.subject_id,
          subject_code: row.subject_code,
          subject_name: row.subject_name || row.subject_code,
        });
      }
    });
    const subjects = { rows: [...subjectSeen.values()].sort((a, b) =>
      (a.subject_code || '').localeCompare(b.subject_code || '')
    ) };

    // Create a map of subject_code -> score
    const scoresMap = {};
    scores.rows.forEach(scoreRow => {
      const subjectCode = scoreRow.subject_code;
      scoresMap[subjectCode] = scoreRow.score;
    });

    let logoUrl = null;
    try {
      logoUrl = await resolveSchoolLogoForPdf(query);
    } catch (logoErr) {
      console.warn('Individual interview PDF: could not load school logo:', logoErr.message);
    }

    let authorityData = null;
    let authoritySigDataUri = null;
    let schoolStampDataUri = null;
    try {
      const authResult = await query('SELECT * FROM authority_data WHERE id = 1');
      authorityData = authResult.rows[0] || null;
      if (authorityData) {
        authoritySigDataUri = await resolveAuthoritySignatureDataUri(authorityData);
        console.log('Authority signature resolved:', authoritySigDataUri ? `data URI (${authoritySigDataUri.length} chars)` : 'null');
      }
      const stampResult = await query('SELECT * FROM school_stamp WHERE id = 1');
      const stampRow = stampResult.rows[0];
      if (stampRow?.stamp_image_path) {
        schoolStampDataUri = await resolveSchoolStampDataUri(stampRow.stamp_image_path);
        console.log('School stamp resolved:', schoolStampDataUri ? `data URI (${schoolStampDataUri.length} chars)` : 'null');
      }
    } catch (authErr) {
      console.warn('Individual interview PDF: could not load authority/stamp data:', authErr.message);
    }

    try {
      const pdfBuffer = Buffer.from(
        await generateIndividualInterviewPDF(
          studentData,
          resultData,
          subjects.rows,
          scoresMap,
          year,
          logoUrl,
          'interview',
          authoritySigDataUri,
          authorityData?.name,
          authorityData?.title,
          schoolStampDataUri
        )
      );

      if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
        return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="PreFormOne_Interview_Report_${studentData.admission_number}_${year}.pdf"`
      );
      res.setHeader('Content-Length', pdfBuffer.length);
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Individual interview PDF generation failed:', error);
      const message =
        error.message?.includes('Chrome') || error.message?.includes('Puppeteer')
          ? error.message
          : `PDF generation failed: ${error.message}`;
      return sendError(res, clientError(message, 500), 500);
    }

  } catch (error) {
    console.error('Error generating individual interview results PDF:', error);
    sendError(res, error, 500);
  }
});

// Download continuing results PDF (matches admin page preview)
router.get('/:year/continuing-results/pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    if (!year || isNaN(parseInt(year, 10))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const { students, subjects, rows } = await buildContinuingResultsPdfData(year, query);

    if (students.length === 0) {
      return sendError(
        res,
        clientError('No Pre-Form One students found for this year.'),
        404
      );
    }

    let logoUrl = null;
    try {
      logoUrl = await resolveSchoolLogoForPdf(query);
      if (!logoUrl) {
        console.warn('Continuing results PDF: school logo not embedded (missing or failed to load)');
      }
    } catch (logoErr) {
      console.warn('Continuing results PDF: could not load school logo:', logoErr.message);
    }

    const htmlContent = generateContinuingResultsPdfHtml({
      subjects,
      rows,
      year,
      logoUrl,
    });

    if (!htmlContent || htmlContent.length === 0) {
      return sendError(res, clientError('Failed to build PDF content', 500), 500);
    }

    try {
      const pdfBuffer = Buffer.from(await renderHtmlToPdfBuffer(htmlContent));

      if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
        return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="preform-one-continuing-results-${year}.pdf"`
      );
      res.setHeader('Content-Length', pdfBuffer.length);
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Continuing results PDF generation failed:', error);
      const message =
        error.message?.includes('Chrome') || error.message?.includes('Puppeteer')
          ? error.message
          : `PDF generation failed: ${error.message}`;
      return sendError(res, clientError(message, 500), 500);
    }
  } catch (error) {
    console.error('Error generating continuing results PDF:', error);
    sendError(res, error, 500);
  }
});

// Download Pre-Form One continuing parish results PDF
router.get('/:year/continuing-results/parish-pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;

    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    const { rows } = await buildContinuingResultsPdfData(year, query);

    if (!rows.length) {
      return sendError(
        res,
        clientError('No Pre-Form One students found for this year.'),
        404
      );
    }

    const parishRows = buildParishResultsData(rows, 'oLevel');

    let logoUrl = null;
    try {
      logoUrl = await resolveSchoolLogoForPdf(query);
      if (!logoUrl) {
        console.warn('Continuing parish results PDF: school logo not embedded (missing or failed to load)');
      }
    } catch (logoErr) {
      console.warn('Continuing parish results PDF: could not load school logo:', logoErr.message);
    }

    const htmlContent = generateParishResultsPdfHtml({
      rows: parishRows,
      year,
      logoUrl,
      barLabel: 'PRE-FORM ONE CONTINUING RESULTS — PARISH PERFORMANCE',
      pageTitle: 'Pre-Form One Continuing Parish Results',
    });

    if (!htmlContent || htmlContent.length === 0) {
      return sendError(res, clientError('Failed to build PDF content', 500), 500);
    }

    try {
      const pdfBuffer = Buffer.from(await renderHtmlToPdfBuffer(htmlContent));

      if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
        return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="preform-one-continuing-parish-results-${year}.pdf"`
      );
      res.setHeader('Content-Length', pdfBuffer.length);
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Continuing parish results PDF generation failed:', error);
      const message =
        error.message?.includes('Chrome') || error.message?.includes('Puppeteer')
          ? error.message
          : `PDF generation failed: ${error.message}`;
      return sendError(res, clientError(message, 500), 500);
    }
  } catch (error) {
    console.error('Error generating continuing parish results PDF:', error);
    sendError(res, error, 500);
  }
});

// Download individual continuing results PDF for a specific student
router.get('/:year/continuing-results/:studentId/pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year, studentId } = req.params;

    if (!year || isNaN(parseInt(year, 10))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    if (!studentId || isNaN(parseInt(studentId, 10))) {
      return sendError(res, clientError('Invalid student ID parameter'), 400);
    }

    const { reportData, student, result } = await buildPreFormOneContinuingReportData(query, {
      year: parseInt(year, 10),
      studentId: parseInt(studentId, 10),
    });

    if (!student) {
      return sendError(res, clientError('Student not found'), 404);
    }

    if (!result) {
      return sendError(
        res,
        clientError(
          'No continuing results found for this student. Please enter scores and calculate results first.'
        ),
        404
      );
    }

    try {
      const html = await generatePreFormOneContinuingReportHtml(reportData, {
        apiUrl: process.env.API_URL || `http://localhost:${process.env.PORT || 5000}`,
      });
      const pdfBuffer = await renderHtmlToPdfBuffer(html, CONTINUING_REPORT_PDF_OPTIONS);

      if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
        return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="PreFormOne_Continuing_Report_${student.admission_number}_${year}.pdf"`
      );
      res.setHeader('Content-Length', pdfBuffer.length);
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Individual continuing report PDF generation failed:', error);
      const message =
        error.message?.includes('Chrome') || error.message?.includes('Puppeteer')
          ? error.message
          : `PDF generation failed: ${error.message}`;
      return sendError(res, clientError(message, 500), 500);
    }
  } catch (error) {
    console.error('Error generating individual continuing results PDF:', error);
    sendError(res, error, 500);
  }
});

// ---------------------------------------------------------------------------
// Manual result entry (interview-result / continuing-result).
// Grade and remarks are always derived server-side from the student's stored
// scores for the year so a client cannot write a grade that contradicts the
// canonical scale or the saved subject scores.
// ---------------------------------------------------------------------------
async function resolveManualResultFields(client, { studentId, year, scoreType, subjectsTable, suppliedAverage, grading = 'interview' }) {
  const subjects = await client.query(
    `SELECT id FROM ${subjectsTable} WHERE is_active = true`
  );
  const subjectIds = subjects.rows.map((r) => r.id);

  let totalMarks = null;
  let average = null;

  if (subjectIds.length > 0) {
    const scores = await client.query(
      'SELECT subject_id, score FROM preform_one_scores WHERE student_id = $1 AND subject_type = $2',
      [studentId, scoreType]
    );

    let total = 0;
    let scored = 0;
    for (const subjectId of subjectIds) {
      const row = scores.rows.find((s) => String(s.subject_id) === String(subjectId));
      if (row && row.score != null && Number.isFinite(Number(row.score))) {
        total += Number(row.score);
        scored++;
      }
    }

    if (scored > 0) {
      totalMarks = total;
      average = Math.round((total / scored) * 100) / 100;
    }
  }

  if (average === null) {
    // Only an explicit number is acceptable here: Number('') and Number(null)
    // both coerce to 0, which would publish a bogus F result for a student who
    // simply has no scores and no average.
    if (typeof suppliedAverage !== 'number' && typeof suppliedAverage !== 'string') {
      return null;
    }
    if (typeof suppliedAverage === 'string' && suppliedAverage.trim() === '') {
      return null;
    }
    const num = Number(suppliedAverage);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      return null;
    }
    totalMarks = 0;
    average = Math.round(num * 100) / 100;
  }

  const useOLevel = grading === 'oLevel';
  return {
    total_marks: totalMarks,
    average,
    grade: useOLevel ? calculateOLevelGrade(average) : calculateGrade(average),
    remarks: useOLevel ? getOLevelRemarks(average) : getRemarks(average),
  };
}

function normalizeRequestedPosition(position) {
  const num = Number(position);
  return Number.isInteger(num) && num > 0 ? num : null;
}

// Save individual interview result
router.post('/interview-result', requireAuth, async (req, res) => {
  try {
    // adm_no is canonical. student_index is the legacy field name some clients still
    // send — its value has always been the admission number, not a class position.
    const { year, average, position } = req.body;
    const admissionNumber = req.body?.adm_no ?? req.body?.student_index;

    if (!year || !admissionNumber) {
      return sendError(res, clientError('Year and admission number are required'), 400);
    }

    const result = await withTransaction(async (client) => {
      // Get student by admission number
      const studentResult = await client.query(
        'SELECT id FROM preform_one_students WHERE admission_number = $1 AND year = $2',
        [admissionNumber, year]
      );

      if (studentResult.rowCount === 0) {
        return { success: false, message: 'Student not found' };
      }

      const studentId = studentResult.rows[0].id;
      const derived = await resolveManualResultFields(client, {
        studentId,
        year,
        scoreType: 'interview',
        subjectsTable: 'preformone_interview_subjects',
        suppliedAverage: average,
      });

      if (derived === null) {
        return {
          success: false,
          message: 'Enter at least one subject score, or provide a valid average between 0 and 100.',
        };
      }

      const existing = await client.query(
        'SELECT position FROM preform_one_interview_results WHERE student_id = $1 AND year = $2',
        [studentId, year]
      );
      const resolvedPosition =
        normalizeRequestedPosition(position) ??
        (existing.rows.length > 0 ? Number(existing.rows[0].position) || 0 : 0);

      // Save or update interview result
      const saved = await client.query(`
        INSERT INTO preform_one_interview_results
        (student_id, admission_number, total_marks, average, grade, position, remarks, year)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (student_id, year)
        DO UPDATE SET
          total_marks = EXCLUDED.total_marks,
          average = EXCLUDED.average,
          grade = EXCLUDED.grade,
          position = EXCLUDED.position,
          remarks = EXCLUDED.remarks,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `, [studentId, admissionNumber, derived.total_marks, derived.average, derived.grade, resolvedPosition, derived.remarks, year]);

      return { success: true, data: saved.rows[0] };
    });

    if (!result.success) {
      return sendError(res, clientError(result.message), 400);
    }
    res.json(result);
  } catch (error) {
    console.error('Error saving interview result:', error);
    sendError(res, error, 500);
  }
});

// Save individual continuing result
router.post('/continuing-result', requireAuth, async (req, res) => {
  try {
    // Same contract as /interview-result: adm_no is canonical, student_index is legacy.
    const { year, average, position } = req.body;
    const admissionNumber = req.body?.adm_no ?? req.body?.student_index;

    if (!year || !admissionNumber) {
      return sendError(res, clientError('Year and admission number are required'), 400);
    }

    const result = await withTransaction(async (client) => {
      // Get student by admission number
      const studentResult = await client.query(
        'SELECT id FROM preform_one_students WHERE admission_number = $1 AND year = $2',
        [admissionNumber, year]
      );

      if (studentResult.rowCount === 0) {
        return { success: false, message: 'Student not found' };
      }

      const studentId = studentResult.rows[0].id;
      const derived = await resolveManualResultFields(client, {
        studentId,
        year,
        scoreType: 'continuing',
        subjectsTable: 'preformone_continuing_subjects',
        suppliedAverage: average,
        grading: 'oLevel',
      });

      if (derived === null) {
        return {
          success: false,
          message: 'Enter at least one subject score, or provide a valid average between 0 and 100.',
        };
      }

      const existing = await client.query(
        'SELECT position FROM preform_one_continuing_results WHERE student_id = $1 AND year = $2',
        [studentId, year]
      );
      const resolvedPosition =
        normalizeRequestedPosition(position) ??
        (existing.rows.length > 0 ? Number(existing.rows[0].position) || 0 : 0);

      // Save or update continuing result
      const saved = await client.query(`
        INSERT INTO preform_one_continuing_results
        (student_id, admission_number, total_marks, average, grade, position, remarks, year)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (student_id, year)
        DO UPDATE SET
          total_marks = EXCLUDED.total_marks,
          average = EXCLUDED.average,
          grade = EXCLUDED.grade,
          position = EXCLUDED.position,
          remarks = EXCLUDED.remarks,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `, [studentId, admissionNumber, derived.total_marks, derived.average, derived.grade, resolvedPosition, derived.remarks, year]);

      return { success: true, data: saved.rows[0] };
    });

    if (!result.success) {
      return sendError(res, clientError(result.message), 400);
    }
    res.json(result);
  } catch (error) {
    console.error('Error saving continuing result:', error);
    sendError(res, error, 500);
  }
});

// Delete individual interview result
router.delete('/interview-result/:studentId', requireAuth, async (req, res) => {
  try {
    const { studentId } = req.params;
    const { year } = req.query;

    if (!studentId || !year) {
      return sendError(res, clientError('Student ID and year are required'), 400);
    }

    const result = await query(
      'DELETE FROM preform_one_interview_results WHERE student_id = $1 AND year = $2 RETURNING *',
      [studentId, year]
    );

    res.json({
      success: true,
      message: 'Interview result deleted successfully',
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Error deleting interview result:', error);
    sendError(res, error, 500);
  }
});

// Delete individual continuing result
router.delete('/continuing-result/:studentId', requireAuth, async (req, res) => {
  try {
    const { studentId } = req.params;
    const { year } = req.query;

    if (!studentId || !year) {
      return sendError(res, clientError('Student ID and year are required'), 400);
    }

    const result = await query(
      'DELETE FROM preform_one_continuing_results WHERE student_id = $1 AND year = $2 RETURNING *',
      [studentId, year]
    );

    res.json({
      success: true,
      message: 'Continuing result deleted successfully',
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Error deleting continuing result:', error);
    sendError(res, error, 500);
  }
});

// Download all interview results PDF for a specific year (bulk)
router.get('/:year/interview-results/all-pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;
    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    // Get all students with interview results for this year
    const students = await query(
      `SELECT s.*, r.total_marks, r.average, r.grade, r.position, r.remarks
       FROM preform_one_students s
       JOIN preform_one_interview_results r ON r.student_id = s.id
       WHERE s.year = $1 AND r.year = $1
       ORDER BY r.position, s.first_name ASC, s.middle_name ASC NULLS LAST, s.surname ASC`,
      [year]
    );

    if (students.rows.length === 0) {
      return sendError(res, clientError('No interview results found for this year.'), 404);
    }

    // Get all scores for this year (with subject info)
    const scores = await query(`
      SELECT sc.score, sc.student_id, sub.id AS subject_id, sub.subject_code, sub.subject_name
        FROM preform_one_scores sc
        JOIN preformone_interview_subjects sub ON sc.subject_id = sub.id
        WHERE sc.subject_type = 'interview' AND sub.is_active = true AND sc.score IS NOT NULL AND sc.student_id IN (
          SELECT id FROM preform_one_students WHERE year = $1
        )
    `, [year]);

    // Derive subjects from scores
    const subjectSeen = new Map();
    scores.rows.forEach(row => {
      if (row.subject_id && !subjectSeen.has(row.subject_id)) {
        subjectSeen.set(row.subject_id, {
          id: row.subject_id,
          subject_code: row.subject_code,
          subject_name: row.subject_name || row.subject_code,
        });
      }
    });
    const subjects = { rows: [...subjectSeen.values()].sort((a, b) =>
      (a.subject_code || '').localeCompare(b.subject_code || '')
    ) };

    // Build scores map: { studentId: { subjectCode: score } }
    const scoresMapByStudent = {};
    scores.rows.forEach(row => {
      if (!scoresMapByStudent[row.student_id]) scoresMapByStudent[row.student_id] = {};
      scoresMapByStudent[row.student_id][row.subject_code] = row.score;
    });

    // Resolve shared resources
    let logoUrl = null;
    let authoritySigDataUri = null;
    let authorityName = '';
    let authorityTitle = '';
    let schoolStampDataUri = null;
    try {
      logoUrl = await resolveSchoolLogoForPdf(query);
    } catch (e) {
      console.warn('Bulk interview PDF: could not load logo:', e.message);
    }
    try {
      const authResult = await query('SELECT * FROM authority_data WHERE id = 1');
      const authData = authResult.rows[0];
      if (authData) {
        authoritySigDataUri = await resolveAuthoritySignatureDataUri(authData);
        authorityName = authData.name || '';
        authorityTitle = authData.title || '';
      }
    } catch (e) {
      console.warn('Bulk interview PDF: could not load authority:', e.message);
    }
    try {
      const stampResult = await query('SELECT * FROM school_stamp WHERE id = 1');
      const stampRow = stampResult.rows[0];
      if (stampRow?.stamp_image_path) {
        schoolStampDataUri = await resolveSchoolStampDataUri(stampRow.stamp_image_path);
      }
    } catch (e) {
      console.warn('Bulk interview PDF: could not load stamp:', e.message);
    }

    // Generate HTML for each student
    const htmlPages = students.rows.map(studentData => {
      const studentScores = scoresMapByStudent[studentData.id] || {};
      const resultData = {
        total_marks: studentData.total_marks,
        average: studentData.average,
        grade: studentData.grade,
        position: studentData.position,
        remarks: studentData.remarks,
      };
      return buildIndividualInterviewReportHtml(
        studentData,
        resultData,
        subjects.rows,
        studentScores,
        year,
        logoUrl,
        'interview',
        authoritySigDataUri,
        authorityName,
        authorityTitle,
        schoolStampDataUri
      );
    });

    // Combine into single PDF with page breaks
    const { renderHtmlToPdfBuffer } = require('../utils/preFormOneInterviewResultsPdf');
    const combinedHtml = htmlPages.join('<div style="page-break-after: always;"></div>');
    const pdfBuffer = await renderHtmlToPdfBuffer(combinedHtml);

    if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
      return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="PreFormOne_All_Interview_Reports_${year}.pdf"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generating bulk interview PDF:', error);
    sendError(res, error, 500);
  }
});

// Download all continuing results PDF for a specific year (bulk)
router.get('/:year/continuing-results/all-pdf', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const { year } = req.params;
    if (!year || isNaN(parseInt(year))) {
      return sendError(res, clientError('Invalid year parameter'), 400);
    }

    // Build O-Level-style report data for every student with a saved continuing result.
    const reportDataList = await buildPreFormOneContinuingBulkReportData(query, {
      year: parseInt(year, 10),
    });

    if (reportDataList.length === 0) {
      return sendError(res, clientError('No continuing results found for this year.'), 404);
    }

    const combinedHtml = await buildPreFormOneContinuingBulkHtml(reportDataList, {
      apiUrl: process.env.API_URL || `http://localhost:${process.env.PORT || 5000}`,
    });
    const pdfBuffer = await renderHtmlToPdfBuffer(combinedHtml, CONTINUING_REPORT_PDF_OPTIONS);

    if (!pdfBuffer.length || pdfBuffer.toString('ascii', 0, 4) !== '%PDF') {
      return sendError(res, clientError('Generated file is not a valid PDF', 500), 500);
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="PreFormOne_All_Continuing_Reports_${year}.pdf"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generating bulk continuing reports PDF:', error);
    sendError(res, error, 500);
  }
});

// ---------------------------------------------------------------------------
// Pre-Form One comment modules (PRE-SALA, PRE-TAALUMA, PRE-TABIA NA MWENENDO …).
//
// These mirror the Forms I–VI comment modules but key by student_id + year
// because Pre-Form One students have no stream/term. Free-text comments share
// preform_one_comments (comment_type discriminates the module); the 11-criterion
// behaviour grid lives in preform_one_tabia_mwenendo.
// ---------------------------------------------------------------------------
const PRE_FORM_ONE_COMMENT_TYPE_RE = /^[a-z0-9_]{1,64}$/i;
const PRE_FORM_ONE_TABIA_GRADES = new Set(['A', 'B', 'C', 'D', 'F']);

function normalizePreFormOneCommentType(value) {
  const type = String(value ?? '').trim();
  return PRE_FORM_ONE_COMMENT_TYPE_RE.test(type) ? type : null;
}

function parsePreFormOneYear(res, raw) {
  const year = parseInt(raw, 10);
  if (!year || Number.isNaN(year)) {
    sendError(res, clientError('Invalid year parameter'), 400);
    return null;
  }
  return year;
}

// List comments for a year, optionally filtered to a single comment_type.
// Returns `comments` (flat { studentId: text } when a type is given) plus
// `byType` ({ studentId: { comment_type: text } }) so the report builder can
// request every type at once.
router.get('/:year/comments', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    let requestedType = null;
    if (req.query.comment_type !== undefined) {
      requestedType = normalizePreFormOneCommentType(req.query.comment_type);
      if (!requestedType) {
        return sendError(res, clientError('Invalid comment_type'), 400);
      }
    }

    const params = [year];
    let sql = 'SELECT student_id, comment_type, comment_text FROM preform_one_comments WHERE year = $1';
    if (requestedType) {
      params.push(requestedType);
      sql += ' AND comment_type = $2';
    }

    const result = await query(sql, params);
    const comments = {};
    const byType = {};
    result.rows.forEach((row) => {
      const sid = String(row.student_id);
      if (!byType[sid]) byType[sid] = {};
      byType[sid][row.comment_type] = row.comment_text || '';
      if (requestedType) comments[sid] = row.comment_text || '';
    });

    res.json({ success: true, comments, byType });
  } catch (error) {
    console.error('Error fetching Pre-Form One comments:', error);
    sendError(res, error, 500);
  }
});

// Upsert one comment for one student.
router.post('/:year/comments', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const studentId = parseInt(req.body?.student_id, 10);
    const commentType = normalizePreFormOneCommentType(req.body?.comment_type);
    const commentText = req.body?.comment_text == null ? '' : String(req.body.comment_text);

    if (!studentId || Number.isNaN(studentId)) {
      return sendError(res, clientError('student_id is required'), 400);
    }
    if (!commentType) {
      return sendError(res, clientError('A valid comment_type is required'), 400);
    }

    const student = await query(
      'SELECT id FROM preform_one_students WHERE id = $1 AND year = $2',
      [studentId, year]
    );
    if (student.rowCount === 0) {
      return sendError(res, clientError('Student not found for this year'), 404);
    }

    await query(
      `INSERT INTO preform_one_comments (student_id, year, comment_type, comment_text)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (student_id, year, comment_type)
       DO UPDATE SET comment_text = EXCLUDED.comment_text, updated_at = CURRENT_TIMESTAMP`,
      [studentId, year, commentType, commentText]
    );

    res.json({ success: true });
  } catch (error) {
    console.error('Error saving Pre-Form One comment:', error);
    sendError(res, error, 500);
  }
});

// Upsert many comments of one type (CSV upload / auto-fill). Silently skips
// rows whose student_id is not in the requested year.
router.post('/:year/comments/bulk', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const commentType = normalizePreFormOneCommentType(req.body?.comment_type);
    if (!commentType) {
      return sendError(res, clientError('A valid comment_type is required'), 400);
    }
    const comments = Array.isArray(req.body?.comments) ? req.body.comments : [];
    if (comments.length === 0) {
      return sendError(res, clientError('No comments provided'), 400);
    }

    const payload = comments
      .map((item) => ({
        studentId: parseInt(item?.student_id, 10),
        text: item?.comment_text == null ? '' : String(item.comment_text),
      }))
      .filter((item) => item.studentId && !Number.isNaN(item.studentId));

    const result = await withTransaction(async (client) => {
      const ids = [...new Set(payload.map((item) => item.studentId))];
      let allowed = new Set();
      if (ids.length > 0) {
        const rows = await client.query(
          'SELECT id FROM preform_one_students WHERE year = $1 AND id = ANY($2::int[])',
          [year, ids]
        );
        allowed = new Set(rows.rows.map((row) => String(row.id)));
      }

      let saved = 0;
      for (const item of payload) {
        if (!allowed.has(String(item.studentId))) continue;
        await client.query(
          `INSERT INTO preform_one_comments (student_id, year, comment_type, comment_text)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (student_id, year, comment_type)
           DO UPDATE SET comment_text = EXCLUDED.comment_text, updated_at = CURRENT_TIMESTAMP`,
          [item.studentId, year, commentType, item.text]
        );
        saved += 1;
      }
      return saved;
    });

    res.json({ success: true, saved: result, failed: payload.length - result });
  } catch (error) {
    console.error('Error bulk-saving Pre-Form One comments:', error);
    sendError(res, error, 500);
  }
});

// List Tabia na Mwenendo evaluations for a year as { studentId: { code: grade } }.
router.get('/:year/tabia-mwenendo', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const result = await query(
      'SELECT student_id, criterion, evaluation FROM preform_one_tabia_mwenendo WHERE year = $1',
      [year]
    );

    const evaluations = {};
    result.rows.forEach((row) => {
      const sid = String(row.student_id);
      if (!evaluations[sid]) evaluations[sid] = {};
      evaluations[sid][row.criterion] = row.evaluation;
    });

    res.json({ success: true, evaluations });
  } catch (error) {
    console.error('Error fetching Pre-Form One tabia mwenendo:', error);
    sendError(res, error, 500);
  }
});

// Batch upsert Tabia na Mwenendo evaluations. `replaceScope` wipes the year
// first (CSV upload wins); otherwise the supplied rows are merged.
router.post('/:year/tabia-mwenendo', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const evaluations = Array.isArray(req.body?.evaluations) ? req.body.evaluations : [];
    const replaceScope = req.body?.replaceScope === true;
    if (evaluations.length === 0 && !replaceScope) {
      return sendError(res, clientError('No evaluations provided'), 400);
    }

    const payload = evaluations
      .map((item) => ({
        studentId: parseInt(item?.student_id ?? item?.student_index, 10),
        criterion: String(item?.criterion ?? '').trim(),
        evaluation: String(item?.evaluation ?? '').trim().toUpperCase(),
      }))
      .filter((item) => item.studentId && !Number.isNaN(item.studentId));

    const saved = await withTransaction(async (client) => {
      const ids = [...new Set(payload.map((item) => item.studentId))];
      let allowed = new Set();
      if (ids.length > 0) {
        const rows = await client.query(
          'SELECT id FROM preform_one_students WHERE year = $1 AND id = ANY($2::int[])',
          [year, ids]
        );
        allowed = new Set(rows.rows.map((row) => String(row.id)));
      }

      if (replaceScope) {
        await client.query('DELETE FROM preform_one_tabia_mwenendo WHERE year = $1', [year]);
      }

      let count = 0;
      for (const item of payload) {
        if (!allowed.has(String(item.studentId))) continue;
        if (!item.criterion || !PRE_FORM_ONE_TABIA_GRADES.has(item.evaluation)) continue;
        await client.query(
          `INSERT INTO preform_one_tabia_mwenendo (student_id, year, criterion, evaluation)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (student_id, year, criterion)
           DO UPDATE SET evaluation = EXCLUDED.evaluation, updated_at = CURRENT_TIMESTAMP`,
          [item.studentId, year, item.criterion, item.evaluation]
        );
        count += 1;
      }
      return count;
    });

    res.json({ success: true, saved });
  } catch (error) {
    console.error('Error saving Pre-Form One tabia mwenendo:', error);
    sendError(res, error, 500);
  }
});

// O-Level class grades (per student) used for the comment auto-fill helpers.
// Reads the saved continuing results so the grade matches the printed report.
router.get('/:year/class-grades', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const result = await query(
      'SELECT student_id, grade, average FROM preform_one_continuing_results WHERE year = $1',
      [year]
    );

    const grades = {};
    const averages = {};
    result.rows.forEach((row) => {
      const sid = String(row.student_id);
      grades[sid] = row.grade || '';
      averages[sid] = row.average == null ? null : Number(row.average);
    });

    res.json({ success: true, grades, averages });
  } catch (error) {
    console.error('Error fetching Pre-Form One class grades:', error);
    sendError(res, error, 500);
  }
});

// ---------------------------------------------------------------------------
// Pre-Form One fees announcements + individual debt.
//
// Pre-Form One has no streams or terms and its report is a single end-of-year
// card, so fees announcements are stored once per year (term 'Second Term')
// and debts are keyed by the student's admission number (adm_no), which is the
// same stable identity used by Forms I–VI. Both reuse the shared
// fees_announcements / individual_debt tables with level 'PRE-FORM ONE'.
// ---------------------------------------------------------------------------
const PRE_FORM_ONE_FEES_LEVEL = 'PRE-FORM ONE';
const PRE_FORM_ONE_FEES_STREAM = 'NA';
const PRE_FORM_ONE_FEES_TERM = 'Second Term';
const PRE_FORM_ONE_ANNOUNCEMENT_SLOTS = 10;

function parsePreFormOneDebtAmount(raw) {
  if (raw == null || String(raw).trim() === '') return 0;
  const value = parseFloat(raw);
  return Number.isFinite(value) ? value : NaN;
}

// List the fees announcement slots for a year as { "1": text, ... }.
router.get('/:year/fees-announcements', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const result = await query(
      `SELECT announcement_index, announcement_text
         FROM fees_announcements
        WHERE UPPER(TRIM(level)) = $1 AND UPPER(TRIM(stream)) = $2 AND year = $3 AND term = $4
        ORDER BY announcement_index`,
      [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, PRE_FORM_ONE_FEES_TERM]
    );

    const announcements = {};
    result.rows.forEach((row) => {
      if (row.announcement_index == null) return;
      announcements[String(row.announcement_index)] = row.announcement_text || '';
    });

    res.json({ success: true, announcements });
  } catch (error) {
    console.error('Error fetching Pre-Form One fees announcements:', error);
    sendError(res, error, 500);
  }
});

// Save the 10 fees announcement slots for a year. Empty slots are deleted.
router.post('/:year/fees-announcements', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const announcements = req.body?.announcements;
    if (!announcements || typeof announcements !== 'object' || Array.isArray(announcements)) {
      return sendError(res, clientError('announcements object is required'), 400);
    }

    await withTransaction(async (client) => {
      for (let i = 1; i <= PRE_FORM_ONE_ANNOUNCEMENT_SLOTS; i += 1) {
        const index = String(i);
        const text = announcements[index] == null ? '' : String(announcements[index]).trim();

        if (text === '') {
          await client.query(
            `DELETE FROM fees_announcements
              WHERE UPPER(TRIM(level)) = $1 AND UPPER(TRIM(stream)) = $2 AND year = $3 AND term = $4 AND announcement_index = $5`,
            [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, PRE_FORM_ONE_FEES_TERM, index]
          );
          continue;
        }

        await client.query(
          `INSERT INTO fees_announcements (level, stream, year, term, announcement_index, announcement_text)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (level, stream, year, term, announcement_index)
           DO UPDATE SET announcement_text = EXCLUDED.announcement_text, updated_at = NOW()`,
          [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, PRE_FORM_ONE_FEES_TERM, index, text]
        );
      }
    });

    try {
      require('../utils/publicChatContext').clearPublicChatContextCache();
    } catch {
      /* cache invalidation is best-effort */
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Error saving Pre-Form One fees announcements:', error);
    sendError(res, error, 500);
  }
});

// List Pre-Form One students with their debt records for a year.
router.get('/:year/debts', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const studentsResult = await query(
      `SELECT id, admission_number, serial_number, first_name, middle_name, surname, sex, year, parish
         FROM preform_one_students
        WHERE year = $1
        ORDER BY first_name ASC, middle_name ASC NULLS LAST, surname ASC`,
      [year]
    );

    // Debts are stored against the student's admission number (adm_no); the UI still
    // keys them by the Pre-Form One student id, so translate on the way out.
    const debtsResult = await query(
      `SELECT adm_no, amount, description, due_date, status
         FROM individual_debt
        WHERE UPPER(TRIM(level)) = $1 AND UPPER(TRIM(stream)) = $2 AND year = $3
          AND adm_no IS NOT NULL`,
      [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year]
    );

    const studentIdByAdmNo = new Map(
      studentsResult.rows.map((s) => [String(s.admission_number), String(s.id)])
    );

    const debts = {};
    debtsResult.rows.forEach((row) => {
      const studentId = studentIdByAdmNo.get(String(row.adm_no));
      if (!studentId) return;
      debts[studentId] = {
        amount: row.amount == null ? 0 : Number(row.amount),
        description: row.description || '',
        due_date: row.due_date || '',
        status: row.status || 'Outstanding',
      };
    });

    res.json({ success: true, students: studentsResult.rows, debts });
  } catch (error) {
    console.error('Error fetching Pre-Form One debts:', error);
    sendError(res, error, 500);
  }
});

// Save (or clear) one student's debt. An amount of 0 with no description clears it.
router.post('/:year/debts', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const studentId = parseInt(req.body?.student_id, 10);
    if (!studentId || Number.isNaN(studentId)) {
      return sendError(res, clientError('student_id is required'), 400);
    }

    const student = await query(
      'SELECT id, admission_number FROM preform_one_students WHERE id = $1 AND year = $2',
      [studentId, year]
    );
    if (student.rowCount === 0) {
      return sendError(res, clientError('Student not found for this year', 404), 404);
    }

    const admNo = String(student.rows[0].admission_number || '').trim();
    if (!admNo) {
      return sendError(res, clientError('Student has no admission number', 400), 400);
    }

    const amount = parsePreFormOneDebtAmount(req.body?.amount);
    if (Number.isNaN(amount) || amount < 0) {
      return sendError(res, clientError('amount must be a non-negative number'), 400);
    }
    const description = req.body?.description == null ? '' : String(req.body.description);
    const dueDate = req.body?.due_date == null ? '' : String(req.body.due_date);
    const status =
      req.body?.status == null || String(req.body.status).trim() === ''
        ? 'Outstanding'
        : String(req.body.status);

    if (amount === 0 && description.trim() === '') {
      await query(
        `DELETE FROM individual_debt
          WHERE UPPER(TRIM(level)) = $1 AND UPPER(TRIM(stream)) = $2 AND year = $3 AND adm_no = $4`,
        [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, admNo]
      );
      return res.json({ success: true, deleted: true });
    }

    await withTransaction(async (client) => {
      await client.query(
        `DELETE FROM individual_debt
          WHERE UPPER(TRIM(level)) = $1 AND UPPER(TRIM(stream)) = $2 AND year = $3 AND adm_no = $4`,
        [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, admNo]
      );
      await client.query(
        `INSERT INTO individual_debt (level, stream, year, adm_no, amount, description, due_date, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, admNo, amount, description, dueDate, status]
      );
    });

    res.json({ success: true });
  } catch (error) {
    console.error('Error saving Pre-Form One debt:', error);
    sendError(res, error, 500);
  }
});

// Bulk upsert debts (CSV upload). Rows whose student_id is not in the year are skipped.
router.post('/:year/debts/bulk', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const debts = Array.isArray(req.body?.debts) ? req.body.debts : [];
    if (debts.length === 0) {
      return sendError(res, clientError('No debts provided'), 400);
    }

    const payload = debts
      .map((item) => ({
        studentId: parseInt(item?.student_id ?? item?.student_index, 10),
        amount: parsePreFormOneDebtAmount(item?.amount),
        description: item?.description == null ? '' : String(item.description),
        dueDate: item?.due_date == null ? '' : String(item.due_date),
        status:
          item?.status == null || String(item.status).trim() === ''
            ? 'Outstanding'
            : String(item.status),
      }))
      .filter((item) => item.studentId && !Number.isNaN(item.studentId) && !Number.isNaN(item.amount) && item.amount >= 0);

    if (payload.length === 0) {
      return sendError(res, clientError('No valid debt rows provided'), 400);
    }

    const saved = await withTransaction(async (client) => {
      const ids = [...new Set(payload.map((item) => item.studentId))];
      const rows = await client.query(
        'SELECT id, admission_number FROM preform_one_students WHERE year = $1 AND id = ANY($2::int[])',
        [year, ids]
      );
      const admNoById = new Map(
        rows.rows
          .filter((row) => row.admission_number != null && String(row.admission_number).trim() !== '')
          .map((row) => [String(row.id), String(row.admission_number).trim()])
      );

      let count = 0;
      for (const item of payload) {
        const admNo = admNoById.get(String(item.studentId));
        if (!admNo) continue;
        await client.query(
          `DELETE FROM individual_debt
            WHERE UPPER(TRIM(level)) = $1 AND UPPER(TRIM(stream)) = $2 AND year = $3 AND adm_no = $4`,
          [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, admNo]
        );
        if (item.amount === 0 && item.description.trim() === '') continue;
        await client.query(
          `INSERT INTO individual_debt (level, stream, year, adm_no, amount, description, due_date, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, admNo, item.amount, item.description, item.dueDate, item.status]
        );
        count += 1;
      }
      return count;
    });

    res.json({ success: true, saved, failed: payload.length - saved });
  } catch (error) {
    console.error('Error bulk-saving Pre-Form One debts:', error);
    sendError(res, error, 500);
  }
});

// Delete one student's debt.
router.delete('/:year/debts/:studentId', requireAuth, requirePreFormOneYear, async (req, res) => {
  try {
    const year = parsePreFormOneYear(res, req.params.year);
    if (year === null) return;

    const studentId = parseInt(req.params.studentId, 10);
    if (!studentId || Number.isNaN(studentId)) {
      return sendError(res, clientError('Invalid student id'), 400);
    }

    const student = await query(
      'SELECT admission_number FROM preform_one_students WHERE id = $1 AND year = $2',
      [studentId, year]
    );
    const admNo = student.rowCount > 0 ? String(student.rows[0].admission_number || '').trim() : '';
    if (!admNo) {
      return sendError(res, clientError('Student not found for this year', 404), 404);
    }

    await query(
      `DELETE FROM individual_debt
        WHERE UPPER(TRIM(level)) = $1 AND UPPER(TRIM(stream)) = $2 AND year = $3 AND adm_no = $4`,
      [PRE_FORM_ONE_FEES_LEVEL, PRE_FORM_ONE_FEES_STREAM, year, admNo]
    );

    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting Pre-Form One debt:', error);
    sendError(res, error, 500);
  }
});

module.exports = router;


