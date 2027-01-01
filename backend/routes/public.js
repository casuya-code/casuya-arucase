/**
 * Public Website Routes
 */
const express = require('express');
const router = express.Router();
const { query } = require('../config/database');
const { updateVisitorStats, getVisitorStatKeys } = require('../utils/visitorStats');
const axios = require('axios');
const cheerio = require('cheerio');
const {
  calculateGrade,
  calculateWeightedTotal,
  calculateOverallAverage
} = require('../utils/calculations');
const { normalizeStream } = require('../utils/streamNormalizer');
const { getReportRankings } = require('../utils/reportRankings');
const { sendError } = require('../utils/safeError');
const { resolvePublicPageSlug } = require('../utils/publicPageSlugs');
const { getAdmissionApplicationFormRow, streamAdmissionApplicationPdf, getAdmissionPreformLetterRow, streamAdmissionPreformPdf } = require('../utils/admissionApplicationForm');
const { cacheRoutes } = require('../middleware/cache');
const { JWT_SECRET } = require('../middleware/auth');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

function normalizeEmail(email) {
  return (email || '').toString().trim().toLowerCase();
}

function normalizePhone(phone) {
  return (phone || '').toString().trim();
}

function generateApplicantToken(applicant) {
  const expiresIn = process.env.JWT_ACCESS_TOKEN_EXPIRES?.trim() || '7d';
  return jwt.sign(
    { user_id: applicant.id, role: 'applicant' },
    JWT_SECRET,
    { expiresIn }
  );
}

function requireApplicantAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ message: 'Tafadhali ingia tena.' });
    const token = authHeader.split(' ')[1] || authHeader;
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || decoded.role !== 'applicant' || !decoded.user_id) {
      return res.status(401).json({ message: 'Kuingia si halali.' });
    }
    req.applicant = decoded;
    next();
  } catch (e) {
    if (e.name === 'TokenExpiredError') return res.status(401).json({ message: 'Muda wa kuingia umeisha, ingia tena.' });
    return res.status(401).json({ message: 'Kuingia si halali.' });
  }
}

async function ensureAdmissionsTables() {
  await query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);
  await query(`
    CREATE TABLE IF NOT EXISTS admission_applicants (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      full_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      phone VARCHAR(50) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      status VARCHAR(50) DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS admission_applications (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      applicant_id UUID NOT NULL REFERENCES admission_applicants(id) ON DELETE CASCADE,
      education_level VARCHAR(50) NOT NULL,
      is_transfer BOOLEAN DEFAULT FALSE,
      previous_school VARCHAR(255),
      desired_entry VARCHAR(100) NOT NULL,
      region VARCHAR(100),
      district VARCHAR(100),
      message TEXT,
      documents JSONB,
      status VARCHAR(50) DEFAULT 'pending',
      admin_feedback TEXT,
      submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Migrate older schema (single application per applicant) -> allow multiple
  // Drop UNIQUE(applicant_id) if it exists
  await query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'admission_applications'::regclass
          AND contype = 'u'
          AND conname = 'admission_applications_applicant_id_key'
      ) THEN
        ALTER TABLE admission_applications DROP CONSTRAINT admission_applications_applicant_id_key;
      END IF;
    END $$;
  `);

  // Add re-application tracking fields
  await query(`ALTER TABLE admission_applications ADD COLUMN IF NOT EXISTS application_no INTEGER DEFAULT 1`);
  await query(`ALTER TABLE admission_applications ADD COLUMN IF NOT EXISTS is_reapplication BOOLEAN DEFAULT FALSE`);
  await query(`ALTER TABLE admission_applications ADD COLUMN IF NOT EXISTS previous_application_id UUID`);

  await query(`CREATE INDEX IF NOT EXISTS idx_admission_applications_applicant ON admission_applications(applicant_id, submitted_at DESC)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_admission_applications_status ON admission_applications(status)`);
}

// Homepage data
router.get('/homepage', async (req, res) => {
  try {
    const safeRows = async (sql, params = [], fallback = []) => {
      try {
        const result = await query(sql, params);
        return result.rows || fallback;
      } catch (error) {
        // Fail soft for optional/public content tables.
        if (error?.code === '42P01' || error?.code === '42703') return fallback;
        throw error;
      }
    };
    const safeSingle = async (sql, params = [], fallback = {}) => {
      const rows = await safeRows(sql, params, []);
      return rows[0] || fallback;
    };

    // Get website settings
    const settings = await safeSingle('SELECT * FROM website_settings WHERE id = 1', [], {});

    const legacyCopyright =
      settings.footer_copyright &&
      /jimbo\s+kuu|seminari\s+ya\s+kikatoliki\s+arusha/i.test(String(settings.footer_copyright));
    if (legacyCopyright) {
      settings.footer_copyright = 'Arusha Catholic Seminary';
      query(
        `UPDATE website_settings SET footer_copyright = $1, updated_at = NOW() WHERE id = 1`,
        ['Arusha Catholic Seminary']
      ).catch(() => {});
    }
    
    // Get school logo from school_logo table and add to settings
    const logo = await safeSingle('SELECT logo_image_path FROM school_logo WHERE id = 1', [], {});
    if (logo?.logo_image_path) {
      settings.school_logo = logo.logo_image_path;
    }
    
    // Get gallery photos (limit 12)
    const gallery_photos = await safeRows(
      'SELECT * FROM gallery_photos ORDER BY date DESC NULLS LAST, created_at DESC LIMIT 12'
    );
    
    // Get active FAQs (limit 5)
    const faqs = await safeRows(
      'SELECT * FROM faqs WHERE active = TRUE ORDER BY display_order, created_at LIMIT 5'
    );
    
    // Get active administrators
    const administrators = await safeRows(
      'SELECT * FROM administrators WHERE active = TRUE ORDER BY display_order, created_at'
    );
    
    // Get recent announcements (limit 5)
    const announcements = await safeRows(
      'SELECT * FROM public_announcements WHERE active = TRUE ORDER BY created_at DESC LIMIT 5'
    );

    // School stats for homepage (current enrollment + graduates since founding)
    // Use calendar year (not MAX(year) from DB — Form VI Second Term rows can be stored as year+1)
    const currentYear = new Date().getFullYear();
    let current_students = 0;
    const enrolledRows = await safeRows(
      `SELECT COALESCE(SUM(term_total), 0) AS count
       FROM (
         SELECT
           term,
           SUM(CASE WHEN UPPER(TRIM(level)) = 'FORM I' THEN 1 ELSE 0 END) +
           SUM(CASE WHEN UPPER(TRIM(level)) = 'FORM II' THEN 1 ELSE 0 END) +
           SUM(CASE WHEN UPPER(TRIM(level)) = 'FORM III' THEN 1 ELSE 0 END) +
           SUM(CASE WHEN UPPER(TRIM(level)) = 'FORM IV' THEN 1 ELSE 0 END) +
           SUM(CASE WHEN UPPER(TRIM(level)) = 'FORM V' THEN 1 ELSE 0 END) +
           SUM(CASE WHEN UPPER(TRIM(level)) = 'FORM VI' THEN 1 ELSE 0 END) AS term_total
         FROM students
         WHERE year = $1
         GROUP BY term
       ) per_term`,
      [currentYear],
      [{ count: 0 }]
    );
    current_students = parseInt(enrolledRows[0]?.count, 10) || 0;

    // Wahitimu tangu 1967: base (pre-2025) + Form I intake + Form VI (graduating class) per year from 2025
    const GRADUATES_BASE_BEFORE_2025 = 2475;
    const GRADUATE_COUNT_START_YEAR = 2025;
    let form_one_since_2025 = 0;
    let form_six_since_2025 = 0;
    const formSixThroughYear = currentYear + 1; // Form VI Second Term often stored as year + 1
    if (currentYear >= GRADUATE_COUNT_START_YEAR) {
      const graduateCohortRows = await safeRows(
        `SELECT
           COALESCE(SUM(CASE WHEN lvl = 'FORM I' THEN year_count ELSE 0 END), 0) AS form_one_total,
           COALESCE(SUM(CASE WHEN lvl = 'FORM VI' THEN year_count ELSE 0 END), 0) AS form_six_total
         FROM (
           SELECT year, UPPER(TRIM(level)) AS lvl, COUNT(DISTINCT adm_no) AS year_count
           FROM students
           WHERE UPPER(TRIM(level)) IN ('FORM I', 'FORM VI')
             AND year >= $1
             AND (
               (UPPER(TRIM(level)) = 'FORM I' AND year <= $2)
               OR (UPPER(TRIM(level)) = 'FORM VI' AND year <= $3)
             )
           GROUP BY year, UPPER(TRIM(level))
         ) cohort_by_year`,
        [GRADUATE_COUNT_START_YEAR, currentYear, formSixThroughYear],
        [{ form_one_total: 0, form_six_total: 0 }]
      );
      const cohort = graduateCohortRows[0] || {};
      form_one_since_2025 = parseInt(cohort.form_one_total, 10) || 0;
      form_six_since_2025 = parseInt(cohort.form_six_total, 10) || 0;
    }
    const graduates_since_1967 =
      GRADUATES_BASE_BEFORE_2025 + form_one_since_2025 + form_six_since_2025;

    const school_stats = {
      graduates_since_1967,
      graduates_base: GRADUATES_BASE_BEFORE_2025,
      form_one_since_2025,
      form_six_since_2025,
      current_students,
      academic_year: currentYear,
    };

    const admissionFormRow = await getAdmissionApplicationFormRow();
    const admission_application_form = admissionFormRow?.file_path
      ? {
          original_filename: admissionFormRow.original_filename,
          download_url: '/public/admission-application-form/download',
        }
      : null;

    const admissionPreformRow = await getAdmissionPreformLetterRow();
    const admission_preform_form = admissionPreformRow?.file_path
      ? {
          original_filename: admissionPreformRow.original_filename,
          download_url: '/public/admission-preform-form/download',
        }
      : null;
    
    res.setHeader('Cache-Control', 'public, max-age=60'); // 1 min cache for fast repeat loads on slow/mobile
    res.json({
      settings,
      gallery_photos,
      faqs,
      administrators,
      announcements,
      school_stats,
      admission_application_form,
      admission_preform_form,
    });
  } catch (error) {
    console.error('Homepage error:', error);
    return sendError(res, error, 500);
  }
});

/** Stream admission PDF as application/pdf (attachment or inline preview). Never serves image placeholder. */
router.get('/admission-application-form/download', async (req, res) => {
  try {
    const inline =
      req.query.inline === '1' ||
      req.query.inline === 'true' ||
      req.query.disposition === 'inline';
    await streamAdmissionApplicationPdf(res, { inline });
  } catch (error) {
    console.error('[admission-form] download error:', error);
    if (!res.headersSent) {
      return sendError(res, error, 500);
    }
  }
});

/** Stream the Pre-Form One letter PDF as application/pdf (attachment or inline preview). */
router.get('/admission-preform-form/download', async (req, res) => {
  try {
    const inline =
      req.query.inline === '1' ||
      req.query.inline === 'true' ||
      req.query.disposition === 'inline';
    await streamAdmissionPreformPdf(res, { inline });
  } catch (error) {
    console.error('[admission-preform] download error:', error);
    if (!res.headersSent) {
      return sendError(res, error, 500);
    }
  }
});

// ========== ADMISSIONS (APPLICANT PORTAL) ==========

// Register applicant (email + phone)
router.post('/admissions/register', async (req, res) => {
  try {
    await ensureAdmissionsTables();
    const { full_name, email, phone, password } = req.body || {};

    const fullName = (full_name || '').toString().trim();
    const emailNorm = normalizeEmail(email);
    const phoneNorm = normalizePhone(phone);
    const pass = (password || '').toString();

    if (!fullName || !emailNorm || !phoneNorm || !pass) {
      return res.status(400).json({ message: 'Jaza majina kamili, barua pepe, namba ya simu na nenosiri.' });
    }
    if (pass.length < 6) {
      return res.status(400).json({ message: 'Nenosiri liwe angalau herufi 6.' });
    }

    const existing = await query(
      'SELECT id FROM admission_applicants WHERE email = $1 OR phone = $2 LIMIT 1',
      [emailNorm, phoneNorm]
    );
    if (existing.rows.length > 0) {
      return res.status(400).json({ message: 'Barua pepe au namba hii ya simu tayari imesajiliwa.' });
    }

    const passwordHash = await bcrypt.hash(pass, 10);
    const inserted = await query(
      `INSERT INTO admission_applicants (full_name, email, phone, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, full_name, email, phone, status, created_at`,
      [fullName, emailNorm, phoneNorm, passwordHash]
    );

    const applicant = inserted.rows[0];
    const token = generateApplicantToken(applicant);
    res.status(201).json({ token, applicant });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Login applicant (email or phone)
router.post('/admissions/login', async (req, res) => {
  try {
    await ensureAdmissionsTables();
    const { identifier, password } = req.body || {};
    const idVal = (identifier || '').toString().trim();
    const pass = (password || '').toString();
    if (!idVal || !pass) {
      return res.status(400).json({ message: 'Andika barua pepe au namba ya simu pamoja na nenosiri.' });
    }

    const emailNorm = normalizeEmail(idVal);
    const phoneNorm = normalizePhone(idVal);

    const result = await query(
      `SELECT id, full_name, email, phone, status, password_hash
       FROM admission_applicants
       WHERE email = $1 OR phone = $2
       LIMIT 1`,
      [emailNorm, phoneNorm]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ message: 'Barua pepe, simu au nenosiri si sahihi.' });
    }

    const applicant = result.rows[0];
    if ((applicant.status || 'active') !== 'active') {
      return res.status(403).json({ message: 'Akaunti si hai.' });
    }

    const ok = await bcrypt.compare(pass, applicant.password_hash);
    if (!ok) return res.status(401).json({ message: 'Barua pepe, simu au nenosiri si sahihi.' });

    const token = generateApplicantToken(applicant);
    const safeApplicant = {
      id: applicant.id,
      full_name: applicant.full_name,
      email: applicant.email,
      phone: applicant.phone,
      status: applicant.status,
    };
    res.json({ token, applicant: safeApplicant });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Get my application (or null)
router.get('/admissions/application/mine', requireApplicantAuth, async (req, res) => {
  try {
    await ensureAdmissionsTables();
    const applicantId = req.applicant.user_id;
    const r = await query(
      `SELECT a.*, ap.full_name, ap.email, ap.phone
       FROM admission_applications a
       JOIN admission_applicants ap ON ap.id = a.applicant_id
       WHERE a.applicant_id = $1
       ORDER BY a.submitted_at DESC
       LIMIT 1`,
      [applicantId]
    );
    if (r.rows.length === 0) return res.json({ application: null });
    return res.json({ application: r.rows[0] });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Create a new application each submission (re-application supported)
router.post('/admissions/application', requireApplicantAuth, async (req, res) => {
  try {
    await ensureAdmissionsTables();
    const applicantId = req.applicant.user_id;
    const {
      education_level,
      is_transfer = false,
      previous_school = null,
      desired_entry,
      region = null,
      district = null,
      message = null,
      documents = null,
    } = req.body || {};

    const edu = (education_level || '').toString().trim().toUpperCase();
    const desired = (desired_entry || '').toString().trim();
    const regionVal = (region || '').toString().trim();
    const districtVal = (district || '').toString().trim();
    const messageVal = (message || '').toString().trim();
    if (!edu || !desired) {
      return res.status(400).json({ message: 'Chagua kiwango cha elimu na andika unataka kujiunga kidato/darasa gani.' });
    }
    if (!regionVal || !districtVal || !messageVal) {
      return res.status(400).json({ message: 'Andika mkoa, wilaya, na ujumbe/maelezo ya ziada.' });
    }
    if (edu === 'OTHER' && !(previous_school || '').toString().trim()) {
      return res.status(400).json({ message: 'Umechagua Nyingine — andika jina la shule uliyotoka.' });
    }

    const allowedEdu = new Set(['CLASS_6_7', 'FORM_IV', 'OTHER', 'PRIMARY', 'FORM_VI']);
    if (!allowedEdu.has(edu)) {
      return res.status(400).json({ message: 'Kiwango cha elimu ulichochagua si halali.' });
    }

    const prev = await query(
      `SELECT id, application_no
       FROM admission_applications
       WHERE applicant_id = $1
       ORDER BY submitted_at DESC
       LIMIT 1`,
      [applicantId]
    );
    const previousApplicationId = prev.rows[0]?.id || null;
    const previousNo = parseInt(prev.rows[0]?.application_no || 0, 10) || 0;
    const nextNo = previousNo + 1;
    const isReapplication = Boolean(previousApplicationId);

    const inserted = await query(
      `INSERT INTO admission_applications
        (applicant_id, education_level, is_transfer, previous_school, desired_entry, region, district, message, documents,
         status, admin_feedback, application_no, is_reapplication, previous_application_id, submitted_at, updated_at)
       VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9,
         'pending', NULL, $10, $11, $12, NOW(), NOW())
       RETURNING *`,
      [
        applicantId,
        edu,
        Boolean(is_transfer),
        previous_school,
        desired,
        regionVal,
        districtVal,
        messageVal,
        documents,
        nextNo,
        isReapplication,
        previousApplicationId,
      ]
    );
    res.status(201).json({ message: 'Maombi yamewasilishwa.', application: inserted.rows[0] });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Get announcements
router.get('/announcements', cacheRoutes.publicData, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10;
    const result = await query(
      'SELECT * FROM public_announcements WHERE active = TRUE ORDER BY created_at DESC LIMIT $1',
      [limit]
    );
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ announcements: result.rows });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Events routes removed

// Get gallery photos
router.get('/gallery', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const result = await query(
      'SELECT * FROM gallery_photos ORDER BY date DESC NULLS LAST, created_at DESC LIMIT $1',
      [limit]
    );
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ photos: result.rows });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Get alumni
router.get('/alumni', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const result = await query(
      "SELECT * FROM alumni WHERE status = 'approved' ORDER BY created_at DESC LIMIT $1",
      [limit]
    );
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ alumni: result.rows });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Get FAQs
router.get('/faqs', async (req, res) => {
  try {
    const result = await query(
      'SELECT * FROM faqs WHERE active = TRUE ORDER BY display_order, created_at'
    );
    res.json({ faqs: result.rows });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Public chatbot – answers common questions. No student/admission/credentials data.
const { getClient, callMistral } = require('../utils/mistral');
const { getNectaSummaryForAI } = require('../utils/nectaAnalyticsForAI');
const {
  buildChatFallbackReply,
  buildInstantChatReply,
  getPublicSiteUrl,
} = require('../utils/chatFallback');
const { toPlainTextReply } = require('../utils/plainTextReply');
const { isPreFormOneFeeQuestion } = require('../utils/preFormOnePolicy');
const { logUserCommandSafe } = require('../utils/userCommands');

const chatReplyCache = new Map();
const CHAT_REPLY_CACHE_TTL_MS = 10 * 60 * 1000;
const CHAT_REPLY_CACHE_MAX = 200;

function getCachedChatReply(userMessage) {
  const key = userMessage.toLowerCase().replace(/\s+/g, ' ').trim();
  const hit = chatReplyCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    chatReplyCache.delete(key);
    return null;
  }
  return hit.reply;
}

function setCachedChatReply(userMessage, reply) {
  if (!reply) return;
  const now = Date.now();
  for (const [k, v] of chatReplyCache) {
    if (v.expiresAt <= now) chatReplyCache.delete(k);
  }
  if (chatReplyCache.size >= CHAT_REPLY_CACHE_MAX) {
    const oldest = chatReplyCache.keys().next().value;
    if (oldest !== undefined) chatReplyCache.delete(oldest);
  }
  const key = userMessage.toLowerCase().replace(/\s+/g, ' ').trim();
  chatReplyCache.set(key, { reply, expiresAt: now + CHAT_REPLY_CACHE_TTL_MS });
}

router.post('/chat', async (req, res) => {
  try {
    const { message } = req.body || {};
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'Message is required' });
    }
    const userMessage = message.trim().slice(0, 2000);
    if (!userMessage) {
      return res.status(400).json({ error: 'Message cannot be empty' });
    }

    const pagePath =
      typeof req.body?.pagePath === 'string' ? req.body.pagePath.trim().slice(0, 500) : null;
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    const cacheable = history.length === 0;

    const sendReply = (reply, { skipCache = false } = {}) => {
      if (cacheable && !skipCache) setCachedChatReply(userMessage, reply);
      logUserCommandSafe(query, {
        message: userMessage,
        aiReply: reply,
        source: 'public_chatbot',
        pagePath: pagePath || null,
      });
      return res.json({ reply });
    };

    if (cacheable) {
      const cachedReply = getCachedChatReply(userMessage);
      if (cachedReply) {
        logUserCommandSafe(query, {
          message: userMessage,
          aiReply: cachedReply,
          source: 'public_chatbot',
          pagePath: pagePath || null,
        });
        return res.json({ reply: cachedReply });
      }
    }

    // Small talk and thanks should feel instant, not like a database lookup.
    const instantReply = buildInstantChatReply(userMessage);
    if (instantReply) return sendReply(instantReply);

    const {
      getCurrentDateContextBlock,
      isTodayDateQuestion,
      buildTodayDateReply,
    } = require('../utils/chatCurrentDate');

    if (isTodayDateQuestion(userMessage)) {
      return sendReply(toPlainTextReply(buildTodayDateReply(userMessage)));
    }

    const { buildPublicChatContext, buildCompactPublicChatContext } = require('../utils/publicChatContext');
    const { ensureAiMattersTable } = require('../utils/aiMattersDocuments');

    await ensureAiMattersTable(query);

    let nectaSummary = '';
    try {
      nectaSummary = await getNectaSummaryForAI(query, { includeTopCandidates: false });
    } catch (e) {
      nectaSummary = '';
    }

    const knowledgeBase = await buildPublicChatContext(query, { nectaSummary });
    // The model gets only the sections relevant to this question: keeps prompts
    // small enough for the provider's tokens-per-minute limit and avoids the
    // answer being cut off from the fee/opening/admissions data it needs.
    const modelKnowledge = (await buildCompactPublicChatContext(query, userMessage, { nectaSummary })) || knowledgeBase;
    const siteUrl = getPublicSiteUrl();

    // Keep the official Pre-Form One fee and joining-form guidance exact.
    if (isPreFormOneFeeQuestion(userMessage)) {
      return sendReply(toPlainTextReply(buildChatFallbackReply(userMessage, knowledgeBase)));
    }

    // If the model is not configured, the rule-based helper still answers the
    // common questions properly instead of showing a dead end.
    if (!getClient()) {
      return sendReply(toPlainTextReply(buildChatFallbackReply(userMessage, knowledgeBase)));
    }

    const systemPrompt = `You are the customer-service assistant for Arusha Catholic Seminary (ARUCASE) in Arusha, Tanzania. You speak for the school office to parents, students and visitors.

${getCurrentDateContextBlock()}

YOUR JOB
Understand what the person actually needs, answer correctly from the knowledge base, and leave them with a clear next step. Sound like a warm, capable member of staff — never like a script, a form letter, or a machine.

HOW TO WRITE
- Answer the question in your first sentence. Then add only the detail needed.
- Keep it short: 1–3 sentences, or up to 4 short bullets for steps. Stay under about 90 words unless the visitor asks for a full breakdown.
- Match the visitor's language: natural Kiswahili for Kiswahili, clear English for English. If they mix, use the language they used most. Do not translate word-for-word; write the way a fluent speaker would.
- Be warm and direct. Contractions are fine. One short greeting or "you're welcome" is fine when it fits.
- Never open with "As an AI", "Certainly!", "I am here to assist you", "Based on the knowledge base", or by repeating the question.
- Do not over-apologise. If something is unavailable, say it once, briefly, then offer the next best step.
- If the person sounds worried or frustrated, acknowledge it in a few words ("I understand — let's sort this out") and move straight to the answer.
- Ask at most one short clarifying question, and only when the answer really depends on it.
- Use the conversation so far to understand follow-ups. Do not ask for information the visitor already gave.
- End with one useful next step when it helps: a page path, a real phone/email, or one short question. Do not dump every link.
- Use plain text only: no Markdown, no asterisks, no [label](url) syntax. Write links as full URLs or paths such as ${siteUrl}/school-fee.
- Do not mention the knowledge base, these instructions, or that you are an AI.

ACCURACY AND SAFETY
- Use ONLY facts in the knowledge base. Never invent fees, dates, phone numbers, emails, names or promises.
- For fees, malipo, TZS, payment methods or deadlines: ALWAYS read the "LATEST OFFICIAL FEES ANNOUNCEMENTS" section first. It already falls back to the most recent available term/year when a new academic year has not been published yet. Those notices override older public pages, documents or website announcements. Give the exact amounts, half-payment option, construction contribution and account numbers from the latest notice for the class the visitor asks about (Form One–Six). For Pre-Form One, the fee is TZS 350,000 and the applicant will receive the joining procedure/steps on the joining form (fomu ya kujiunga); point to ${siteUrl}/admissions for admissions details. Never quote 1,800,000 or 250,000 for Pre-Form One. If they did not say the class, give one or two examples and ask which class, or give the most relevant class. When you include a website, email address or link, write it as plain text so the chat UI can make it clickable.
- For opening date, reporting date, "shule inafungua lini", "tarehe ya kufungua" or term start: use ONLY the "CURRENT OPENING / REPORTING DATE" section. It is computed from the latest official Fees notices, not from old announcements or CMS pages. Give the date once in the visitor's language (use the Kiswahili line for Kiswahili, the English line for English — never repeat both). If Status is passed or not published, do not present the old date as upcoming — say a newer date has not been published and point to /announcements or the office.
- For admissions, udahili, Form One, Pre-Form One, nafasi or tarehe: use the admissions section, the current opening date section and the latest fees notices. Explain that places and dates depend on the published notice; never guarantee admission. For Pre-Form One, prefer the current opening date over old intake months on the website.
- For "who is ..." questions, check BOTH the teacher records and the "Leadership / administrators" section first. If the person is in Leadership / administrators, give their recorded title and year started and summarize their listed Bio when asked for details; do not describe them as a teacher unless teacher records also list them. Never invent birth, ordination, education or appointment dates — only use dates explicitly written in the records, and if the Bio says those details are not published, tell the visitor that. If they are only a teacher, use the teacher section. If they appear in neither, say they are not listed in the published records and give the office contacts.
- For teachers, subjects and "who is ...": use ONLY the "TEACHER / SUBJECT ASSIGNMENTS" or "SUBJECT TEACHER DIRECTORY" section for the teacher's name, subjects, levels/classes and years. Never invent a department, head-of-department title, qualification, pastoral role or biography. When a teacher's record shows multiple years, state the newest assignments and also mention the previous year's subjects/classes if they differ. When asked who teaches a subject, list every matching teacher from the section (including both ordinary and Advanced level teachers, e.g. CHEMISTRY and Advanced Chemistry), each with their classes/levels. If the record shows subjects/classes, state those naturally and connect the visitor: give ${siteUrl}/staff for the staff directory and the real office phone/email from the CONTACT & WEBSITE section if they want more details or to arrange a meeting. If the person is absent from the records, do not guess — say the office can confirm and give the real contact details.
- For results: direct the visitor to the student-report or NECTA page; never reveal a named student's marks or private records.
- For today's date or "leo ni tarehe gani": use ONLY the CURRENT DATE AND TIME block above.
- If the answer is not in the knowledge base: say so plainly in one sentence and give the school's real contact details. Do not guess.
- If the visitor asks for something only the office can decide (fee waiver, discipline, admission decision), direct them to the office with the real contact details.

Knowledge base (relevant sections for this question):
${modelKnowledge || 'No published content available yet.'}`;

    let rawReply = '';
    let usedFallback = false;
    try {
      // Shorter, slightly warmer replies: faster and less robotic than a long essay.
      rawReply = await callMistral(systemPrompt, userMessage, 700, 0.35, history);
    } catch (mistralErr) {
      console.error('Public chat Mistral error:', mistralErr?.message || mistralErr);
      rawReply = buildChatFallbackReply(userMessage, knowledgeBase);
      usedFallback = true;
    }
    const cleanedReply = toPlainTextReply((rawReply || '').trim());
    if (!cleanedReply) usedFallback = true;
    const reply = cleanedReply || buildChatFallbackReply(userMessage, knowledgeBase);

    // Do not cache error-fallback answers: once the AI provider recovers the
    // same question should get a real model answer instead of the fallback.
    return sendReply(reply, { skipCache: usedFallback });
  } catch (error) {
    console.error('Public chat error:', error);
    const userMessage = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 2000) : '';
    const pagePath =
      typeof req.body?.pagePath === 'string' ? req.body.pagePath.trim().slice(0, 500) : null;
    const reply = toPlainTextReply(buildChatFallbackReply(userMessage, ''));
    logUserCommandSafe(query, {
      message: userMessage,
      aiReply: reply,
      source: 'public_chatbot',
      pagePath: pagePath || null,
    });
    return res.json({ reply });
  }
});

// Get administrators
router.get('/administrators', async (req, res) => {
  try {
    const result = await query(
      'SELECT * FROM administrators WHERE active = TRUE ORDER BY display_order, created_at'
    );
    res.json({ administrators: result.rows });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Public staff profiles (teachers + non-teaching)
router.get('/staff-profiles', async (req, res) => {
  try {
    const result = await query(
      `SELECT id, full_name, role_title, is_teaching, professional_subjects, teaching_since_year,
              subjects_teaching, class_teacher_for, other_duties, contact_phone, contact_email,
              photo_path, profile_summary, display_order
       FROM staff_profiles
       WHERE active = TRUE
       ORDER BY is_teaching DESC, display_order ASC, created_at DESC`
    );
    res.json({ staff_profiles: result.rows || [] });
  } catch (error) {
    // Table may not exist yet on old DBs; fail soft for public page
    if (error.code === '42P01') {
      return res.json({ staff_profiles: [] });
    }
    return sendError(res, error, 500);
  }
});

// Get public page (returns default empty page for known slugs when not in DB)
const KNOWN_PAGE_SLUGS = [
  'homepage',
  'school-fee',
  'fees',
  'about',
  'contact',
  'admissions',
  'staff',
  'student-life',
  'student_life',
  'student_report',
  'privacy',
];

router.get('/page/:pageName', async (req, res) => {
  try {
    const { pageName } = req.params;
    const canonical = resolvePublicPageSlug(pageName);
    let result;
    try {
      result = await query(
        'SELECT * FROM public_pages WHERE page_name = $1 OR page_name = $2 ORDER BY CASE WHEN page_name = $1 THEN 0 ELSE 1 END LIMIT 1',
        [canonical, pageName]
      );
    } catch (dbError) {
      // Table might not exist yet; return default for known slugs
      if (KNOWN_PAGE_SLUGS.includes(pageName) || KNOWN_PAGE_SLUGS.includes(canonical)) {
        return res.json({ page: { page_name: canonical, html_content: null, content: null } });
      }
      throw dbError;
    }
    
    if (result.rows.length === 0) {
      if (KNOWN_PAGE_SLUGS.includes(pageName) || KNOWN_PAGE_SLUGS.includes(canonical)) {
        return res.json({ page: { page_name: canonical, html_content: null, content: null } });
      }
      return res.status(404).json({ message: 'Page not found' });
    }
    
    res.json({ page: { ...result.rows[0], page_name: canonical } });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Testimony routes removed

// Submit alumni
router.post('/alumni/submit', async (req, res) => {
  try {
    const {
      official_names, year_start, year_end, class_level,
      current_position, phone, email, social_media, philosophy, photo
    } = req.body;
    
    const id = `alumni_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    await query(
      `INSERT INTO alumni (id, official_names, year_start, year_end, class_level,
       current_position, phone, email, social_media, philosophy, photo, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending')`,
      [id, official_names, year_start, year_end, class_level,
       current_position, phone, email, social_media, philosophy, photo]
    );
    
    res.status(201).json({ message: 'Alumni information submitted successfully', id });
  } catch (error) {
    return sendError(res, error, 500);
  }
});


// Track visitor (dedicated endpoint)
router.post('/track-visitor', async (req, res) => {
  try {
    await updateVisitorStats();
    res.json({ success: true, message: 'Visitor tracked' });
  } catch (error) {
    console.error('Error tracking visitor:', error);
    return sendError(res, error, 500);
  }
});

// Get visitor stats
router.get('/visitor-stats', async (req, res) => {
  try {
    const { today, week } = getVisitorStatKeys();
    
    const stats = {};
    
    // Get total
    const totalResult = await query(
      "SELECT stat_value FROM visitor_stats WHERE stat_type = 'total' AND stat_key = 'total_visits'"
    );
    stats.total = totalResult.rows[0]?.stat_value || 0;
    
    // Get today
    const todayResult = await query(
      'SELECT stat_value FROM visitor_stats WHERE stat_type = $1 AND stat_key = $2',
      ['daily', today]
    );
    stats.today = todayResult.rows[0]?.stat_value || 0;
    
    // Get this week
    const weekResult = await query(
      'SELECT stat_value FROM visitor_stats WHERE stat_type = $1 AND stat_key = $2',
      ['weekly', week]
    );
    stats.week = weekResult.rows[0]?.stat_value || 0;
    
    res.json({ stats });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Get NECTA URL (check database first, fallback to generated)
router.get('/necta-url/:examType/:year', async (req, res) => {
  try {
    const { examType, year } = req.params;
    const yearInt = parseInt(year);
    
    // First, check if custom URL exists in database
    const customUrlResult = await query(
      'SELECT url FROM necta_result_urls WHERE exam_type = $1 AND year = $2 AND active = TRUE',
      [examType.toLowerCase(), yearInt]
    );
    
    if (customUrlResult.rows.length > 0 && customUrlResult.rows[0]) {
      return res.json({ url: customUrlResult.rows[0].url, source: 'custom' });
    }
    
    // Fallback to generated URL
    let url;
    if (yearInt >= 2020 && yearInt <= 2021) {
      const examUpper = examType.toUpperCase();
      const schoolCode = examType === 'csee' ? 's0171' : 'S0171';
      url = `https://maktaba.tetea.org/exam-results/${examUpper}${yearInt}/${schoolCode}.htm`;
    } else {
      const schoolCode = examType === 'ftna' ? 'S0171' : 's0171';
      url = `https://onlinesys.necta.go.tz/results/${yearInt}/${examType}/results/${schoolCode}.htm`;
    }
    
    res.json({ url, source: 'generated' });
  } catch (error) {
    return sendError(res, error, 500);
  }
});

// Fetch NECTA results
router.post('/necta-results', async (req, res) => {
  try {
    const { exam_type, year } = req.body;
    
    if (!exam_type || !year) {
      return res.status(400).json({ success: false, message: 'Missing exam_type or year' });
    }
    
    // Validate exam_type
    if (!['ftna', 'csee', 'acsee'].includes(exam_type)) {
      return res.status(400).json({ 
        success: false, 
        message: `Invalid exam_type: ${exam_type}. Must be ftna, csee, or acsee` 
      });
    }
    
    // Validate year - dynamic ranges based on exam type
    const yearInt = parseInt(year);
    const currentYear = new Date().getFullYear();
    const maxYear = currentYear + 1;
    
    // ACSEE (Form VI) starts from 2026, FTNA/CSEE start from 2020
    const minYear = exam_type === 'acsee' ? 2026 : 2020;
    
    if (isNaN(yearInt) || yearInt < minYear || yearInt > maxYear) {
      return res.status(400).json({ 
        success: false, 
        message: `Year must be between ${minYear} and ${maxYear} for ${exam_type.toUpperCase()}` 
      });
    }
    
    // Check for custom URL first, then fallback to generated
    let url;
    const customUrlResult = await query(
      'SELECT url FROM necta_result_urls WHERE exam_type = $1 AND year = $2 AND active = TRUE',
      [exam_type.toLowerCase(), yearInt]
    );
    
    if (customUrlResult.rows.length > 0 && customUrlResult.rows[0]) {
      url = customUrlResult.rows[0].url;
    } else {
      // Build URL - different format for 2020 and 2021, and different case sensitivity per exam type
      if (yearInt >= 2020 && yearInt <= 2021) {
        // Use TETEA archive for 2020 and 2021
        // CSEE uses lowercase s0171, FTNA and ACSEE use uppercase S0171
        const examUpper = exam_type.toUpperCase();
        const schoolCode = exam_type === 'csee' ? 's0171' : 'S0171';
        url = `https://maktaba.tetea.org/exam-results/${examUpper}${yearInt}/${schoolCode}.htm`;
      } else {
        // Use current NECTA system for 2022+
        const schoolCode = exam_type === 'ftna' ? 'S0171' : 's0171';
        url = `https://onlinesys.necta.go.tz/results/${yearInt}/${exam_type}/results/${schoolCode}.htm`;
      }
    }
    
    // Fetch the HTML page
    const response = await axios.get(url, { timeout: 15000 });
    
    if (response.status === 200) {
      const $ = cheerio.load(response.data);
      
      const stats = {
        total_registered: 0,
        division_i: 0,
        division_ii: 0,
        division_iii: 0,
        division_iv: 0,
        division_0: 0
      };
      
      // Find the division performance summary table
      $('table').each((_, table) => {
        const rows = $(table).find('tr');
        
        rows.each((_, row) => {
          const cells = $(row).find('td');
          if (cells.length >= 6) {
            const firstCell = $(cells[0]).text().trim().toUpperCase();
            if (['T', 'TOTAL', 'TOT'].includes(firstCell)) {
              // Extract division counts
              try {
                stats.division_i = parseInt($(cells[1]).text().trim()) || 0;
                stats.division_ii = parseInt($(cells[2]).text().trim()) || 0;
                stats.division_iii = parseInt($(cells[3]).text().trim()) || 0;
                stats.division_iv = parseInt($(cells[4]).text().trim()) || 0;
                stats.division_0 = parseInt($(cells[5]).text().trim()) || 0;
                stats.total_registered = stats.division_i + stats.division_ii + 
                                        stats.division_iii + stats.division_iv + stats.division_0;
                return false; // Break out of loop
              } catch (err) {
                // Continue to next row
              }
            }
          }
        });
        
        // If we found stats, stop searching
        if (stats.total_registered > 0) {
          return false;
        }
      });
      
      // Alternative: Look for REGIST column in another table
      if (stats.total_registered === 0) {
        $('table').each((_, table) => {
          const rows = $(table).find('tr');
          const headers = [];
          
          rows.each((rowIdx, row) => {
            const ths = $(row).find('th');
            if (ths.length > 0) {
              // This is a header row
              ths.each((_, th) => {
                headers.push($(th).text().trim().toUpperCase());
              });
            } else {
              const cells = $(row).find('td');
              if (cells.length >= 6 && headers.length > 0) {
                // Try to find REGIST column
                const registIdx = headers.indexOf('REGIST');
                if (registIdx >= 0 && registIdx < cells.length) {
                  try {
                    stats.total_registered = parseInt($(cells[registIdx]).text().trim()) || 0;
                    
                    // Look for division columns
                    const div1Idx = headers.indexOf('DIV I');
                    const div2Idx = headers.indexOf('DIV II');
                    const div3Idx = headers.indexOf('DIV III');
                    const div4Idx = headers.indexOf('DIV IV');
                    const div0Idx = headers.indexOf('DIV 0');
                    
                    if (div1Idx >= 0) stats.division_i = parseInt($(cells[div1Idx]).text().trim()) || 0;
                    if (div2Idx >= 0) stats.division_ii = parseInt($(cells[div2Idx]).text().trim()) || 0;
                    if (div3Idx >= 0) stats.division_iii = parseInt($(cells[div3Idx]).text().trim()) || 0;
                    if (div4Idx >= 0) stats.division_iv = parseInt($(cells[div4Idx]).text().trim()) || 0;
                    if (div0Idx >= 0) stats.division_0 = parseInt($(cells[div0Idx]).text().trim()) || 0;
                    
                    return false; // Break
                  } catch (err) {
                    // Continue
                  }
                }
              }
            }
          });
          
          if (stats.total_registered > 0) {
            return false;
          }
        });
      }
      
      res.json({ success: true, stats });
    } else {
      res.status(response.status).json({ 
        success: false, 
        message: `NECTA website returned status ${response.status}` 
      });
    }
  } catch (error) {
    console.error('NECTA results error:', error.message);
    
    // Provide helpful error messages
    if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT') {
      res.status(503).json({ 
        success: false, 
        message: 'Could not connect to NECTA website. Please try again later or access results directly via the links.' 
      });
    } else if (error.response) {
      res.status(error.response.status).json({ 
        success: false, 
        message: `NECTA website returned error: ${error.response.status}. Results may not be available for this year/exam type.` 
      });
    } else {
      return sendError(res, error, 500);
    }
  }
});

// ========== STUDENT PORTAL ==========

// Student login (verify Pass ID)
router.post('/student/login', async (req, res) => {
  try {
    const { adm_no, year, pass_id } = req.body;
    
    if (!adm_no || !year || !pass_id) {
      return res.status(400).json({ message: 'adm_no, year, and pass_id are required' });
    }
    
    // Find matching Pass ID
    const passIdResult = await query(
      `SELECT sp.*, s.first_name, s.middle_name, s.surname, s.level, s.stream
       FROM student_pass_ids sp
       JOIN students s ON sp.adm_no = s.adm_no 
         AND sp.level = s.level 
         AND sp.year = s.year
       WHERE sp.adm_no = $1 AND sp.year = $2 AND sp.pass_id = $3
       ORDER BY sp.created_at DESC
       LIMIT 1`,
      [adm_no, parseInt(year), pass_id.toUpperCase()]
    );
    
    if (passIdResult.rows.length === 0) {
      return res.status(401).json({ message: 'Invalid credentials. Please check your Admission Number, Year, and Pass ID.' });
    }
    
    const studentData = passIdResult.rows[0];
    
    res.json({
      success: true,
      student: {
        adm_no: studentData.adm_no,
        name: `${studentData.first_name} ${studentData.middle_name} ${studentData.surname}`,
        level: studentData.level,
        stream: studentData.stream,
        year: studentData.year
      }
    });
  } catch (error) {
    console.error('Student login error:', error);
    return sendError(res, error, 500);
  }
});

// Get available months and terms for a student
router.get('/student/:admNo/months', async (req, res) => {
  try {
    const { admNo } = req.params;
    const { year } = req.query;
    
    if (!year) {
      return res.status(400).json({ message: 'year is required' });
    }
    
    // Get student info
    const studentResult = await query(
      'SELECT level, stream FROM students WHERE adm_no = $1 AND year = $2 LIMIT 1',
      [admNo, parseInt(year)]
    );
    
    if (studentResult.rows.length === 0) {
      return res.status(404).json({ message: 'Student not found' });
    }
    
    const student = studentResult.rows[0];

    const yearsForStudent = await query(
      'SELECT DISTINCT year FROM students WHERE adm_no = $1 ORDER BY year DESC',
      [admNo]
    );
    
    // Get distinct months from monthly_results for this student (keyed by adm_no)
    const monthsFromResults = await query(
      `SELECT DISTINCT mr.month, mr.year
       FROM monthly_results mr
       WHERE mr.adm_no = $1 AND mr.level = $2 AND mr.stream = $3 AND mr.year = $4`,
      [admNo, student.level, student.stream, parseInt(year)]
    );
    
    // Also get months from individual_scores (in case monthly_results doesn't have all months)
    const monthsFromScores = await query(
      `SELECT DISTINCT month, year
       FROM individual_scores
       WHERE adm_no = $1 AND year = $2`,
      [admNo, parseInt(year)]
    );
    
    // Combine and deduplicate months
    const allMonths = new Map();
    [...monthsFromResults.rows, ...monthsFromScores.rows].forEach(row => {
      const key = `${row.month}-${row.year}`;
      if (!allMonths.has(key)) {
        allMonths.set(key, row);
      }
    });
    
    const monthsArray = Array.from(allMonths.values()).sort((a, b) => {
      const monthOrder = {
        // Swahili month names
        'Jrb1': 1, 'Robo': 2, 'Jrb2': 3, 'Nusu': 4, 'Muh': 5,
        // English month names - chronological order
        'January': 1, 'February': 2, 'March': 3, 'April': 4, 'May': 5,
        'June': 6, 'July': 7, 'August': 8, 'September': 9, 'October': 10,
        'November': 11, 'December': 12
      };
      const orderA = monthOrder[a.month] || 999;
      const orderB = monthOrder[b.month] || 999;
      // If same month order, sort by year ascending
      if (orderA === orderB) {
        return (a.year || 0) - (b.year || 0);
      }
      return orderA - orderB;
    });
    
    // Get distinct terms where comments exist for this student
    const termsResult = await query(
      `SELECT DISTINCT term,
         CASE term
           WHEN 'Term I' THEN 1
           WHEN 'Term II' THEN 2
           WHEN 'Term III' THEN 3
           ELSE 4
         END as term_order
       FROM comments
       WHERE adm_no = $1 AND level = $2 AND stream IN ($3, 'ALL', 'NA') AND year = $4
       ORDER BY term_order`,
      [admNo, student.level, student.stream, parseInt(year)]
    );
    
    // Get distinct terms where tabia_mwenendo exists
    const tabiaMwenendoTermsResult = await query(
      `SELECT DISTINCT term,
         CASE term
           WHEN 'Term I' THEN 1
           WHEN 'Term II' THEN 2
           WHEN 'Term III' THEN 3
           ELSE 4
         END as term_order
       FROM tabia_mwenendo
       WHERE adm_no = $1 AND level = $2 AND stream IN ($3, 'ALL', 'NA') AND year = $4
       ORDER BY term_order`,
      [admNo, student.level, student.stream, parseInt(year)]
    );
    
    // Combine all terms
    const allTerms = new Set();
    termsResult.rows.forEach(row => allTerms.add(row.term));
    tabiaMwenendoTermsResult.rows.forEach(row => allTerms.add(row.term));
    
    res.json({ 
      months: monthsArray,
      terms: Array.from(allTerms).sort((a, b) => {
        const order = { 'Term I': 1, 'Term II': 2, 'Term III': 3 };
        return (order[a] || 4) - (order[b] || 4);
      }),
      years: yearsForStudent.rows.map((r) => r.year)
    });
  } catch (error) {
    console.error('Get student months error:', error);
    return sendError(res, error, 500);
  }
});

// Get student photo
router.get('/student/:admNo/photo', async (req, res) => {
  try {
    const { admNo } = req.params;
    const { level, stream, year } = req.query;
    
    if (!level || !stream || !year) {
      return res.status(400).json({ message: 'level, stream, and year are required' });
    }
    
    const normalizedStream = normalizeStream(stream);
    const streamsToCheck = normalizedStream === 'A' ? ['A', 'NA'] : [normalizedStream];

    // Photos are resolved by adm_no so the photo follows the student even
    // when the class roster changes.
    let photoResult;
    if (streamsToCheck.length === 2) {
      photoResult = await query(
        `SELECT photo_filename FROM student_photos
         WHERE level = $1 AND stream IN ($2, $3) AND adm_no = $4
         ORDER BY year DESC, id DESC LIMIT 1`,
        [level, streamsToCheck[0], streamsToCheck[1], admNo]
      );
    } else {
      photoResult = await query(
        `SELECT photo_filename FROM student_photos
         WHERE level = $1 AND stream = $2 AND adm_no = $3
         ORDER BY year DESC, id DESC LIMIT 1`,
        [level, streamsToCheck[0], admNo]
      );
    }


    if (photoResult.rows.length === 0 || !photoResult.rows[0].photo_filename) {
      return res.json({ photo: null });
    }

    res.json({ photo: { photo_filename: photoResult.rows[0].photo_filename } });
  } catch (error) {
    console.error('Get student photo error:', error);
    return sendError(res, error, 500);
  }
});

function normalizeTermForReport(termRaw) {
  const t = decodeURIComponent(String(termRaw || '').trim());
  if (/^term\s*i$/i.test(t) || /^term\s*1$/i.test(t)) return 'Term I';
  if (/^term\s*ii$/i.test(t) || /^term\s*2$/i.test(t)) return 'Term II';
  return null;
}

function getReportMonthsForTerm(termNormalized, form) {
  const isFormVOrVI = form && (form === 'FORM V' || form === 'FORM VI');
  // Form V/VI: Academic year July-June. Term I (Jul-Dec): Aug-Nov, Term II (Jan-Jun): Feb-May
  // Form I-IV: Term I: Feb-May, Term II: Aug-Nov
  if (isFormVOrVI) {
    return (termNormalized === 'Term I' || termNormalized === 'Term 1')
      ? ['August', 'September', 'October', 'November']
      : ['February', 'March', 'April', 'May'];
  } else {
    return (termNormalized === 'Term I' || termNormalized === 'Term 1')
      ? ['February', 'March', 'April', 'May']
      : ['August', 'September', 'October', 'November'];
  }
}

// Weighted term scores as used on the official student report (same logic as /reports/individual)
router.get('/student/:admNo/report-scores', async (req, res) => {
  try {
    const { admNo } = req.params;
    const { year, term } = req.query;

    if (!year) {
      return res.status(400).json({ message: 'year is required' });
    }
    if (!term) {
      return res.status(400).json({ message: 'term is required (e.g. Term I or Term II)' });
    }

    const termNormalized = normalizeTermForReport(term);
    if (!termNormalized) {
      return res.status(400).json({ message: 'term must be Term I or Term II' });
    }

    const yearNum = parseInt(year, 10);
    const studentResult = await query(
      'SELECT * FROM students WHERE adm_no = $1 AND year = $2 LIMIT 1',
      [admNo, yearNum]
    );

    if (studentResult.rows.length === 0) {
      return res.status(404).json({ message: 'Student not found for this year' });
    }

    const student = studentResult.rows[0];
    const form = student.level;
    const normalizedStream = normalizeStream(student.stream);
    const actualStream = student.stream;
    const months = getReportMonthsForTerm(termNormalized, form);

    let marksConfig = {
      month_weights: {
        February: 40.0,
        March: 0.0,
        April: 40.0,
        May: 20.0,
        August: 40.0,
        September: 0.0,
        October: 40.0,
        November: 20.0
      }
    };

    try {
      let marksConfigResult = await query('SELECT month, weight FROM marks_config WHERE level = $1', [form]);
      if (marksConfigResult.rows.length === 0) {
        marksConfigResult = await query("SELECT month, weight FROM marks_config WHERE level = 'ALL'");
      }
      if (marksConfigResult.rows.length > 0) {
        const monthWeights = {};
        marksConfigResult.rows.forEach((row) => {
          monthWeights[row.month] = parseFloat(row.weight);
        });
        marksConfig = { month_weights: monthWeights };
      }
    } catch (e) {
      // Marks config table not found, use defaults
    }

    const subjectStreams =
      actualStream === 'NA' || normalizedStream === 'A' ? ['A', 'NA'] : [actualStream];
    const uniqueSubjectStreams = [...new Set(subjectStreams)];

    let subjectsResult;
    if (uniqueSubjectStreams.length === 1) {
      subjectsResult = await query(
        'SELECT * FROM subjects WHERE level = $1 AND stream = $2 AND year = $3 ORDER BY subject_code',
        [form, uniqueSubjectStreams[0], yearNum]
      );
    } else {
      subjectsResult = await query(
        'SELECT * FROM subjects WHERE level = $1 AND stream IN ($2, $3) AND year = $4 ORDER BY subject_code',
        [form, uniqueSubjectStreams[0], uniqueSubjectStreams[1], yearNum]
      );
    }

    const monthlyResult = await query(
      'SELECT * FROM individual_scores WHERE adm_no = $1 AND level = $2 AND stream IN ($3, $4) AND year = $5 AND month = ANY($6::text[])',
      [admNo, form, actualStream, normalizedStream, yearNum, months]
    );

    const { subjectRankings, overallRank: overallRankValue, totalStudents } = await getReportRankings(query, {
      form,
      yearNum,
      months,
      normalizedTerm: termNormalized,
      actualStream,
      normalizedStream,
      admNo,
      reportSubjects: subjectsResult.rows,
      monthWeights: marksConfig.month_weights || {},
    });
    const overallRank = overallRankValue === '-' ? null : overallRankValue;

    const subjectsOut = [];
    let totalMarks = 0;

    subjectsResult.rows.forEach((subject) => {
      const subjectCodesToMatch = [subject.subject_code, subject.subject_abbreviation].filter(Boolean);
      const monthScores = {};
      const monthContributions = {};

      months.forEach((month) => {
        const result = monthlyResult.rows.find(
          (r) => subjectCodesToMatch.includes(r.subject_code) && r.month === month
        );
        // Skip NULL/not registered scores
        if (result && (result.score === null || result.score === undefined || result.score === '' || result.score === '-')) {
          monthScores[month] = null;
          monthContributions[month] = 0;
        } else {
          const raw = result ? parseFloat(result.score) : null;
          monthScores[month] = raw;
          const w = (marksConfig.month_weights[month] || 0) / 100;
          monthContributions[month] = raw !== null ? raw * w : 0;
        }
      });

      const weightedTotal = calculateWeightedTotal(monthScores, months, marksConfig.month_weights || {});
      const grade = calculateGrade(weightedTotal, form);
      const rank = subjectRankings[subject.subject_code]?.[admNo] ?? null;

      subjectsOut.push({
        subject_code: subject.subject_code,
        subject_name: subject.subject_name || subject.subject_code,
        month_scores: monthScores,
        month_weights: months.reduce((acc, m) => {
          acc[m] = marksConfig.month_weights[m] ?? 0;
          return acc;
        }, {}),
        month_contributions: monthContributions,
        weighted_total: Math.round(weightedTotal * 100) / 100,
        grade,
        rank
      });

      totalMarks += weightedTotal;
    });

    const subjectsData = {};
    subjectsOut.forEach((s) => {
      subjectsData[s.subject_code] = { weighted_total: s.weighted_total };
    });
    const average = calculateOverallAverage(subjectsData);
    const overallGrade = calculateGrade(average, form);

    res.json({
      term: termNormalized,
      year: yearNum,
      months,
      marks_config: marksConfig,
      subjects: subjectsOut,
      summary: {
        average: Math.round(average * 100) / 100,
        overall_grade: overallGrade,
        position: overallRank,
        total_students: totalStudents,
        subject_count: subjectsOut.length
      }
    });
  } catch (error) {
    console.error('Get student report-scores error:', error);
    return sendError(res, error, 500);
  }
});

// Get student monthly results with all comments
router.get('/student/:admNo/results/:month', async (req, res) => {
  try {
    const { admNo, month } = req.params;
    const { year, term } = req.query;
    
    if (!year) {
      return res.status(400).json({ message: 'year is required' });
    }
    
    // Get student info
    const studentResult = await query(
      'SELECT * FROM students WHERE adm_no = $1 AND year = $2 LIMIT 1',
      [admNo, parseInt(year)]
    );
    
    if (studentResult.rows.length === 0) {
      return res.status(404).json({ message: 'Student not found' });
    }
    
    const student = studentResult.rows[0];
    
    // Determine term from month if not provided
    // Map months to terms: Jrb1, Robo -> Term I; Jrb2, Nusu -> Term II; Muh -> Term II
    let determinedTerm = term;
    if (!determinedTerm) {
      if (['Jrb1', 'Robo', 'February', 'March', 'April'].includes(month)) {
        determinedTerm = 'Term I';
      } else if (['Jrb2', 'Nusu', 'Muh', 'May', 'August', 'September'].includes(month)) {
        determinedTerm = 'Term II';
      } else {
        determinedTerm = 'Term I'; // Default
      }
    }
    
    // Get subject-level results from individual_scores (this is what students need to see)
    const resultsResult = await query(
      `SELECT 
        adm_no,
        subject_code,
        month,
        year,
        level,
        stream,
        score as total
       FROM individual_scores
       WHERE adm_no = $1 AND level = $2 AND stream = $3 AND year = $4 AND month = $5
       ORDER BY subject_code`,
      [admNo, student.level, student.stream, student.year, month]
    );
    
    // Get all students' scores for each subject to calculate ranks
    const allScoresResult = await query(
      `SELECT 
        adm_no,
        subject_code,
        score
       FROM individual_scores
       WHERE level = $1 AND stream = $2 AND year = $3 AND month = $4
       ORDER BY subject_code, score DESC`,
      [student.level, student.stream, student.year, month]
    );
    
    // Calculate grades and ranks for each subject
    const results = resultsResult.rows.map(result => {
      const score = parseFloat(result.total) || 0;
      const grade = calculateGrade(score, student.level);
      
      // Calculate rank for this subject
      const subjectScores = allScoresResult.rows
        .filter(s => s.subject_code === result.subject_code)
        .map(s => ({ adm_no: s.adm_no, score: parseFloat(s.score) || 0 }))
        .sort((a, b) => b.score - a.score);
      
      const rank = subjectScores.findIndex(s => s.adm_no === admNo) + 1;
      
      return {
        ...result,
        grade: grade,
        rank: rank > 0 ? rank : null
      };
    });
    
    // Also get summary from monthly_results if available (for total, average, grade, position)
    const summaryResult = await query(
      `SELECT total_marks, average, grade, position, remarks
       FROM monthly_results
       WHERE adm_no = $1 AND level = $2 AND stream = $3 AND year = $4 AND month = $5
       LIMIT 1`,
      [admNo, student.level, student.stream, student.year, month]
    );
    
    // Get all comment types for this student and term
    const commentTypes = ['sala', 'tabia', 'michezo', 'taaluma', 'mwalimu_taaluma', 'mkuu_shule', 'huduma'];
    const commentsResult = await query(
      `SELECT comment_type, comment_text
       FROM comments
       WHERE adm_no = $1 AND level = $2 AND stream IN ($3, 'ALL', 'NA') AND year = $4 AND term = $5
       AND comment_type = ANY($6::text[])`,
      [admNo, student.level, student.stream, student.year, determinedTerm, commentTypes]
    );

    const comments = {};
    commentsResult.rows.forEach(comment => {
      comments[comment.comment_type] = comment.comment_text || '';
    });
    
    // Get TABIA NA MWENENDO (behavior evaluations) - this is stored separately
    // Each row has criterion (901-911) and evaluation (A, B, C, etc.)
    const tabiaMwenendoResult = await query(
      `SELECT criterion, evaluation
       FROM tabia_mwenendo
       WHERE adm_no = $1 AND level = $2 AND stream IN ($3, 'ALL', 'NA') AND year = $4 AND term = $5
       ORDER BY criterion`,
      [admNo, student.level, student.stream, student.year, determinedTerm]
    );
    
    // Format TABIA NA MWENENDO data as object: { "901": "A", "902": "B", ... }
    const tabiaMwenendo = {};
    tabiaMwenendoResult.rows.forEach(row => {
      tabiaMwenendo[row.criterion] = row.evaluation;
    });
    
    // Calculate summary - use monthly_results if available, otherwise calculate from individual_scores
    let totalScore, average, grade, position, remarks;
    
    if (summaryResult.rows.length > 0) {
      const summary = summaryResult.rows[0];
      totalScore = parseFloat(summary.total_marks) || 0;
      average = parseFloat(summary.average) || 0;
      grade = summary.grade;
      position = summary.position;
      remarks = summary.remarks;
    } else {
      // Calculate from individual_scores
      totalScore = results.reduce((sum, r) => sum + (parseFloat(r.total) || 0), 0);
      average = results.length > 0 ? totalScore / results.length : 0;
      // Calculate grade from average
      grade = average > 0 ? calculateGrade(average, student.level) : null;
      remarks = null;
      
      // Calculate position by comparing total scores with all students in the class
      const allStudentsTotalsResult = await query(
        `SELECT 
          adm_no,
          SUM(score) as total_score
         FROM individual_scores
         WHERE level = $1 AND stream = $2 AND year = $3 AND month = $4
         GROUP BY adm_no
         ORDER BY total_score DESC`,
        [student.level, student.stream, student.year, month]
      );
      
      const sortedStudents = allStudentsTotalsResult.rows.map((s, index) => ({
        adm_no: s.adm_no,
        total_score: parseFloat(s.total_score) || 0,
        position: index + 1
      }));
      
      const studentPosition = sortedStudents.findIndex(s => s.adm_no === admNo);
      position = studentPosition >= 0 ? studentPosition + 1 : null;
    }
    
    // Get total number of students in the class for "out of"
    const totalStudentsResult = await query(
      `SELECT COUNT(DISTINCT adm_no) as total_students
       FROM individual_scores
       WHERE level = $1 AND stream = $2 AND year = $3 AND month = $4`,
      [student.level, student.stream, student.year, month]
    );
    const totalStudents = parseInt(totalStudentsResult.rows[0]?.total_students) || 0;
    
    res.json({
      student,
      results,
      comments: {
        ...comments,
        tabia_mwenendo: tabiaMwenendo
      },
      summary: {
        totalScore,
        average,
        subjectCount: results.length,
        grade,
        position,
        totalStudents,
        remarks
      },
      month,
      term: determinedTerm,
      year: parseInt(year)
    });
  } catch (error) {
    console.error('Get student results error:', error);
    return sendError(res, error, 500);
  }
});

module.exports = router;

