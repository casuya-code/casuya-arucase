const cheerio = require('cheerio');
const { resolvePublicPageSlug } = require('./publicPageSlugs');
const { getPublicSiteUrl } = require('./chatFallback');
const {
  PRE_FORM_ONE_FEE_EN,
  PRE_FORM_ONE_JOINING_NOTE_EN,
  PRE_FORM_ONE_JOINING_NOTE_SW,
  isPreFormOneLevel,
} = require('./preFormOnePolicy');

/** Canonical slug → public URL path */
const PAGE_PATHS = {
  homepage: '/',
  about: '/about',
  admissions: '/admissions',
  staff: '/staff',
  'student-life': '/student-life',
  student_life: '/student-life',
  student_report: '/student-report',
  'school-fee': '/school-fee',
  fees: '/school-fee',
  contact: '/contact',
  privacy: '/privacy-policy',
};

const PUBLIC_SITE_GUIDE = `Public website — pages visitors can use (suggest the best link when answering):
- / — Homepage (branding, tagline, leadership preview, news, gallery preview)
- /about — About the seminary
- /admissions — Requirements and process; online application: /admissions/apply
- /staff — Staff directory (intro + staff profiles)
- /student-life — Student life
- /student-report — Parents/students check reports (admission number lookup)
- /school-fee — School fees and payment info
- /contact — Contact, visit, map, department emails
- /gallery — Photo gallery
- /announcements — News and announcements
- /necta-results — NECTA exam results
- /privacy-policy — Privacy policy
Official website URL: ${getPublicSiteUrl()}`;

// Verified biographies for the leadership team. Dates are included ONLY where
// they are publicly documented (Archbishop). For the other priests, birth /
// ordination / education details are not published, so the model must say so
// rather than invent them.
const LEADERSHIP_BIOS = [
  {
    match: ['isaac', 'amani', 'massawe'],
    text:
      'Full name: Most Rev. Abp. Isaac Amani Massawe. Born 10 June 1951 at Mloe Village, Mango Parish, Diocese of Moshi. Ordained a priest for the Diocese of Moshi on 29 June 1975. Appointed Bishop of Moshi by Pope Benedict XVI on 21 November 2007 and consecrated bishop on 22 February 2008 by Cardinal Polycarp Pengo. Appointed Metropolitan Archbishop of Arusha by Pope Francis on 27 December 2017 and installed on 8 April 2018. As Archbishop he is chief shepherd of the Archdiocese of Arusha and oversees the formation of seminarians and the life of the seminary.',
  },
  {
    match: ['moses', 'assey'],
    text:
      'A Catholic priest serving as Rector of the Seminary. Responsible for overall leadership, formation, discipline and administration of the seminary community; works closely with the Archbishop, the formation team, staff and seminarians so that academic, spiritual, pastoral and human formation follow the vision of the Church. (His date of birth, ordination date and education are not published online — say so if asked; do not invent them.)',
  },
  {
    match: ['wilbert', 'olomi'],
    text:
      'A Catholic priest serving as Vice Rector, Bursar and Chief Academic Dean. Assists the Rector in daily administration, oversees financial management and resources, and coordinates academic programmes, examinations and the work of lecturers to maintain high academic standards. He is also listed in the seminary administrators. (His date of birth, ordination date and education are not published online — say so if asked; do not invent them.)',
  },
  {
    match: ['alois', 'kitomari'],
    text:
      'A priest of the Catholic Archdiocese of Arusha serving as Dean of Spiritual Studies. Responsible for the spiritual formation of seminarians: prayer life, retreats, spiritual direction, liturgical formation, and helping seminarians grow in their vocation and personal relationship with God. (His date of birth, ordination date and education are not published online — say so if asked; do not invent them.)',
  },
  {
    match: ['francis', 'nyaki'],
    text:
      'A priest of the Catholic Archdiocese of Arusha. Serves as Director of Education for the Archdiocese of Arusha and, at the Seminary, as Dean of Health Issues and Students\' Accommodation, overseeing education matters in the Archdiocese and caring for the health, welfare and accommodation of seminarians. (His date of birth, ordination date and education are not published online — say so if asked; do not invent them.)',
  },
];

function findLeadershipBio(name) {
  const tokens = String(name || '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  for (const bio of LEADERSHIP_BIOS) {
    const hits = bio.match.filter((m) => tokens.includes(m.toUpperCase())).length;
    if (hits >= 2) return bio.text;
  }
  return '';
}

const CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_KNOWLEDGE_BASE_CHARS = 100000;
const PAGE_TEXT_MAX = 6000;
const DOC_TEXT_MAX = 8000;
const DOC_LIMIT = 10;

let contextCache = { text: '', expiresAt: 0 };
let sectionsCache = { sections: null, expiresAt: 0 };

function htmlToPlain(html, maxLen = PAGE_TEXT_MAX) {
  const $ = cheerio.load(html || '');
  const text = ($('body').length ? $('body').text() : $.root().text()).replace(/\s+/g, ' ').trim();
  return text.slice(0, maxLen);
}

function formatSettingsRow(key, value) {
  const label = key.replace(/_/g, ' ');
  return `${label}: ${String(value).trim()}`;
}

const FEE_LINE_RE =
  /ada|fee|fees|tuition|tzs|malipo|form\s*(one|two|three|four|five|vi|i{1,3}v?)|pre-?form|kidato|mwaka|akaunti|benki|nbc|crdb|mpesa|muhula|awamu|construction|ujenzi|shule/i;

function extractFeeRelatedLines(text, maxLines = 150) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !FEE_LINE_RE.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
    if (out.length >= maxLines) break;
  }
  return out;
}

const {
  todayIso,
  extractOpeningDatesFromText,
  formatIsoLong,
  compareIso,
} = require('./openingDates');

function termRank(term) {
  const t = String(term || '').toLowerCase();
  if (t.includes('third') || t.includes('3')) return 3;
  if (t.includes('second') || t.includes('2')) return 2;
  if (t.includes('first') || t.includes('1')) return 1;
  return 0;
}

function updatedAtMs(value) {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function isoTimestamp(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function groupRecencyCompare(a, b) {
  if (Number(b.year) !== Number(a.year)) return Number(b.year) - Number(a.year);
  const timeDiff = b.updatedAtMs - a.updatedAtMs;
  if (timeDiff) return timeDiff;
  return termRank(b.term) - termRank(a.term);
}

/**
 * Load every official class fee notice and keep the newest notice for each
 * class/stream. This automatically falls back to the last available term/year
 * when a new academic year has not been published yet (e.g. Pre-Form One 2027
 * plus Form I 2026 Second Term before 2027 Form I rows exist).
 */
async function loadLatestFeesGroups(query) {
  const result = await query(
    `SELECT level, stream, year, term, announcement_index, announcement_text, updated_at
     FROM fees_announcements
     WHERE announcement_text IS NOT NULL AND TRIM(announcement_text) != ''
     ORDER BY year DESC, updated_at DESC NULLS LAST,
       CASE WHEN announcement_index ~ '^[0-9]+$' THEN announcement_index::int ELSE 999 END`
  );

  const groups = new Map();
  for (const row of result.rows || []) {
    const level = String(row.level || '').trim().replace(/\s+/g, ' ');
    const stream = String(row.stream || '').trim();
    const year = Number(row.year) || 0;
    const term = String(row.term || 'First Term').trim();
    const key = `${level.toUpperCase()}|${stream.toUpperCase()}|${year}|${term}`;
    if (!groups.has(key)) {
      groups.set(key, {
        level,
        stream,
        year,
        term,
        updatedAt: row.updated_at || null,
        updatedAtMs: updatedAtMs(row.updated_at),
        updatedAtDate: isoTimestamp(row.updated_at),
        items: [],
      });
    }
    const group = groups.get(key);
    const ms = updatedAtMs(row.updated_at);
    if (ms > group.updatedAtMs) {
      group.updatedAtMs = ms;
      group.updatedAt = row.updated_at;
      group.updatedAtDate = isoTimestamp(row.updated_at);
    }
    const text = String(row.announcement_text || '').trim().replace(/\r\n?/g, '\n');
    if (!text) continue;
    group.items.push({ index: row.announcement_index, text });
  }

  const latestByClass = new Map();
  for (const group of groups.values()) {
    const key = `${group.level.toUpperCase()}|${group.stream.toUpperCase()}`;
    const current = latestByClass.get(key);
    if (!current || groupRecencyCompare(group, current) < 0) {
      latestByClass.set(key, group);
    }
  }

  const latest = [...latestByClass.values()];
  for (const group of latest) {
    group.items.sort((a, b) => {
      const ai = /^\d+$/.test(String(a.index)) ? Number(a.index) : 999;
      const bi = /^\d+$/.test(String(b.index)) ? Number(b.index) : 999;
      return ai - bi;
    });
  }

  const classOrder = (level) => {
    const l = String(level || '').toUpperCase();
    if (l.includes('PRE')) return 0;
    const m = l.match(/(?:FORM\s*)?(I{1,3}V?|IV|V|VI|\d+)/);
    if (!m) return 99;
    const map = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6 };
    return map[m[1]] ?? 50;
  };

  latest.sort((a, b) => {
    const order = classOrder(a.level) - classOrder(b.level);
    if (order) return order;
    const streamCompare = a.stream.localeCompare(b.stream);
    if (streamCompare) return streamCompare;
    return groupRecencyCompare(a, b);
  });

  return latest;
}

/** Admin → Fees announcements (latest official notice per class/stream). */
async function buildFeesAnnouncementsSection(query) {
  try {
    const groups = await loadLatestFeesGroups(query);
    if (!groups.length) return '';

    const blocks = [];
    let totalChars = 0;
    const maxChars = 30000;

    const siteUrl = getPublicSiteUrl();
    const preFormGroup = groups.find((group) => isPreFormOneLevel(group.level));
    const preFormMeta = preFormGroup
      ? `${preFormGroup.level} / Stream ${preFormGroup.stream} / ${preFormGroup.year} / ${preFormGroup.term}`
      : 'PRE-FORM ONE';
    const preFormBlock =
      `--- ${preFormMeta} / current official fee ---\n` +
      `1. ADA: Ada ni ${PRE_FORM_ONE_FEE_EN.replace('TZS', 'Tsh')}. (Pre-Form One fee is ${PRE_FORM_ONE_FEE_EN}.)\n` +
      `2. UTARATIBU: ${PRE_FORM_ONE_JOINING_NOTE_SW} (${PRE_FORM_ONE_JOINING_NOTE_EN})\n` +
      `3. Fomu ya kujiunga (joining form) hutolewa kwa mwombaji; maelezo ya udahili: ${siteUrl}/admissions\n` +
      `4. Maombi ya udahili / online application: ${siteUrl}/admissions/apply`;
    blocks.push(preFormBlock);
    totalChars += preFormBlock.length;

    for (const group of groups) {
      // Pre-Form One has its own official fee/joining-form block above.
      if (isPreFormOneLevel(group.level)) continue;

      const seen = new Set();
      const lines = [];
      for (const item of group.items) {
        const text = item.text.slice(0, 1600);
        if (seen.has(text)) continue;
        seen.add(text);
        const n = item.index ? `${item.index}. ` : '- ';
        lines.push(`${n}${text}`);
      }
      if (!lines.length) continue;

      const updated = group.updatedAtDate ? ` / updated ${group.updatedAtDate}` : '';
      const header = `${group.level} / Stream ${group.stream} / ${group.year} / ${group.term}${updated}`;
      const block = `--- ${header} ---\n${lines.join('\n')}`;
      if (totalChars + block.length > maxChars) break;
      blocks.push(block);
      totalChars += block.length;
    }

    if (!blocks.length) return '';

    return (
      '=== LATEST OFFICIAL FEES ANNOUNCEMENTS (Admin → Fees; newest notice for each class/stream) ===\n' +
      'These are the newest published notices for each class. If an older public page, document or announcement disagrees, use THIS section. ' +
      'Each class shows its latest available year/term, so the previous term/year is used automatically when a new academic year has not been published yet. ' +
      `Pre-Form One official fee is ${PRE_FORM_ONE_FEE_EN}; ${PRE_FORM_ONE_JOINING_NOTE_EN} ` +
      'Use for ada, malipo, TZS, bank accounts, deadlines and term-specific fee notes.\n' +
      blocks.join('\n\n')
    );
  } catch (e) {
    console.error('Fees announcements context error:', e.message);
    return '';
  }
}

/** Compute one current opening/reporting date from the newest official fee notices. */
async function buildOpeningDatesSection(query, preloadedGroups = null) {
  try {
    const groups = preloadedGroups || (await loadLatestFeesGroups(query));
    if (!groups.length) return '';

    const today = todayIso();
    const candidates = [];
    for (const group of groups) {
      const joined = group.items.map((item) => item.text).join('\n');
      const hits = extractOpeningDatesFromText(joined);
      const seenIso = new Set();
      for (const hit of hits) {
        if (seenIso.has(hit.iso)) continue;
        seenIso.add(hit.iso);
        candidates.push({
          iso: hit.iso,
          group,
          updatedAtMs: group.updatedAtMs,
        });
      }
    }

    if (!candidates.length) {
      return (
        '=== CURRENT OPENING / REPORTING DATE (latest official Fees announcements) ===\n' +
        'Status: not published\n' +
        'No opening or reporting date is currently published in the latest Fees announcements. ' +
        'Do not reuse an old date from the website pages. Tell the visitor to check /announcements or contact the school office.'
      );
    }

    const future = candidates.filter((c) => c.iso >= today);
    let chosen;
    let status;
    if (future.length) {
      future.sort((a, b) => {
        const time = b.updatedAtMs - a.updatedAtMs;
        if (time) return time;
        return compareIso(a.iso, b.iso, today);
      });
      chosen = future[0];
      status = 'upcoming';
    } else {
      candidates.sort((a, b) => {
        const time = b.updatedAtMs - a.updatedAtMs;
        if (time) return time;
        return compareIso(a.iso, b.iso, today);
      });
      chosen = candidates[0];
      status = 'passed';
    }

    const listed = status === 'upcoming' ? future : candidates;
    const uniqueDates = new Map();
    for (const c of listed) {
      if (!uniqueDates.has(c.iso)) uniqueDates.set(c.iso, []);
      const label = `${c.group.level} ${c.group.stream}`;
      if (!uniqueDates.get(c.iso).includes(label)) uniqueDates.get(c.iso).push(label);
    }

    const dateLines = [...uniqueDates.entries()]
      .sort(([a], [b]) => compareIso(a, b, today))
      .map(([iso, labels]) => `- ${iso} (${formatIsoLong(iso, 'en', { weekday: false })}): ${labels.join(', ')}`)
      .join('\n');

    const source = `${chosen.group.level} / Stream ${chosen.group.stream} / ${chosen.group.year} / ${chosen.group.term}` +
      (chosen.group.updatedAtDate ? ` (updated ${chosen.group.updatedAtDate})` : '');

    return (
      '=== CURRENT OPENING / REPORTING DATE (latest official Fees announcements) ===\n' +
      `Status: ${status}\n` +
      `Opening date (ISO): ${chosen.iso}\n` +
      `Opening date (English): ${formatIsoLong(chosen.iso, 'en')}\n` +
      `Opening date (Kiswahili): ${formatIsoLong(chosen.iso, 'sw')}\n` +
      `Most recently updated notice: ${source}\n` +
      (status === 'upcoming' ? 'Upcoming dates published in the latest notices:\n' : 'Latest published date:\n') +
      `${dateLines}\n` +
      'Use this date for "shule inafungua lini", "tarehe ya kufungua", "opening date" and "reporting date". ' +
      'For a Kiswahili reply use only the Kiswahili line; for an English reply use only the English line. State the date once, naturally. ' +
      'It is the most recent official notice; do NOT quote older opening dates from public announcements or CMS pages.'
    );
  } catch (e) {
    console.error('Opening dates context error:', e.message);
    return '';
  }
}

/** Compact fees block so ada/malipo questions hit exact TZS amounts (latest announcements first). */
async function buildFeesHighlightSection(query) {
  const parts = [];

  try {
    const feesAnnouncements = await buildFeesAnnouncementsSection(query);
    if (feesAnnouncements) parts.push(feesAnnouncements);
  } catch (e) {
    console.error('Fees highlight: announcements error:', e.message);
  }

  try {
    const page = await query(
      `SELECT title, html_content FROM public_pages
       WHERE page_name IN ('school-fee', 'fees')
         AND html_content IS NOT NULL AND TRIM(html_content) != ''
       ORDER BY CASE WHEN page_name = 'school-fee' THEN 0 ELSE 1 END
       LIMIT 1`
    );
    const row = page.rows[0];
    if (row) {
      const text = htmlToPlain(row.html_content, 12000);
      if (text) {
        parts.push(
          `Public page /school-fee (${row.title || 'Ada ya Shule'}) — older general page, not the latest notice:\n${text}`
        );
      }
    }
  } catch (e) {
    console.error('Fees highlight: public page error:', e.message);
  }

  try {
    const { ensureAiMattersTable } = require('./aiMattersDocuments');
    await ensureAiMattersTable(query);
    const docs = await query(
      `SELECT name, extracted_text FROM ai_matters_documents
       WHERE extracted_text IS NOT NULL AND TRIM(extracted_text) != ''
         AND is_public = TRUE
       ORDER BY created_at DESC`
    );
    for (const d of docs.rows || []) {
      const feeLines = extractFeeRelatedLines(d.extracted_text);
      if (!feeLines.length) continue;
      parts.push(
        `AI Matters file "${d.name}" (fee-related rows — older reference):\n${feeLines.join('\n')}`
      );
    }
  } catch (e) {
    console.error('Fees highlight: documents error:', e.message);
  }

  if (!parts.length) return '';

  return (
    '=== SCHOOL FEES — use this first for ada, malipo, TZS, Form I–VI, Pre-Form One ===\n' +
    'The LATEST OFFICIAL FEES ANNOUNCEMENTS are authoritative. Public page and AI Matters text are older references: ' +
    'if they disagree with the latest announcements, use the announcements.\n' +
    parts.join('\n\n')
  ).slice(0, 42000);
}

const ADMISSION_LINE_RE =
  /udahili|admission|apply|pre-?form|form\s*one|darasa la saba|kidato|nafasi|mahitaji|tarehe|interview|usajili|omba/i;

function extractAdmissionRelatedLines(text, maxLines = 80) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !ADMISSION_LINE_RE.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
    if (out.length >= maxLines) break;
  }
  return out;
}

async function buildSiteContactHighlightSection(query) {
  const siteUrl = getPublicSiteUrl();
  const parts = [`Official public website: ${siteUrl}`];

  try {
    const result = await query('SELECT * FROM website_settings WHERE id = 1');
    const row = result.rows[0];
    if (row) {
      const fields = [
        ['contact_address', 'Address'],
        ['contact_phone', 'Phone'],
        ['contact_whatsapp', 'WhatsApp'],
        ['contact_email', 'Email'],
        ['admissions_email', 'Admissions email'],
        ['office_weekdays', 'Office hours (weekdays)'],
        ['office_saturday', 'Office hours (Saturday)'],
      ];
      for (const [key, label] of fields) {
        const val = row[key];
        if (val != null && String(val).trim()) parts.push(`${label}: ${String(val).trim()}`);
      }
    }
  } catch (e) {
    console.error('Contact highlight error:', e.message);
  }

  return `=== CONTACT & WEBSITE — use for URL, simu, barua pepe, mawasiliano ===\n${parts.join('\n')}`;
}

async function buildAdmissionsHighlightSection(query) {
  const parts = [];
  const siteUrl = getPublicSiteUrl();

  try {
    const page = await query(
      `SELECT title, html_content FROM public_pages
       WHERE page_name IN ('admissions', 'homepage', 'about')
         AND html_content IS NOT NULL AND TRIM(html_content) != ''
       ORDER BY CASE page_name WHEN 'admissions' THEN 0 WHEN 'homepage' THEN 1 ELSE 2 END
       LIMIT 3`
    );
    for (const row of page.rows || []) {
      const text = htmlToPlain(row.html_content, 10000);
      if (text.length >= 40) {
        parts.push(`${row.title || 'Admissions'} (${siteUrl}/admissions):\n${text}`);
      }
    }
  } catch (e) {
    console.error('Admissions highlight: page error:', e.message);
  }

  try {
    const ann = await query(
      `SELECT title, content, created_at FROM public_announcements
       WHERE active = TRUE
       ORDER BY created_at DESC LIMIT 20`
    );
    for (const a of ann.rows || []) {
      const body = htmlToPlain(a.content, 1200);
      const combined = `${a.title || ''}\n${body}`;
      const lines = extractAdmissionRelatedLines(combined, 12);
      if (!lines.length) continue;
      const date = a.created_at ? new Date(a.created_at).toISOString().slice(0, 10) : '';
      parts.push(`Announcement [${date}] ${a.title}:\n${lines.join('\n')}`);
    }
  } catch (e) {
    console.error('Admissions highlight: announcements error:', e.message);
  }

  try {
    const { ensureAiMattersTable } = require('./aiMattersDocuments');
    await ensureAiMattersTable(query);
    const docs = await query(
      `SELECT name, extracted_text FROM ai_matters_documents
       WHERE extracted_text IS NOT NULL AND TRIM(extracted_text) != ''
         AND is_public = TRUE
       ORDER BY created_at DESC LIMIT ${DOC_LIMIT}`
    );
    for (const d of docs.rows || []) {
      const lines = extractAdmissionRelatedLines(d.extracted_text);
      if (!lines.length) continue;
      parts.push(`AI Matters "${d.name}" (admissions-related):\n${lines.join('\n')}`);
    }
  } catch (e) {
    console.error('Admissions highlight: documents error:', e.message);
  }

  if (!parts.length) {
    return (
      '=== ADMISSIONS — darasa la saba, Form One, Pre-Form One ===\n' +
      `Online application: ${siteUrl}/admissions/apply\n` +
      `Requirements and process: ${siteUrl}/admissions\n` +
      `Announcements (dates): ${siteUrl}/announcements`
    );
  }

  return (
    '=== ADMISSIONS — use for darasa la saba, Form One, Pre-Form One, nafasi, tarehe ===\n' +
    `Apply online: ${siteUrl}/admissions/apply\n` +
    parts.join('\n\n')
  ).slice(0, 22000);
}

async function buildDocumentsSection(query) {
  const { buildAiMattersDocumentsSection } = require('./aiMattersDocuments');
  return buildAiMattersDocumentsSection(query, {
    maxPerDoc: DOC_TEXT_MAX,
    docLimit: DOC_LIMIT,
    publicOnly: true,
    heading:
      'School documents approved for public answers (Admin → AI Matters — fees, policies, letters, schedules)',
  });
}

async function buildFaqSection(query) {
  try {
    const faqsResult = await query(
      'SELECT question, answer, category FROM faqs WHERE active = TRUE ORDER BY display_order, created_at'
    );
    const faqList = (faqsResult.rows || [])
      .map((f) => {
        const cat = f.category ? ` [${f.category}]` : '';
        return `Q${cat}: ${f.question}\nA: ${f.answer}`;
      })
      .join('\n\n');
    return faqList ? `FAQs (also on homepage and /announcements area):\n${faqList}` : '';
  } catch {
    return '';
  }
}

async function buildPublicPagesSection(query) {
  const pagesResult = await query(
    `SELECT page_name, title, html_content FROM public_pages
     WHERE html_content IS NOT NULL AND TRIM(html_content) != ''
     ORDER BY page_name`
  );
  const blocks = (pagesResult.rows || [])
    .map((p) => {
      const canonical = resolvePublicPageSlug(p.page_name);
      const path = PAGE_PATHS[canonical] || PAGE_PATHS[p.page_name] || `/${canonical || p.page_name}`;
      const text = htmlToPlain(p.html_content);
      if (text.length < 20) return '';
      return `--- ${p.title || canonical || p.page_name} (${path}) ---\n${text}`;
    })
    .filter(Boolean);
  return blocks.length
    ? `Public Pages CMS (full page content visitors see on each route):\n${blocks.join('\n\n')}`
    : '';
}

async function buildSchoolBrandingSection(query) {
  const result = await query('SELECT * FROM website_settings WHERE id = 1');
  const row = result.rows[0];
  if (!row) return '';

  const skip = new Set([
    'id',
    'school_logo',
    'patron_saint_image',
    'login_background_image',
    'patron_saint_cloudinary_public_id',
    'updated_at',
  ]);
  const lines = Object.entries(row)
    .filter(([k, v]) => !skip.has(k) && v != null && String(v).trim())
    .map(([k, v]) => formatSettingsRow(k, v));

  return lines.length
    ? `School branding & site settings (homepage hero, footer, social links, office hours, department emails):\n${lines.join('\n')}`
    : '';
}

async function buildAdministratorsSection(query) {
  const result = await query(
    `SELECT name, title, year_started FROM administrators
     WHERE active = TRUE ORDER BY display_order, created_at`
  );
  const lines = (result.rows || []).map((a) => {
    const yrs = a.year_started ? ` (since ${a.year_started})` : '';
    const bio = findLeadershipBio(a.name);
    return `- ${a.name} - ${a.title}${yrs}${bio ? `\n  Bio: ${bio}` : ''}`;
  });
  return lines.length
    ? `Leadership / administrators (homepage & public site):\n` +
        `Use these biographies when asked about the Archbishop, Rector, Vice Rector, Dean of Spiritual Studies or Director of Education. Do not invent birth, ordination or education dates for anyone whose bio says they are not published.\n${lines.join('\n')}`
    : '';
}

async function buildStaffSection(query) {
  const result = await query(
    `SELECT full_name, role_title, profile_summary, is_teaching,
            professional_subjects, subjects_teaching, class_teacher_for,
            other_duties, contact_phone, contact_email
     FROM staff_profiles WHERE active = TRUE
     ORDER BY is_teaching DESC, display_order ASC LIMIT 80`
  );
  const lines = (result.rows || []).map((s) => {
    const parts = [`${s.full_name} — ${s.role_title || 'Staff'}`];
    if (s.is_teaching === false) parts.push('(non-teaching)');
    if (s.subjects_teaching) parts.push(`Teaches: ${s.subjects_teaching}`);
    if (s.professional_subjects) parts.push(`Subjects: ${s.professional_subjects}`);
    if (s.class_teacher_for) parts.push(`Class teacher: ${s.class_teacher_for}`);
    if (s.other_duties) parts.push(`Duties: ${String(s.other_duties).slice(0, 150)}`);
    if (s.profile_summary) parts.push(String(s.profile_summary).slice(0, 350));
    if (s.contact_phone) parts.push(`Tel: ${s.contact_phone}`);
    if (s.contact_email) parts.push(`Email: ${s.contact_email}`);
    return `- ${parts.join(' | ')}`;
  });
  return lines.length ? `Staff directory (/staff):\n${lines.join('\n')}` : '';
}

const TEACHER_TITLE_WORDS = new Set([
  'MR', 'MRS', 'MS', 'DR', 'SR', 'FR', 'REV', 'PROF', 'VEN', 'CANON', 'FATHER', 'BRO', 'SIS',
]);

let teacherRowsCache = { rows: null, profiles: null, expiresAt: 0 };

function normalizePersonName(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => !TEACHER_TITLE_WORDS.has(token))
    .join(' ')
    .trim();
}

function titleCaseName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\b(And|Of|The|For|De|La)\b/g, (w) => w.toLowerCase())
    .replace(/\.(?=\w)/g, '. ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCaseSubject(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  // Keep subject codes/acronyms such as CHE, KIS, ICT, CRE uppercase.
  if (/^[A-Z0-9/&.-]{2,12}$/.test(s)) return s;
  return s
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\b(Ya|Na|Wa|La|Za|Cha|A|An|The|Of|And|For|In)\b/g, (w) => w.toLowerCase());
}

async function loadTeacherData(query) {
  const now = Date.now();
  if (teacherRowsCache.rows && teacherRowsCache.expiresAt > now) return teacherRowsCache;

  const assignmentsResult = await query(`
    SELECT st.teacher_name, st.level, st.stream, st.year, st.subject_code,
           MAX(COALESCE(s.subject_name, s.subject_abbreviation, st.subject_code)) AS subject_name
    FROM subject_teachers st
    LEFT JOIN subjects s
      ON s.subject_code = st.subject_code
     AND s.level = st.level
     AND s.stream = st.stream
     AND s.year = st.year
    WHERE st.teacher_name IS NOT NULL AND TRIM(st.teacher_name) <> ''
    GROUP BY st.teacher_name, st.level, st.stream, st.year, st.subject_code
    ORDER BY st.teacher_name, st.year DESC, st.level, st.subject_code
  `);

  let profiles = [];
  try {
    const profilesResult = await query(
      `SELECT full_name, role_title, professional_subjects, subjects_teaching,
              class_teacher_for, other_duties, contact_phone, contact_email, profile_summary
       FROM staff_profiles WHERE active = TRUE`
    );
    profiles = profilesResult.rows || [];
  } catch {
    profiles = [];
  }

  teacherRowsCache = {
    rows: assignmentsResult.rows || [],
    profiles,
    expiresAt: now + CONTEXT_CACHE_TTL_MS,
  };
  return teacherRowsCache;
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const dp = Array.from({ length: t.length + 1 }, (_, j) => j);
  for (let i = 1; i <= s.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (s[i - 1] === t[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[t.length];
}

function mergeSimilarTeachers(teachers) {
  const merged = [];
  for (const teacher of teachers) {
    const tokens = teacher.key.split(' ').filter(Boolean);
    const first = tokens[0] || '';
    const last = tokens[tokens.length - 1] || '';
    const existing = merged.find((other) => {
      const ot = other.key.split(' ').filter(Boolean);
      const of = ot[0] || '';
      const ol = ot[ot.length - 1] || '';
      if (!last || last.length < 4 || ol !== last) return false;
      if (first === of) return true;
      if (first.length >= 5 && of.length >= 5 && (first.startsWith(of) || of.startsWith(first))) return true;
      return levenshtein(first, of) <= 2;
    });

    if (!existing) {
      merged.push(teacher);
      continue;
    }

    for (const [year, subjects] of teacher.years) {
      if (!existing.years.has(year)) existing.years.set(year, new Map());
      const targetSubjects = existing.years.get(year);
      for (const [code, subject] of subjects) {
        if (!targetSubjects.has(code)) {
          targetSubjects.set(code, subject);
        } else {
          const target = targetSubjects.get(code);
          for (const [level, streams] of subject.levels) {
            if (!target.levels.has(level)) target.levels.set(level, new Set());
            streams.forEach((stream) => target.levels.get(level).add(stream));
          }
        }
      }
    }
    const scoreName = (name) => String(name || '').replace(/[^A-Za-z]/g, '').length;
    if (scoreName(teacher.displayName) > scoreName(existing.displayName)) {
      existing.displayName = teacher.displayName;
    }
  }
  return merged;
}

function groupTeacherAssignments(rows) {
  const teachers = new Map();
  for (const row of rows) {
    const key = normalizePersonName(row.teacher_name) || String(row.teacher_name).toUpperCase().trim();
    if (!teachers.has(key)) {
      teachers.set(key, {
        key,
        displayName: titleCaseName(row.teacher_name),
        rawNames: new Map(),
        years: new Map(),
      });
    }
    const teacher = teachers.get(key);
    teacher.rawNames.set(row.teacher_name, (teacher.rawNames.get(row.teacher_name) || 0) + 1);

    const year = Number(row.year) || 0;
    if (!teacher.years.has(year)) teacher.years.set(year, new Map());
    const subjects = teacher.years.get(year);
    const code = row.subject_code || 'SUBJECT';
    if (!subjects.has(code)) {
      subjects.set(code, {
        code,
        name: row.subject_name || code,
        levels: new Map(),
      });
    }
    const subject = subjects.get(code);
    const level = row.level || 'CLASS';
    if (!subject.levels.has(level)) subject.levels.set(level, new Set());
    if (row.stream) subject.levels.get(level).add(String(row.stream).trim());
  }
  const result = [...teachers.values()];
  for (const teacher of result) {
    const sortedNames = [...teacher.rawNames.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return b[0].length - a[0].length;
    });
    if (sortedNames[0]) teacher.displayName = titleCaseName(sortedNames[0][0]);
  }
  return mergeSimilarTeachers(result);
}

const LEVEL_LABELS = {
  'PRE-FORM ONE': 'Pre-Form One',
  'FORM I': 'Form I',
  'FORM II': 'Form II',
  'FORM III': 'Form III',
  'FORM IV': 'Form IV',
  'FORM V': 'Form V',
  'FORM VI': 'Form VI',
};

function formatLevelName(level) {
  const key = String(level || '').trim().toUpperCase().replace(/_/g, ' ');
  return LEVEL_LABELS[key] || titleCaseName(key);
}

function formatLevelStreams(level, streams) {
  const list = [...streams].filter(Boolean);
  const base = formatLevelName(level);
  // O-Level uses one combined stream (A); do not clutter the answer with it.
  if (/^Form (I|II|III|IV)$/i.test(base) && list.every((s) => s.toUpperCase() === 'A')) {
    return base;
  }
  if (!list.length || list.every((s) => s.toUpperCase() === 'A')) return base;
  return `${base} (${list.join(', ')})`;
}

function formatTeacherBlock(teacher, { allYears = true } = {}) {
  const lines = [teacher.displayName];
  const years = [...teacher.years.keys()].sort((a, b) => b - a);
  const shownYears = allYears ? years : years.slice(0, 1);
  for (const year of shownYears) {
    const subjects = teacher.years.get(year);
    const subjectLines = [];
    for (const subject of subjects.values()) {
      const levels = [...subject.levels.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([level, streams]) => formatLevelStreams(level, streams))
        .join(', ');
      const name = titleCaseSubject(subject.name);
      const code = subject.code && subject.code !== name.toUpperCase() ? ` (${subject.code})` : '';
      subjectLines.push(`  - ${name}${code}: ${levels}`);
    }
    if (subjectLines.length) lines.push(`- ${year} assignments:`, ...subjectLines);
  }
  return lines.join('\n');
}

const SUBJECT_QUERY_ALIASES = [
  [/math|hisabati|hesabu|b\/mat|a\/mat/i, ['MAT', 'B/MAT', 'A/MAT']],
  [/chem|kemia/i, ['CHE', 'A/CHE']],
  [/phys|fizikia/i, ['PHY', 'A/PHY']],
  [/bio|baiolojia/i, ['BIO', 'A/BIO']],
  [/historia|history/i, ['HIST', 'A/HTM']],
  [/religious|dini|cre\b|islamic/i, ['CRE', 'IRE', 'DIV', 'A/DIV']],
  [/kiswahili|swahili|kisw/i, ['KIS', 'KISWAHILI']],
  [/english|kiingereza/i, ['ENG', 'ENGLISH']],
  [/geograph|jiografia/i, ['GEO', 'A/GEO']],
  [/commerce|biashara/i, ['COM', 'COMMERCE']],
  [/bookkeep|accounts|uhasibu/i, ['BKEEP', 'ACC']],
  [/agric|kilimo/i, ['AGR']],
  [/computer|kompyuta|\bict\b|it\b/i, ['COMP', 'ICT']],
  [/civic|uraia/i, ['CIV']],
];

function messageSubjectCodes(message, teachers) {
  const text = ` ${String(message || '').toLowerCase()} `;
  const codes = new Set();
  for (const [re, aliases] of SUBJECT_QUERY_ALIASES) {
    if (re.test(text)) aliases.forEach((c) => codes.add(c.toUpperCase()));
  }
  // Also match actual subject names from the database.
  const knownNames = new Set();
  for (const teacher of teachers) {
    for (const subjects of teacher.years.values()) {
      for (const subject of subjects.values()) {
        const name = String(subject.name || '').toLowerCase();
        for (const token of name.split(/[^a-z]+/)) {
          if (token.length >= 5 && !['advanced', 'basic', 'subject', 'general'].includes(token)) {
            knownNames.add(token);
          }
        }
      }
    }
  }
  for (const token of knownNames) {
    if (text.includes(token)) {
      for (const teacher of teachers) {
        for (const subjects of teacher.years.values()) {
          for (const subject of subjects.values()) {
            if (String(subject.name || '').toLowerCase().includes(token)) codes.add(subject.code.toUpperCase());
          }
        }
      }
    }
  }
  return codes;
}

function teacherMatchesMessage(teacher, message, subjectCodes) {
  const raw = String(message || '');
  const normMessage = ` ${normalizePersonName(raw)} `;
  const tokens = teacher.key.split(' ').filter(Boolean);
  const surname = tokens[tokens.length - 1] || '';
  const first = tokens[0] || '';
  const nameHits = tokens.filter((token) => token.length >= 3 && normMessage.includes(` ${token} `)).length;
  const fullName = tokens.join(' ');
  const nameMatch =
    (fullName.length >= 5 && normMessage.includes(` ${fullName} `)) ||
    (surname.length >= 3 && normMessage.includes(` ${surname} `) &&
      (nameHits >= 2 || /who|nani|mwalimu|teacher|mr|mrs|miss|fr|rev|head/i.test(raw))) ||
    nameHits >= 2 ||
    (first.length >= 4 && surname && normMessage.includes(` ${first} `) && /who|nani|mwalimu|teacher/i.test(raw));

  let subjectMatch = false;
  if (subjectCodes.size) {
    for (const subjects of teacher.years.values()) {
      for (const code of subjects.keys()) {
        if (subjectCodes.has(code.toUpperCase())) subjectMatch = true;
      }
    }
  }
  return { nameMatch, subjectMatch };
}

async function buildTeacherLookupSection(query, message) {
  const { rows, profiles } = await loadTeacherData(query);
  if (!rows.length) return '';
  const teachers = groupTeacherAssignments(rows);
  const subjectCodes = messageSubjectCodes(message, teachers);
  const staffIntent =
    /who is|who's|who was|who teaches|teaches|teacher|mwalimu|walimu|nani|anafundisha|hufundisha|head of|in charge|mr\.?|mrs\.?|miss\b|fr\.?|rev\.?|list of (the )?(teachers|staff)|staff list/i.test(
      String(message || '')
    );

  const listIntent = /list|orodha|all teachers|walimu wote|staff directory|teachers directory/i.test(
    String(message || '')
  );

  const matched = teachers
    .map((teacher) => ({ teacher, ...teacherMatchesMessage(teacher, message, subjectCodes) }))
    .filter((x) => x.nameMatch || (x.subjectMatch && staffIntent));

  // A bare "who is the rector?" should not pull the whole teaching register.
  if (!matched.length) {
    if (listIntent) return buildTeacherDirectorySection(query);
    if (!staffIntent || subjectCodes.size) return '';
    return '';
  }

  const selected = matched.slice(0, 8).map((x) => x.teacher);

  const profileByKey = new Map();
  for (const p of profiles) {
    const key = normalizePersonName(p.full_name);
    if (key) profileByKey.set(key, p);
  }

  const blocks = selected.map((teacher) => {
    const block = formatTeacherBlock(teacher);
    const profile = profileByKey.get(teacher.key);
    const extras = [];
    if (profile?.role_title) extras.push(`Public staff profile title: ${profile.role_title}`);
    if (profile?.professional_subjects) extras.push(`Professional subjects: ${profile.professional_subjects}`);
    if (profile?.subjects_teaching) extras.push(`Subjects listed on profile: ${profile.subjects_teaching}`);
    if (profile?.class_teacher_for) extras.push(`Class teacher for: ${profile.class_teacher_for}`);
    if (profile?.contact_phone) extras.push(`Direct phone listed: ${profile.contact_phone}`);
    if (profile?.contact_email) extras.push(`Direct email listed: ${profile.contact_email}`);
    if (profile?.profile_summary) extras.push(`Profile summary: ${String(profile.profile_summary).slice(0, 500)}`);
    return extras.length ? `${block}\n${extras.join('\n')}` : block;
  });

  const heading = matched.some((x) => x.subjectMatch && !x.nameMatch)
    ? '=== SUBJECT TEACHERS FOR THE ASKED SUBJECT (official subject_teachers records) ==='
    : '=== TEACHER / SUBJECT ASSIGNMENTS (official school records — authoritative) ===';

  return (
    heading +
    '\nUse these exact names, subjects, classes and years. Do NOT invent departments, head-of-department roles, titles, qualifications or pastoral duties unless they are explicitly listed here or in the public staff profile. ' +
    'If several years are listed for one teacher, mention the newest year and also include the previous year\'s subjects/classes when they differ — do not drop the earlier year. ' +
    'When the question is about who teaches a particular subject, mention every matching subject entry for each teacher — including both ordinary and Advanced-level versions (e.g. CHEMISTRY and Advanced Chemistry) — with their classes, and omit their unrelated subjects. ' +
    'If the person is not listed, say the office can confirm and point to /staff or the contacts section.\n\n' +
    blocks.join('\n\n')
  ).slice(0, 9000);
}

function formatTeacherIndex(teachers) {
  return teachers
    .map((teacher) => {
      const subjectNames = new Set();
      for (const subjects of teacher.years.values()) {
        for (const subject of subjects.values()) {
          subjectNames.add(titleCaseSubject(subject.name));
        }
      }
      return `- ${teacher.displayName}: ${[...subjectNames].slice(0, 12).join(', ')}`;
    })
    .join('\n');
}

async function buildTeacherDirectorySection(query) {
  const { rows } = await loadTeacherData(query);
  if (!rows.length) return '';
  const teachers = groupTeacherAssignments(rows);
  return (
    '=== SUBJECT TEACHER DIRECTORY (official subject_teachers records) ===\n' +
    'These are the teachers assigned to subjects and classes. Use this for teacher names and subjects; do not infer departments or HOD roles. ' +
    'For a specific teacher, the detailed assignment section is authoritative.\n\n' +
    formatTeacherIndex(teachers)
  );
}

async function buildAnnouncementsSection(query) {
  const result = await query(
    `SELECT title, content, created_at FROM public_announcements
     WHERE active = TRUE ORDER BY created_at DESC LIMIT 15`
  );
  const lines = (result.rows || []).map((a) => {
    const body = htmlToPlain(a.content, 900);
    const date = a.created_at ? new Date(a.created_at).toISOString().slice(0, 10) : '';
    return `- [${date}] ${a.title}${body ? `\n  ${body}` : ''}`;
  });
  return lines.length ? `Announcements & news (/announcements):\n${lines.join('\n\n')}` : '';
}

async function buildGallerySection(query) {
  const result = await query(
    `SELECT category, caption, date FROM gallery_photos
     ORDER BY created_at DESC LIMIT 25`
  );
  const lines = (result.rows || [])
    .map((p) => {
      const cap = (p.caption || '').trim() || '(photo)';
      const cat = p.category ? ` [${p.category}]` : '';
      const dt = p.date ? ` (${p.date})` : '';
      return `- ${cap}${cat}${dt}`;
    })
    .filter(Boolean);
  return lines.length ? `Gallery highlights (/gallery — captions & categories):\n${lines.join('\n')}` : '';
}

async function buildAlumniSection(query) {
  const result = await query(
    `SELECT official_names, year_start, year_end, class_level, current_position, philosophy
     FROM alumni WHERE status = 'approved'
     ORDER BY created_at DESC LIMIT 25`
  );
  const lines = (result.rows || []).map((a) => {
    const years = `${a.year_start || '?'}-${a.year_end || '?'}`;
    const cls = a.class_level ? `, ${a.class_level}` : '';
    const pos = a.current_position ? ` — ${a.current_position}` : '';
    const phil = a.philosophy ? ` — "${String(a.philosophy).slice(0, 120)}"` : '';
    return `- ${a.official_names} (${years}${cls})${pos}${phil}`;
  });
  return lines.length ? `Featured alumni (approved profiles):\n${lines.join('\n')}` : '';
}

function capKnowledgeBase(sections) {
  const priority = [];
  const secondary = [];
  for (const section of sections) {
    if (!section) continue;
    if (
      section.startsWith('Public website —') ||
      section.startsWith('=== CONTACT & WEBSITE') ||
      section.startsWith('=== CURRENT OPENING') ||
      section.startsWith('=== ADMISSIONS') ||
      section.startsWith('=== SCHOOL FEES') ||
      section.startsWith('=== LATEST OFFICIAL FEES') ||
      section.startsWith('=== FEES ANNOUNCEMENTS') ||
      section.startsWith('FAQs') ||
      section.startsWith('School branding') ||
      section.startsWith('Leadership / administrators')
    ) {
      priority.push(section);
    } else {
      secondary.push(section);
    }
  }

  let result = priority.join('\n\n');
  for (const section of secondary) {
    const next = result ? `${result}\n\n${section}` : section;
    if (next.length > MAX_KNOWLEDGE_BASE_CHARS) {
      const remaining = MAX_KNOWLEDGE_BASE_CHARS - result.length - 80;
      if (remaining > 500) {
        result += `\n\n${section.slice(0, remaining)}\n[... section trimmed ...]`;
      }
      break;
    }
    result = next;
  }
  return result;
}

async function buildPublicChatSections(query, { nectaSummary = '', bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && !nectaSummary && sectionsCache.sections && sectionsCache.expiresAt > now) {
    return sectionsCache.sections;
  }

  const feesHighlight = await buildFeesHighlightSection(query);
  const openingSection = await buildOpeningDatesSection(query);
  const contactHighlight = await buildSiteContactHighlightSection(query);
  const admissionsHighlight = await buildAdmissionsHighlightSection(query);

  const sections = await Promise.all([
    buildDocumentsSection(query),
    buildPublicPagesSection(query),
    buildFaqSection(query),
    buildSchoolBrandingSection(query),
    buildAdministratorsSection(query),
    buildStaffSection(query),
    buildTeacherDirectorySection(query),
    buildAnnouncementsSection(query),
    buildGallerySection(query),
    buildAlumniSection(query),
  ]);

  const ordered = [PUBLIC_SITE_GUIDE, contactHighlight, openingSection, admissionsHighlight];
  if (feesHighlight) ordered.push(feesHighlight);
  ordered.push(...sections.filter(Boolean));

  if (nectaSummary) {
    ordered.push(`NECTA results summary (/necta-results):\n${nectaSummary.slice(0, 8000)}`);
  }

  const result = ordered.filter(Boolean);
  if (!nectaSummary) {
    sectionsCache = { sections: result, expiresAt: now + CONTEXT_CACHE_TTL_MS };
  }
  return result;
}

async function buildPublicChatContext(query, { nectaSummary = '', bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && !nectaSummary && contextCache.text && contextCache.expiresAt > now) {
    return contextCache.text;
  }

  const ordered = await buildPublicChatSections(query, { nectaSummary, bypassCache });
  const knowledgeBase = capKnowledgeBase(ordered);

  if (!nectaSummary) {
    contextCache = { text: knowledgeBase, expiresAt: now + CONTEXT_CACHE_TTL_MS };
  }

  return knowledgeBase;
}

/* ---------- Compact, question-relevant knowledge for the AI model ---------- */

const LEVEL_PATTERNS = [
  ['PRE-FORM ONE', /pre[-\s]?form(?:\s*(?:one|1|i|moja))?|kabla\s+ya\s+kidato/i],
  ['FORM I', /\bform\s*(?:one|1|i)\b|kidato\s*cha\s*(?:kwanza|moja|1)\b/i],
  ['FORM II', /\bform\s*(?:two|2|ii)\b|kidato\s*cha\s*(?:pili|mbili|2)\b/i],
  ['FORM III', /\bform\s*(?:three|3|iii)\b|kidato\s*cha\s*(?:tatu|3)\b/i],
  ['FORM IV', /\bform\s*(?:four|4|iv)\b|kidato\s*cha\s*(?:nne|4)\b/i],
  ['FORM V', /\bform\s*(?:five|5|v)\b|kidato\s*cha\s*(?:tano|5)\b/i],
  ['FORM VI', /\bform\s*(?:six|6|vi)\b|kidato\s*cha\s*(?:sita|6)\b/i],
];

const STREAMS = ['EGM', 'HGE', 'HGL', 'PCB', 'PCM', 'PGM'];

function detectLevels(message) {
  let text = String(message || '');
  const levels = [];
  for (const [level, re] of LEVEL_PATTERNS) {
    if (re.test(text)) {
      levels.push(level);
      if (level === 'PRE-FORM ONE') {
        // Don't let "pre-form one" also register as plain FORM I.
        text = text.replace(/pre[-\s]?form(?:\s*(?:one|1|i|moja))?/gi, ' ');
      }
    }
  }
  return levels;
}

function detectStreams(message) {
  const found = [];
  const re = new RegExp(`\\b(${STREAMS.join('|')})\\b`, 'gi');
  let m;
  while ((m = re.exec(String(message || '')))) {
    const s = m[1].toUpperCase();
    if (!found.includes(s)) found.push(s);
  }
  return found;
}

function blockHeader(block) {
  const firstLine = String(block || '').split('\n')[0] || '';
  const m = firstLine.match(/^---\s+(.+?)\s+\/\s+Stream\s+(\S+)\s+\//i);
  return m ? { level: m[1].trim(), stream: m[2].trim(), line: firstLine } : null;
}

function compactFeesSection(section, message) {
  if (!section) return '';
  const parts = section.split(/\n\n?(?=--- |Public page \/school-fee|AI Matters file )/);
  const intro = parts[0];
  const blocks = parts.slice(1).filter((p) => p.startsWith('--- '));
  const extras = parts.slice(1).filter((p) => !p.startsWith('--- '));

  const levels = detectLevels(message);
  const streams = detectStreams(message);
  const picked = [];
  const addBlock = (b) => {
    if (b && !picked.includes(b)) picked.push(b);
  };

  if (levels.length) {
    for (const level of levels) {
      const levelBlocks = blocks.filter((b) => blockHeader(b)?.level === level);
      if (level === 'FORM V' || level === 'FORM VI') {
        const allBlock = levelBlocks.find((b) => /Stream ALL/i.test(b));
        addBlock(allBlock);
        if (streams.length) {
          for (const s of streams) {
            addBlock(levelBlocks.find((b) => blockHeader(b)?.stream.toUpperCase() === s));
          }
        } else {
          for (const b of levelBlocks) {
            if (b !== allBlock) addBlock(b);
          }
        }
      } else {
        for (const b of levelBlocks) addBlock(b);
      }
    }
  } else {
    // No class named: show the main representative notices.
    const pre = blocks.find((b) => blockHeader(b)?.level === 'PRE-FORM ONE');
    const f1 = blocks.find((b) => blockHeader(b)?.level === 'FORM I');
    const f5 = blocks.find((b) => blockHeader(b)?.level === 'FORM V' && /Stream ALL/i.test(b));
    addBlock(pre);
    addBlock(f1);
    addBlock(f5);
  }

  // Keep the fee notice part within a model-friendly budget.
  let out = intro;
  let used = intro.length;
  const BLOCK_BUDGET = 4700;
  for (const b of picked) {
    if (used + b.length + 2 > BLOCK_BUDGET && picked.indexOf(b) > 0) break;
    out += `\n\n${b}`;
    used += b.length + 2;
  }

  const includedHeaders = new Set(picked.map((b) => blockHeader(b)?.line).filter(Boolean));
  const remainingLevels = new Set();
  for (const b of blocks) {
    const h = blockHeader(b);
    if (h && !includedHeaders.has(h.line)) remainingLevels.add(h.level);
  }
  if (remainingLevels.size) {
    out += `\n\nOther published notices exist for: ${[...remainingLevels].join(', ')}. Ask the visitor which class/stream they mean if needed.`;
  }

  // Older public fee page and AI Matters files: keep a short reference only.
  for (const extra of extras.slice(0, 2)) {
    const limit = extra.startsWith('Public page') ? 1400 : 800;
    const trimmed = extra.length > limit ? `${extra.slice(0, limit)}\n[... trimmed ...]` : extra;
    out += `\n\n${trimmed}`;
  }
  return out;
}

const KNOWLEDGE_RE = {
  fees: /ada|malipo|fee|fees|fess|tuition|gharama|garama|price|cost\b|bei\b|shilling|tzs|tsh|pay\b|payment|lipa|bank|akaunti|account|nbc|crdb|contribution|mchango|ujenzi|construction|nusu|installment|fedha|pesa/i,
  opening: /open\b|opening|fungua|kufungua|funguliwa|report|reporting|kuingia|kujiunga|tarehe|date\b|term\b|muhula|semester|kalenda|calendar|break\b|holiday|mapumziko|siku\b/i,
  admissions: /admission|udahili|apply|application|maombi|\bomba\b|nafasi|mahitaji|requirement|darasa\s+la\s+saba|selection|mchujo|register|usajili|enroll|kujiunga|joining/i,
  staff: /staff|teacher|mwalimu|walimu|rector|rektar|headmaster|principal|administrator|management|directory|askofu|padre|priest|subject|masomo|walimu/i,
  results: /result|matokeo|necta|exam|mtihani|grade|division|points|gpa|performance|acsee|csee|psle|ufaulu/i,
  contact: /contact|wasiliana|mawasiliano|phone|simu|email|e-mail|barua\s*pepe|whatsapp|address|anwani|location|mahali|website|tovuti|visit|office|ofisi/i,
  news: /announce|tangazo|news|habari|event|tukio|taarifa|update|activities|shughuli|sherehe/i,
  gallery: /gallery|picha|photo|album|matukio/i,
  alumni: /alumni|graduates|wahitimu|former\s+student|mhitimu/i,
  pages: /about\b|kuhusu|history|historia|founded|mission|dira|vision|student\s+life|maisha\s+ya\s+mwanafunzi|mass\b|misa\b|dorm|bweni|rules|kanuni|policy|sheria/i,
  docs: /document|documents|pdf|policy|sheria|kanuni|letter|barua|timetable|ratiba|form\b/i,
};

function selectRelevantKnowledge(sections, message, { maxChars = 8200 } = {}) {
  const msg = String(message || '');
  const match = {};
  for (const [key, re] of Object.entries(KNOWLEDGE_RE)) match[key] = re.test(msg);
  const anyTopic = Object.values(match).some(Boolean);
  const personIntent =
    /who\s+is|who's|who\s+was|who\s+leads|who\s+teaches|teaches|teacher|mwalimu|walimu|nani|anafundisha|hufundisha|staff\s+directory|rector|archbishop|bishop|vice\s+rector|bursar|dean|leadership|administrator|born|ordained|ordination|biography|\bbio\b|tell\s+me\s+about|profile\s+of|history\s+of\s+fr|when\s+was\s+fr/i.test(
      msg
    );
  const general = !anyTopic && !personIntent;

  // Person/leadership questions should spend the context budget on the
  // people records, not on generic fees/openings/website-guide fillers.
  const generalInfo = general && !personIntent;
  const feesWanted = match.fees || generalInfo;
  const admissionsWanted = match.admissions || generalInfo || match.opening;
  const openingWanted = !personIntent && (!match.fees || match.opening || match.admissions || general);
  const guideWanted =
    !personIntent && (!match.fees || match.contact || match.admissions || match.opening || match.pages || general);
  const head = [];
  let fees = '';
  const rest = [];
  const conditional = [];

  for (const section of sections) {
    if (!section) continue;
    if (section.startsWith('Public website —')) {
      if (guideWanted) head.unshift(section);
    } else if (section.startsWith('=== CONTACT & WEBSITE')) {
      head.push(section);
    } else if (section.startsWith('=== SCHOOL OPENING') || section.startsWith('=== CURRENT OPENING')) {
      if (openingWanted) head.push(section);
    } else if (section.startsWith('=== SCHOOL FEES')) {
      if (feesWanted) fees = compactFeesSection(section, message);
    } else if (section.startsWith('=== ADMISSIONS')) {
      if (admissionsWanted) {
        const limit = match.admissions || general ? 3200 : 1600;
        rest.push(section.length > limit ? `${section.slice(0, limit)}\n[... trimmed ...]` : section);
      }
    } else if (section.startsWith('FAQs')) {
      if (general || match.admissions || match.contact || match.pages || match.staff || match.opening) {
        rest.push(section.length > 2500 ? section.slice(0, 2500) : section);
      }
    } else if (section.startsWith('NECTA results summary')) {
      if (match.results || /\bnecta\b/i.test(msg)) {
        conditional.push(section.slice(0, 4000));
      }
    } else if (section.startsWith('Leadership / administrators')) {
      if (match.staff || match.pages || general || personIntent) conditional.push(section);
    } else if (section.startsWith('Staff directory')) {
      if (match.staff || personIntent) conditional.push(section.slice(0, 3000));
    } else if (section.startsWith('=== SUBJECT TEACHER DIRECTORY')) {
      if (personIntent) conditional.push(section.slice(0, 2500));
    } else if (section.startsWith('School branding')) {
      if (match.contact || match.pages || match.opening || general) conditional.push(section);
    } else if (section.startsWith('Announcements & news')) {
      if (match.news || match.opening || match.admissions) conditional.push(section);
    } else if (section.startsWith('Gallery highlights')) {
      if (match.gallery) conditional.push(section);
    } else if (section.startsWith('Featured alumni')) {
      if (match.alumni) conditional.push(section);
    } else if (section.startsWith('School documents')) {
      if (match.docs) conditional.push(section.slice(0, 2500));
    } else if (section.startsWith('Public Pages CMS')) {
      if (match.pages || match.contact || match.admissions || general) {
        conditional.push(section.slice(0, 2500));
      }
    } else if (match.docs || match.pages) {
      conditional.push(section.slice(0, 1500));
    }
  }

  const parts = [...head];
  if (fees) parts.push(fees);
  // Priority: core facts first, then conditional sections if room remains.
  const optional = [...rest, ...conditional];
  let out = parts.join('\n\n');
  for (const extra of optional) {
    if (out.length + extra.length + 2 > maxChars) continue;
    out += `\n\n${extra}`;
  }
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars - 60)}\n\n[... lower-priority reference text trimmed ...]`;
  }
  return out;
}

async function buildCompactPublicChatContext(query, message, { nectaSummary = '' } = {}) {
  const sections = await buildPublicChatSections(query, { nectaSummary });
  const base = selectRelevantKnowledge(sections, message);
  const teacherLookup = await buildTeacherLookupSection(query, message);
  return teacherLookup ? `${teacherLookup}\n\n${base}` : base;
}

function clearPublicChatContextCache() {
  contextCache = { text: '', expiresAt: 0 };
  sectionsCache = { sections: null, expiresAt: 0 };
  teacherRowsCache = { rows: null, profiles: null, expiresAt: 0 };
}

module.exports = {
  buildPublicChatContext,
  buildCompactPublicChatContext,
  buildTeacherLookupSection,
  buildTeacherDirectorySection,
  selectRelevantKnowledge,
  clearPublicChatContextCache,
  buildFeesHighlightSection,
  buildFeesAnnouncementsSection,
  buildOpeningDatesSection,
  loadLatestFeesGroups,
  buildAdmissionsHighlightSection,
  buildSiteContactHighlightSection,
  PAGE_PATHS,
  PUBLIC_SITE_GUIDE,
};
