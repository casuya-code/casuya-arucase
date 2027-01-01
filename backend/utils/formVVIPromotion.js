/**
 * Form V / Form VI promotion: term rollover and Form V → Form VI.
 * DB model: calendar year + term (First Term Jul–Dec, Second Term Jan–Jun).
 */

const { normalizeTerm, getTermMatchValues } = require('./termNormalizer');

const PROMOTION_MODES = {
  TERM_ROLLOVER: 'term_rollover',
  TO_FORM_VI: 'to_form_vi',
};

function validationError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Resolve source/destination class for a promotion mode.
 */
function resolvePromotionTargets({ mode, level, stream, fromYear, fromTerm }) {
  const L = String(level || '').trim().toUpperCase();
  const S = String(stream || '').trim().toUpperCase();
  const y = parseInt(fromYear, 10);
  const term = normalizeTerm(fromTerm);

  if (!Number.isFinite(y)) {
    throw validationError('A valid year is required');
  }
  if (!S) {
    throw validationError('Stream is required');
  }

  if (mode === PROMOTION_MODES.TERM_ROLLOVER) {
    if (L !== 'FORM V' && L !== 'FORM VI') {
      throw validationError('Term rollover is only for FORM V and FORM VI');
    }
    if (term !== 'First Term') {
      throw validationError('Term rollover requires source term First Term');
    }
    return {
      from: { level: L, stream: S, year: y, term },
      to: { level: L, stream: S, year: y + 1, term: 'Second Term' },
      label: `${L} ${S}: ${y} First Term → ${y + 1} Second Term`,
    };
  }

  if (mode === PROMOTION_MODES.TO_FORM_VI) {
    if (L !== 'FORM V') {
      throw validationError('Form VI promotion requires source level FORM V');
    }
    if (term !== 'Second Term') {
      throw validationError('Form VI promotion requires source term Second Term');
    }
    return {
      from: { level: L, stream: S, year: y, term },
      to: { level: 'FORM VI', stream: S, year: y, term: 'First Term' },
      label: `FORM V ${S} ${y} Second Term → FORM VI ${S} ${y} First Term`,
    };
  }

  throw validationError(`Unknown promotion mode: ${mode}`);
}

async function fetchSourceStudents(queryFn, from, termValues) {
  const placeholders = termValues.map((_, i) => `$${4 + i}`).join(', ');
  const params = [from.level, from.stream, from.year, ...termValues];
  const result = await queryFn(
    `SELECT adm_no, first_name, middle_name, surname, sex, level, stream, year, term, com, status
     FROM students
     WHERE level = $1 AND stream = $2 AND year = $3 AND term IN (${placeholders})
     ORDER BY first_name, middle_name NULLS LAST, surname`,
    params
  );
  return result.rows;
}

async function fetchDestinationAdmNos(queryFn, to, termValues) {
  const placeholders = termValues.map((_, i) => `$${4 + i}`).join(', ');
  const params = [to.level, to.stream, to.year, ...termValues];
  const result = await queryFn(
    `SELECT DISTINCT adm_no FROM students
     WHERE level = $1 AND stream = $2 AND year = $3 AND term IN (${placeholders})`,
    params
  );
  return new Set(result.rows.map((row) => row.adm_no));
}

async function copyClassSubjectsAndTeachers(queryFn, from, to) {
  const subRows = await queryFn(
    `SELECT subject_code, subject_name, subject_abbreviation FROM subjects
     WHERE level = $1 AND stream = $2 AND year = $3`,
    [from.level, from.stream, from.year]
  );
  if (subRows.rows.length > 0) {
    await queryFn(
      `INSERT INTO subjects (level, stream, year, subject_code, subject_name, subject_abbreviation)
       SELECT $1, $2, $3, s.subject_code, s.subject_name, s.subject_abbreviation
       FROM subjects s
       WHERE s.level = $7 AND s.stream = $8 AND s.year = $9
         AND NOT EXISTS (
           SELECT 1 FROM subjects t
           WHERE t.level = $4 AND t.stream = $5 AND t.year = $6
             AND t.subject_code = s.subject_code
         )`,
      [
        to.level, to.stream, to.year,
        to.level, to.stream, to.year,
        from.level, from.stream, from.year,
      ]
    );
  }

  const teachRows = await queryFn(
    `SELECT subject_code, teacher_name, teacher_signature FROM subject_teachers
     WHERE level = $1 AND stream = $2 AND year = $3`,
    [from.level, from.stream, from.year]
  );
  if (teachRows.rows.length > 0) {
    await queryFn(
      `INSERT INTO subject_teachers (level, stream, year, subject_code, teacher_name, teacher_signature)
       SELECT $1, $2, $3, s.subject_code, s.teacher_name, s.teacher_signature
       FROM subject_teachers s
       WHERE s.level = $7 AND s.stream = $8 AND s.year = $9
         AND NOT EXISTS (
           SELECT 1 FROM subject_teachers t
           WHERE t.level = $4 AND t.stream = $5 AND t.year = $6
             AND t.subject_code = s.subject_code
         )`,
      [
        to.level, to.stream, to.year,
        to.level, to.stream, to.year,
        from.level, from.stream, from.year,
      ]
    );
  }
}

async function getExistingSession(queryFn, mode, from) {
  const result = await queryFn(
    `SELECT * FROM form_vvi_promotion_sessions
     WHERE mode = $1 AND from_level = $2 AND from_stream = $3 AND from_year = $4 AND from_term = $5
     LIMIT 1`,
    [mode, from.level, from.stream, from.year, from.term]
  );
  return result.rows[0] || null;
}

async function buildPreview(query, params) {
  const { mode, level, stream, year, term } = params;
  const targets = resolvePromotionTargets({
    mode,
    level,
    stream,
    fromYear: year,
    fromTerm: term,
  });
  const fromTermValues = getTermMatchValues(targets.from.term);
  const toTermValues = getTermMatchValues(targets.to.term);

  const students = await fetchSourceStudents(query, targets.from, fromTermValues);
  const session = await getExistingSession(query, mode, targets.from);
  const existingAtDestination = await fetchDestinationAdmNos(query, targets.to, toTermValues);

  const preview = students.map((s) => ({
    ...s,
    already_at_destination: existingAtDestination.has(s.adm_no),
  }));

  const toPromote = preview.filter((s) => !s.already_at_destination);

  return {
    mode,
    label: targets.label,
    from: targets.from,
    to: targets.to,
    students: preview,
    total: preview.length,
    to_promote_count: toPromote.length,
    already_at_destination_count: preview.length - toPromote.length,
    session_completed: !!session,
    session,
  };
}

async function executePromotion(query, withTransaction, params, username) {
  const { mode, level, stream, year, term, excluded_adm_nos = [] } = params;
  const targets = resolvePromotionTargets({
    mode,
    level,
    stream,
    fromYear: year,
    fromTerm: term,
  });

  const existing = await getExistingSession(query, mode, targets.from);
  if (existing) {
    const err = new Error('This promotion has already been run for this class and term');
    err.status = 400;
    throw err;
  }

  const fromTermValues = getTermMatchValues(targets.from.term);
  const toTermValues = getTermMatchValues(targets.to.term);
  const excluded = new Set((excluded_adm_nos || []).map(String));
  const promotedBy = username || 'system';

  let promotedCount = 0;
  let skippedCount = 0;
  let excludedCount = 0;
  let totalStudents = 0;

  await withTransaction(async (client) => {
    const q = (text, params) => client.query(text, params);
    const lockKey = `form-vvi-promotion:${mode}:${targets.from.level}:${targets.from.stream}:${targets.from.year}:${targets.from.term}`;
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);

    const existingInTx = await getExistingSession(q, mode, targets.from);
    if (existingInTx) {
      const err = new Error('This promotion has already been run for this class and term');
      err.status = 400;
      throw err;
    }

    const students = await fetchSourceStudents(q, targets.from, fromTermValues);
    totalStudents = students.length;

    // Same admission number can appear more than once through legacy term labels.
    const byAdm = new Map();
    for (const student of students) {
      byAdm.set(String(student.adm_no), student);
    }
    const uniqueStudents = Array.from(byAdm.values());

    const existingAtDestination = await fetchDestinationAdmNos(q, targets.to, toTermValues);
    const toInsert = [];
    for (const student of uniqueStudents) {
      if (excluded.has(String(student.adm_no))) {
        excludedCount += 1;
        continue;
      }
      if (existingAtDestination.has(student.adm_no)) {
        skippedCount += 1;
        continue;
      }
      toInsert.push(student);
    }

    if (toInsert.length === 0) {
      throw validationError('No students available to promote for this class and term');
    }

    await copyClassSubjectsAndTeachers(q, targets.from, targets.to);

    const admNos = toInsert.map((s) => String(s.adm_no));
    const firstNames = toInsert.map((s) => s.first_name);
    const middleNames = toInsert.map((s) => s.middle_name || null);
    const surnames = toInsert.map((s) => s.surname);
    const sexes = toInsert.map((s) => s.sex);
    const comDefault =
      targets.to.level === 'FORM V' || targets.to.level === 'FORM VI'
        ? targets.to.stream
        : null;
    const coms = toInsert.map((s) => s.com || null);

    // Batch insert / upsert destination rows in one round trip.
    await q(
      `INSERT INTO students (adm_no, first_name, middle_name, surname, sex, level, stream, year, term, com, status)
       SELECT t.adm_no, t.first_name, t.middle_name, t.surname, t.sex, $1, $2, $3, $4, COALESCE(t.com, $5), 'ACTIVE'
       FROM unnest($6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
         AS t(adm_no, first_name, middle_name, surname, sex, com)
       ON CONFLICT (adm_no, level, stream, year, term)
       DO UPDATE SET
         first_name = EXCLUDED.first_name,
         middle_name = EXCLUDED.middle_name,
         surname = EXCLUDED.surname,
         sex = EXCLUDED.sex,
         com = COALESCE(EXCLUDED.com, students.com),
         status = EXCLUDED.status`,
      [
        targets.to.level,
        targets.to.stream,
        targets.to.year,
        targets.to.term,
        comDefault,
        admNos,
        firstNames,
        middleNames,
        surnames,
        sexes,
        coms,
      ]
    );

    // Mark the source (old) student rows as PROMOTED so reports exclude them.
    await q(
      `UPDATE students SET status = 'PROMOTED'
       WHERE adm_no = ANY($1::text[]) AND level = $2 AND stream = $3 AND year = $4
         AND term = ANY($5::text[])`,
      [admNos, targets.from.level, targets.from.stream, targets.from.year, fromTermValues]
    );

    const fullNames = toInsert.map(
      (s) => `${s.first_name} ${s.middle_name || ''} ${s.surname}`.trim()
    );
    await q(
      `INSERT INTO student_history (
         adm_no, full_name, current_level, current_stream, current_year,
         previous_level, previous_stream, previous_year, promoted_by, promotion_type
       )
       SELECT t.adm_no, t.full_name, $1, $2, $3, $4, $5, $6, $7, $8
       FROM unnest($9::text[], $10::text[]) AS t(adm_no, full_name)
       ON CONFLICT (adm_no, current_level, current_stream, current_year) DO NOTHING`,
      [
        targets.to.level,
        targets.to.stream,
        targets.to.year,
        targets.from.level,
        targets.from.stream,
        targets.from.year,
        promotedBy,
        mode,
        admNos,
        fullNames,
      ]
    );

    promotedCount = toInsert.length;

    await client.query(
      `INSERT INTO form_vvi_promotion_sessions (
         mode, from_level, from_stream, from_year, from_term,
         to_level, to_stream, to_year, to_term,
         total_students, promoted_count, skipped_count, excluded_count, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        mode,
        targets.from.level,
        targets.from.stream,
        targets.from.year,
        targets.from.term,
        targets.to.level,
        targets.to.stream,
        targets.to.year,
        targets.to.term,
        totalStudents,
        promotedCount,
        skippedCount,
        excludedCount,
        promotedBy,
      ]
    );
  });

  return {
    message: `${targets.label}: ${promotedCount} student(s) promoted, ${skippedCount} already existed, ${excludedCount} excluded`,
    promoted_count: promotedCount,
    skipped_count: skippedCount,
    excluded_count: excludedCount,
    to: targets.to,
  };
}

module.exports = {
  PROMOTION_MODES,
  normalizeTerm,
  resolvePromotionTargets,
  buildPreview,
  executePromotion,
};
