/**
 * Rule-based fallback replies when Mistral is unavailable, misconfigured or
 * times out. The tone is deliberately human — a helpful member of the school
 * office, not a script. Replies are bilingual (English / Kiswahili) and always
 * answer the question first, then give one clear next step.
 */

const {
  todayIso,
  extractDatesFromText,
  formatIsoLong,
  compareIso,
  OPENING_CONTEXT_RE,
} = require('./openingDates');
const {
  PRE_FORM_ONE_FEE,
  PRE_FORM_ONE_FEE_EN,
  PRE_FORM_ONE_FEE_SW,
  PRE_FORM_ONE_JOINING_NOTE_EN,
  PRE_FORM_ONE_JOINING_NOTE_SW,
} = require('./preFormOnePolicy');

function getPublicSiteUrl() {
  const raw =
    process.env.FRONTEND_URL ||
    process.env.PUBLIC_SITE_URL ||
    'https://www.arushacatholicseminary.co.tz';
  return String(raw).trim().replace(/\/$/, '');
}

function pickFirst(text, patterns) {
  for (const re of patterns) {
    const m = String(text || '').match(re);
    if (m && m[1] && m[1].trim()) return m[1].trim();
  }
  return '';
}

function extractContactsFromKnowledge(knowledgeBase = '') {
  const kb = String(knowledgeBase);
  const phone = pickFirst(kb, [
    /contact phone:\s*([+\d\s()-]+)/i,
    /^phone:\s*([+\d\s()-]+)$/im,
    /simu:\s*([+\d\s()-]+)/i,
  ]);
  const whatsapp = pickFirst(kb, [
    /contact whatsapp:\s*([+\d\s()-]+)/i,
    /^whatsapp:\s*([+\d\s()-]+)$/im,
  ]);
  const email = pickFirst(kb, [
    /contact email:\s*(\S+@\S+)/i,
    /^email:\s*(\S+@\S+)$/im,
  ]);
  return {
    phone,
    whatsapp,
    email,
    admissionsEmail: pickFirst(kb, [/admissions email:\s*(\S+@\S+)/i]) || email,
    address: pickFirst(kb, [
      /contact address:\s*([^\n]+)/i,
      /^address:\s*([^\n]+)$/im,
    ]),
    officeWeekdays: pickFirst(kb, [/office weekdays:\s*([^\n]+)/i]),
    officeSaturday: pickFirst(kb, [/office saturday:\s*([^\n]+)/i]),
    mapUrl: pickFirst(kb, [/social location:\s*(https?:\/\/\S+)/i]),
  };
}

// ---------------------------------------------------------------------------
// Language detection
// ---------------------------------------------------------------------------

const SWAHILI_MARKERS =
  /\b(na|ya|wa|kwa|ni|za|la|katika|hii|hilo|huyu|wanafunzi|mwanafunzi|shule|seminari|ada|malipo|udahili|darasa|kidato|habari|asante|tafadhali|naomba|nataka|je|gani|ngapi|wapi|lini|vipi|saa|tarehe|leo|kesho|matokeo|walimu|wafanyakazi|mawasiliano|simu|barua|pepe|mahitaji|nafasi|mtoto|mwanangu|nini|kwanini|hapa|pale|yetu|yako|ako|wenu|karibu|hujambo|salamu|mambo|kwaheri|asubuhi|mchana|jioni|usiku|baba|mama|mzazi|mlezi|msaada|sana|ndiyo|hapana)\b/gi;

const ENGLISH_MARKERS =
  /\b(the|is|are|am|was|were|do|does|did|can|could|would|will|how|what|where|when|why|who|which|my|your|our|child|son|daughter|school|fees?|tuition|pay|payment|admission|admissions|apply|application|join|form|standard|seven|results?|necta|contact|phone|email|address|office|hours|located|location|about|please|thanks|thank|hello|hi|hey|good|morning|afternoon|evening|need|want|help|tell|give|send|available|requirements|deadline|date|price|cost|much|many|there|have|has|you|we|they|it|this|that)\b/gi;

function countMatches(text, re) {
  const matches = String(text || '').match(re);
  return matches ? matches.length : 0;
}

/** English when English markers clearly dominate; otherwise Kiswahili. */
function detectLanguage(message) {
  const text = String(message || '');
  const sw = countMatches(text, SWAHILI_MARKERS);
  const en = countMatches(text, ENGLISH_MARKERS);
  return en > sw ? 'en' : 'sw';
}

function prefersSwahili(message) {
  return detectLanguage(message) === 'sw';
}

const t = (lang, en, sw) => (lang === 'en' ? en : sw);

// ---------------------------------------------------------------------------
// Facts extracted from the knowledge base (never invented)
// ---------------------------------------------------------------------------

/** Keep only the fees area so unrelated documents cannot override real amounts. */
function feeSection(knowledgeBase = '') {
  const kb = String(knowledgeBase);
  const start = kb.search(/^=== SCHOOL FEES/im);
  if (start < 0) return kb;
  const end = kb.search(/^=== FAQs?/im);
  return kb.slice(start, end > start ? end : undefined);
}

function latestFeesSection(knowledgeBase = '') {
  const text = String(knowledgeBase || '');
  const start = text.search(/^=== LATEST OFFICIAL FEES ANNOUNCEMENTS/m);
  if (start < 0) return '';
  const rest = text.slice(start);
  const endMatch = rest.slice(1).match(/\n(?:Public page \/school-fee|AI Matters file |=== )/);
  return endMatch ? rest.slice(0, endMatch.index + 1) : rest;
}

/** Parse the newest official fee notices out of the knowledge base. */
function parseLatestFeeGroups(knowledgeBase = '') {
  const section = latestFeesSection(knowledgeBase);
  if (!section) return [];
  const lines = section.split(/\r?\n/);
  const groups = [];
  let current = null;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    const header = line.match(/^---\s+(.*?)\s+---$/);
    if (header) {
      const parts = header[1].split(' / ').map((part) => part.trim());
      const level = parts[0] || '';
      const stream = (parts[1] || '').replace(/^Stream\s+/i, '');
      const year = Number(parts[2]) || 0;
      const term = parts[3] || '';
      current = { level, stream, year, term, lines: [] };
      groups.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return groups;
}

function pickAmount(text, patterns) {
  for (const re of patterns) {
    const m = String(text || '').match(re);
    if (m && m[1]) return m[1].replace(/,/g, '');
  }
  return '';
}

function formatMoney(value) {
  const digits = String(value || '').replace(/[^\d]/g, '');
  if (!digits) return '';
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function nearestIndex(text, re, from) {
  let best = Infinity;
  const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let m;
  while ((m = global.exec(text))) {
    const distance = Math.abs(m.index - from);
    if (distance < best) best = distance;
  }
  return best;
}

function extractAccounts(text) {
  const source = String(text || '');
  let tuitionAccount = '';
  let constructionAccount = '';
  const numberRe = /\b\d{9,}\b/g;
  let m;
  while ((m = numberRe.exec(source))) {
    const number = m[0];
    if (number === tuitionAccount || number === constructionAccount) continue;
    // Look within the surrounding notice window (±140 chars) to identify the
    // account from the nearest bank/label keyword. Handles announcements where
    // both the tuition and construction account appear in the same paragraph.
    const start = Math.max(0, m.index - 140);
    const end = Math.min(source.length, m.index + m[0].length + 90);
    const context = source.slice(start, end).toLowerCase();
    const pos = m.index - start;
    const nbcDist = nearestIndex(context, /nbc/, pos);
    const crdbDist = nearestIndex(context, /crdb/, pos);
    const ujenziDist = nearestIndex(context, /ujenzi|construction/, pos);
    const adaDist = nearestIndex(context, /\bada\b|tuition/, pos);

    let kind = '';
    if (Number.isFinite(nbcDist) || Number.isFinite(crdbDist)) {
      kind = crdbDist < nbcDist ? 'construction' : 'tuition';
    } else if (Number.isFinite(ujenziDist) || Number.isFinite(adaDist)) {
      kind = ujenziDist < adaDist ? 'construction' : 'tuition';
    }

    if (kind === 'construction' && !constructionAccount) {
      constructionAccount = number;
    } else if (kind === 'tuition' && !tuitionAccount) {
      tuitionAccount = number;
    } else if (kind === 'construction' && !tuitionAccount && crdbDist < nbcDist) {
      // Duplicate construction number; leave for the next account.
    }
  }
  return { tuitionAccount, constructionAccount };
}

function parseFeeGroup(group) {
  const text = (group.lines || []).join('\n');
  const accounts = extractAccounts(text);
  const construction = pickAmount(text, [
    /ujenzi[^.\n]{0,90}?(?:Tshs?\.?|Tzs\.?|TShs\.?)\s*([\d,]{6,})/i,
    /(?:Tshs?\.?|Tzs\.?|TShs\.?)\s*([\d,]{6,})\/=\s*kwa kila mwanafunzi[^\n]{0,60}(?:ujenzi|mwaka)/i,
  ]);
  return {
    amount: pickAmount(text, [
      /Ada(?:\s+ya\s+Mwaka)?\s*(?:ni|:|-)?\s*(?:Tshs?\.?|Tzs\.?|TShs\.?)\s*([\d,]{6,})/i,
      /Lipa\s+yote\s*\(?\s*([\d,]{6,})/i,
      /(?:Tshs?\.?|Tzs\.?)\s*([\d,]{6,})\/=\s*kwa mwaka/i,
    ]),
    half: pickAmount(text, [
      /nusu\s*\(?\s*(?:Tshs?\.?|Tzs\.?)?\s*([\d,]{6,})/i,
      /au\s+nusu\s*\(?\s*(?:Tshs?\.?|Tzs\.?)?\s*([\d,]{6,})/i,
    ]),
    construction,
    idFee: pickAmount(text, [
      /([\d,]{4,})\s*\/?=?\s*(?:kwa ajili ya\s*)?KITAMBULISHO/i,
      /KITAMBULISHO[^\d]{0,20}([\d,]{4,})/i,
    ]),
    tuitionAccount: accounts.tuitionAccount,
    constructionAccount: accounts.constructionAccount,
    noCash: /fedha\s+taslimu|hatupokei\s+fedha/i.test(text),
    source: `${group.level} ${group.stream} ${group.year} ${group.term}`.trim(),
  };
}

const FEE_LEVEL_ORDER = {
  'PRE-FORM ONE': 0,
  'FORM I': 1,
  'FORM II': 2,
  'FORM III': 3,
  'FORM IV': 4,
  'FORM V': 5,
  'FORM VI': 6,
};

function canonicalFeeLevel(level) {
  const upper = String(level || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (upper.includes('PRE')) return 'PRE-FORM ONE';
  if (upper === 'FORM I' || upper === 'FORM 1') return 'FORM I';
  if (upper === 'FORM II' || upper === 'FORM 2') return 'FORM II';
  if (upper === 'FORM III' || upper === 'FORM 3') return 'FORM III';
  if (upper === 'FORM IV' || upper === 'FORM 4') return 'FORM IV';
  if (upper === 'FORM V' || upper === 'FORM 5') return 'FORM V';
  if (upper === 'FORM VI' || upper === 'FORM 6') return 'FORM VI';
  return upper;
}

function extractFeeFacts(knowledgeBase = '') {
  const kb = String(knowledgeBase);
  const fees = feeSection(kb);
  const levels = {};

  const groups = parseLatestFeeGroups(kb);
  // For classes with streams, prefer the general/representative notice (ALL,
  // A, NA) so e.g. Form V reports the standard fee rather than one programme.
  const preferred = ['ALL', 'A', 'NA', 'EGM', 'HGL', 'HGE', 'PCB', 'PCM', 'PGM'];
  const streamRank = (stream) => {
    const idx = preferred.indexOf(String(stream || '').toUpperCase());
    return idx === -1 ? 99 : idx;
  };
  groups.sort((a, b) => {
    const order = (FEE_LEVEL_ORDER[canonicalFeeLevel(a.level)] ?? 50) - (FEE_LEVEL_ORDER[canonicalFeeLevel(b.level)] ?? 50);
    if (order) return order;
    return streamRank(a.stream) - streamRank(b.stream);
  });

  for (const group of groups) {
    const key = canonicalFeeLevel(group.level);
    const parsed = parseFeeGroup(group);
    if (!parsed.amount) continue;
    if (!levels[key] || streamRank(group.stream) < levels[key]._rank) {
      levels[key] = { ...parsed, _rank: streamRank(group.stream) };
    }
  }

  const oldPreForm = pickFirst(kb, [
    /TZS\s*([\d,]{6,})\s*\(Pre-Form One\)/i,
    /Pre-Form One[^\n]*?TZS\s*([\d,]{6,})/i,
    /Pre-Form One[^\n]*?Tshs?\.?\s*([\d,]{6,})/i,
    /Pre-Form One[^\n]*?([\d,]{7,})\/=?/i,
  ]);
  const oldFormOne = pickFirst(fees, [
    /Ada ni Tshs?\.?\s*([\d,]{7,})\/=\s*kwa mwaka/i,
    /Tshs?\.?\s*([\d,]{7,})\/=\s*kwa mwaka/i,
    /TZS\s*([\d,]{7,})\s*\(Form One\)/i,
  ]);
  const oldFormFive = pickFirst(fees, [
    /FORM V[\s\S]{0,500}?Tshs?\.?\s*([\d,]{7,})\/=\s*kwa mwaka/i,
    /TZS\s*([\d,]{7,})\s*\((?:full|kamili)\)/i,
  ]);
  const oldConstruction = pickFirst(fees, [
    /Fedha za Ujenzi[^\n]*?Tshs?\.?\s*([\d,]{6,})\/=\s*kwa kila mwanafunzi kwa mwaka/i,
    /Tshs?\.?\s*([\d,]{6,})\/=\s*kwa kila mwanafunzi kwa mwaka/i,
    /TZS\s*([\d,]{6,})\s*\(annual/i,
  ]);
  const oldAccounts = extractAccounts(fees);

  const ensureLevel = (key, fallbackAmount, extra = {}) => {
    if (!levels[key] && fallbackAmount) {
      levels[key] = {
        amount: fallbackAmount,
        construction: oldConstruction,
        tuitionAccount: oldAccounts.tuitionAccount,
        constructionAccount: oldAccounts.constructionAccount,
        ...extra,
      };
    }
  };
  ensureLevel('PRE-FORM ONE', oldPreForm);
  ensureLevel('FORM I', oldFormOne);
  ensureLevel('FORM V', oldFormFive);

  const preForm = levels['PRE-FORM ONE'] || {};
  const formOne = levels['FORM I'] || {};
  const formFive = levels['FORM V'] || {};

  return {
    levels,
    preFormTuition: preForm.amount || oldPreForm,
    preFormConstruction: preForm.construction || oldConstruction,
    preFormIdFee: preForm.idFee || '',
    formOneTuition: formOne.amount || oldFormOne,
    formFiveTuition: formFive.amount || oldFormFive,
    formFiveHalf: formFive.half || '',
    construction: formOne.construction || oldConstruction,
    tuitionAccount:
      formOne.tuitionAccount || preForm.tuitionAccount || oldAccounts.tuitionAccount,
    constructionAccount:
      formOne.constructionAccount ||
      preForm.constructionAccount ||
      oldAccounts.constructionAccount,
  };
}

function extractOpeningInfo(knowledgeBase = '') {
  const kb = String(knowledgeBase || '');
  const statusMatch = kb.match(/^Status:\s*(upcoming|passed|not published)\s*$/im);
  const isoMatch = kb.match(/^Opening date \(ISO\):\s*(\d{4}-\d{2}-\d{2})\s*$/im);
  if (isoMatch) {
    return {
      iso: isoMatch[1],
      status: (statusMatch?.[1] || (isoMatch[1] >= todayIso() ? 'upcoming' : 'passed')).toLowerCase(),
    };
  }

  // Fallback for older/context-free knowledge bases: only read dates on lines
  // that actually talk about school opening/reporting.
  const found = new Set();
  for (const line of kb.split(/\r?\n/)) {
    if (!OPENING_CONTEXT_RE.test(line)) continue;
    for (const hit of extractDatesFromText(line)) found.add(hit.iso);
  }
  if (!found.size) return { iso: '', status: 'not published' };
  const today = todayIso();
  const sorted = [...found].sort((a, b) => compareIso(a, b, today));
  const future = sorted.filter((iso) => iso >= today);
  if (future.length) return { iso: future[0], status: 'upcoming' };
  return { iso: sorted[0], status: 'passed' };
}

function extractLocation(knowledgeBase = '', lang = 'en') {
  const kb = String(knowledgeBase);
  const en = pickFirst(kb, [/(40\s*km from[^\n,]*)/i]);
  const sw = pickFirst(kb, [/(40\s*km kutoka[^\n,]*)/i]);
  if (lang === 'sw') {
    return sw || en || pickFirst(kb, [/(40\s*km[^\n,]*)/i]);
  }
  return en || sw || pickFirst(kb, [/(40\s*km[^\n,]*)/i]);
}

function extractPreFormIntake(knowledgeBase = '', lang = 'en') {
  const kb = String(knowledgeBase);
  const raw = pickFirst(kb, [
    /Pre-Form One Intake[,\s]+([A-Za-z]+)/i,
    /Pre-Form One[^\n]*?(Oktoba|October)/i,
  ]);
  if (!raw) return '';
  if (lang === 'sw') {
    const englishToSwahili = {
      january: 'Januari',
      february: 'Februari',
      march: 'Machi',
      april: 'Aprili',
      may: 'Mei',
      june: 'Juni',
      july: 'Julai',
      august: 'Agosti',
      september: 'Septemba',
      october: 'Oktoba',
      november: 'Novemba',
      december: 'Desemba',
    };
    return englishToSwahili[raw.toLowerCase()] || raw;
  }
  return raw;
}

function extractFoundedYear(knowledgeBase = '') {
  return pickFirst(knowledgeBase, [
    /ilianzishwa mwaka\s*\*{0,2}(\d{4})/i,
    /founded in\s*(\d{4})/i,
  ]);
}

const SWAHILI_MONTHS = {
  januari: 'January',
  februari: 'February',
  machi: 'March',
  aprili: 'April',
  mei: 'May',
  juni: 'June',
  julai: 'July',
  agosti: 'August',
  septemba: 'September',
  oktoba: 'October',
  novemba: 'November',
  desemba: 'December',
};

function englishDate(dateText) {
  const raw = String(dateText || '').trim();
  return raw.replace(/\b([A-Za-z]+)\b/g, (word) => {
    const key = word.toLowerCase();
    return SWAHILI_MONTHS[key] ? SWAHILI_MONTHS[key] : word;
  });
}

const MONTH_INDEX = {
  january: 0,
  januari: 0,
  february: 1,
  februari: 1,
  march: 2,
  machi: 2,
  april: 3,
  aprili: 3,
  may: 4,
  mei: 4,
  june: 5,
  juni: 5,
  july: 6,
  julai: 6,
  august: 7,
  agosti: 7,
  september: 8,
  septemba: 8,
  october: 9,
  oktoba: 9,
  november: 10,
  novemba: 10,
  december: 11,
  desemba: 11,
};

/** True when the notice date is before today in Tanzania. */
function noticeDateIsPast(dateText) {
  const m = String(dateText || '').match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
  if (!m) return false;
  const month = MONTH_INDEX[m[2].toLowerCase()];
  if (month == null) return false;

  const notice = Date.UTC(parseInt(m[3], 10), month, parseInt(m[1], 10));
  const todayParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Dar_es_Salaam',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const [year, monthNumber, day] = todayParts.split('-').map(Number);
  const today = Date.UTC(year, monthNumber - 1, day);
  return notice < today;
}

// ---------------------------------------------------------------------------
// Small human touches
// ---------------------------------------------------------------------------

function buildGreetingReply(lang) {
  return t(
    lang,
    'Hello! Welcome to ARUCASE. I can help with fees, admissions, results or contact details — what would you like to know?',
    'Habari! Karibu ARUCASE. Naweza kukusaidia kuhusu ada, udahili, matokeo au mawasiliano — ungependa kujua nini?'
  );
}

function buildThanksReply(lang) {
  return t(
    lang,
    "You're very welcome — I'm glad I could help. If anything else comes up, just ask.",
    'Karibu sana — nimefurahi kukusaidia. Kama una swali lingine, uliza tu.'
  );
}

function buildByeReply(lang) {
  return t(
    lang,
    'Goodbye — all the best, and thank you for reaching out to ARUCASE.',
    'Kwaheri, na kila la kheri. Asante kwa kuwasiliana na ARUCASE.'
  );
}

function buildIdentityReply(lang) {
  return t(
    lang,
    'I’m the ARUCASE online assistant. I can help with school fees, admissions (including Pre-Form One), results, staff and contact details. What can I help you with?',
    'Mimi ni msaidizi wa mtandaoni wa ARUCASE. Naweza kukusaidia kuhusu ada, udahili (pamoja na Pre-Form One), matokeo, wafanyakazi na mawasiliano. Naweza kukusaidia nini?'
  );
}

/**
 * Trivial messages that don't need Mistral or a database round-trip.
 * Returns null for anything that needs a real answer.
 */
function buildInstantChatReply(userMessage) {
  const text = String(userMessage || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!text || text.length > 60) return null;
  const core = text.replace(/[!?.,…]+$/g, '').trim();
  const lang = detectLanguage(userMessage);

  if (
    /^(hi|hello|hey|good (morning|afternoon|evening|night)|habari( ya (asubuhi|mchana|jioni|usiku))?( yako| zenu| yenu)?|hujambo|sijambo|salamu|mambo( vipi)?|vipi|shikamoo)( there| tena)?$/.test(
      core
    )
  ) {
    return buildGreetingReply(lang);
  }
  if (
    /^(asante( sana)?( kwa (msaada|muda))?|asanteni|thank(s| you)( so much| very much)?|thank u|thx|many thanks)$/.test(core)
  ) {
    return buildThanksReply(lang);
  }
  if (/^(bye|goodbye|kwaheri|baadaye|see you|tutaonana)( later| tena)?$/.test(core)) {
    return buildByeReply(lang);
  }
  if (
    /^(who are you|what are you|what is your name|nani wewe|wewe ni nani|jina lako nani|jina lako ni nani|what can you do|what do you help with|unaweza kufanya nini|unasaidia nini|i have a question|nina swali|i need help|help me( with something)?|can you help( me)?|naomba msaada|help|msaada)$/.test(
      core
    )
  ) {
    return buildIdentityReply(lang);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Topic replies
// ---------------------------------------------------------------------------

function prettyAddress(address) {
  return String(address || '')
    .replace(/P\.?\s*o\.?\s*Box/i, 'P.O. Box')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A natural contact phrase: "call … or WhatsApp …, or email …". */
function contactClause(lang, contacts) {
  const parts = [];
  const phone = contacts.phone;
  const whatsapp = contacts.whatsapp && contacts.whatsapp !== phone ? contacts.whatsapp : '';
  const email = contacts.admissionsEmail || contacts.email;

  if (phone && whatsapp) {
    parts.push(t(lang, `call ${phone} or WhatsApp ${whatsapp}`, `piga simu ${phone} au WhatsApp ${whatsapp}`));
  } else if (phone) {
    parts.push(t(lang, `call or WhatsApp ${phone}`, `piga simu au WhatsApp ${phone}`));
  } else if (whatsapp) {
    parts.push(`WhatsApp ${whatsapp}`);
  }
  if (email) {
    parts.push(t(lang, `email ${email}`, `barua pepe ${email}`));
  }
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(', ')}${t(lang, ', or ', ', au ')}${parts[parts.length - 1]}`;
}

function buildWebsiteReply(lang) {
  const site = getPublicSiteUrl();
  return t(
    lang,
    `Our official website is ${site}. You’ll find fees, admissions, results and contact details there.`,
    `Tovuti rasmi ni ${site}. Utapata ada, udahili, matokeo na mawasiliano hapo.`
  );
}

const FEE_LEVEL_LABELS = {
  'PRE-FORM ONE': { en: 'Pre-Form One', sw: 'Pre-Form One' },
  'FORM I': { en: 'Form One', sw: 'Kidato cha Kwanza' },
  'FORM II': { en: 'Form Two', sw: 'Kidato cha Pili' },
  'FORM III': { en: 'Form Three', sw: 'Kidato cha Tatu' },
  'FORM IV': { en: 'Form Four', sw: 'Kidato cha Nne' },
  'FORM V': { en: 'Form Five', sw: 'Kidato cha Tano' },
  'FORM VI': { en: 'Form Six', sw: 'Kidato cha Sita' },
};

function detectFeeLevel(message) {
  const text = String(message || '').toLowerCase();
  if (/pre.?form|preform/.test(text)) return 'PRE-FORM ONE';
  if (/form\s*(?:six|6)\b|kidato\s*cha\s*sita/.test(text)) return 'FORM VI';
  if (/form\s*(?:five|5)\b|kidato\s*cha\s*tano/.test(text)) return 'FORM V';
  if (/form\s*(?:four|4|iv)\b|kidato\s*cha\s*nne/.test(text)) return 'FORM IV';
  if (/form\s*(?:three|3|iii)\b|kidato\s*cha\s*tatu/.test(text)) return 'FORM III';
  if (/form\s*(?:two|2|ii)\b|kidato\s*cha\s*pili/.test(text)) return 'FORM II';
  if (/form\s*(?:one|1|i)\b|kidato\s*cha\s*kwanza/.test(text)) return 'FORM I';
  return '';
}

function buildFeesReply(userMessage, lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const facts = extractFeeFacts(knowledgeBase);
  const detected = detectFeeLevel(userMessage);
  const money = (value) => {
    const formatted = formatMoney(value);
    if (!formatted) return '';
    return lang === 'en' ? `TZS ${formatted}` : `Tsh ${formatted}`;
  };
  const labelFor = (key) => (FEE_LEVEL_LABELS[key] ? FEE_LEVEL_LABELS[key][lang] : key);

  const selected =
    detected && facts.levels[detected] && facts.levels[detected].amount
      ? { key: detected, facts: facts.levels[detected] }
      : null;

  if (detected === 'PRE-FORM ONE') {
    return t(
      lang,
      `The Pre-Form One fee is ${money(PRE_FORM_ONE_FEE)}. ${PRE_FORM_ONE_JOINING_NOTE_EN} Admissions details: ${site}/admissions`,
      `Ada ya Pre-Form One ni ${money(PRE_FORM_ONE_FEE)}. ${PRE_FORM_ONE_JOINING_NOTE_SW} Maelezo ya udahili: ${site}/admissions`
    );
  }

  let reply = '';

  if (selected) {
    const half = selected.facts.half ? money(selected.facts.half) : '';
    reply = t(
      lang,
      `Under the current school notice, ${labelFor(selected.key)} tuition is ${money(selected.facts.amount)} per year${half ? ` (or ${half} if paying half)` : ''}.`,
      `Kwa tangazo la sasa la shule, ada ya ${labelFor(selected.key)} ni ${money(selected.facts.amount)} kwa mwaka${half ? ` (au ${half} kama unalipa nusu)` : ''}.`
    );
  } else {
    const sampleKeys = ['FORM I', 'PRE-FORM ONE'].filter(
      (key) => facts.levels[key] && facts.levels[key].amount
    );
    if (detected) {
      const fallbackKey = sampleKeys[0];
      reply = t(
        lang,
        fallbackKey
          ? `I don't have a separate published fee for ${labelFor(detected)} yet. For reference, ${labelFor(fallbackKey)} is ${money(facts.levels[fallbackKey].amount)} per year - please check ${site}/school-fee or contact the office to confirm.`
          : `I don't have the published fee for ${labelFor(detected)} yet. Please check ${site}/school-fee or contact the school office.`,
        fallbackKey
          ? `Bado sina ada maalum ya ${labelFor(detected)} kwenye tangazo la sasa. Kwa kumbukumbu, ${labelFor(fallbackKey)} ni ${money(facts.levels[fallbackKey].amount)} kwa mwaka - tafadhali angalia ${site}/school-fee au wasiliana na ofisi kuthibitisha.`
          : `Bado sina ada ya ${labelFor(detected)} kwenye tangazo la sasa. Tafadhali angalia ${site}/school-fee au wasiliana na ofisi ya shule.`
      );
    } else if (sampleKeys.length) {
      const list = sampleKeys
        .map((key) => {
          const amount =
            key === 'PRE-FORM ONE'
              ? money(PRE_FORM_ONE_FEE)
              : money(facts.levels[key].amount);
          if (key === 'PRE-FORM ONE') return `${labelFor(key)} ${amount}`;
          return t(
            lang,
            `${labelFor(key)} ${amount} per year`,
            `${labelFor(key)} ${amount} kwa mwaka`
          );
        })
        .join('; ');
      reply = t(
        lang,
        `It depends on the class. Under the current school notice: ${list}. Which class do you need?`,
        `Inategemea kidato. Kwa tangazo la sasa la shule: ${list}. Unahitaji ada ya kidato gani?`
      );
      if (sampleKeys.includes('PRE-FORM ONE')) {
        reply += t(
          lang,
          ` For Pre-Form One, ${PRE_FORM_ONE_JOINING_NOTE_EN.toLowerCase()}`,
          ` Kwa Pre-Form One, ${PRE_FORM_ONE_JOINING_NOTE_SW.toLowerCase()}`
        );
      }
    } else {
      reply = t(
        lang,
        'The current fee schedule is on our school-fee page - I do not want to quote an old amount.',
        'Orodha ya ada ya sasa ipo kwenye ukurasa wa ada - sitaki kukupa kiasi cha zamani.'
      );
    }
  }

  const primaryFacts = selected
    ? selected.facts
    : facts.levels['FORM I'] || facts.levels['PRE-FORM ONE'] || facts;

  const construction = selected
    ? selected.key === 'PRE-FORM ONE'
      ? selected.facts.construction || facts.preFormConstruction
      : selected.facts.construction || facts.construction
    : facts.construction;

  if (construction && (selected || !detected)) {
    reply += t(
      lang,
      ` There is also a construction contribution of ${money(construction)} per student per year.`,
      ` Kuna pia mchango wa ujenzi wa ${money(construction)} kwa mwanafunzi kwa mwaka.`
    );
  }
  if (selected && selected.key === 'PRE-FORM ONE' && selected.facts.idFee) {
    reply += t(
      lang,
      ` Please also bring ${money(selected.facts.idFee)} for the student ID card.`,
      ` Pia aje na ${money(selected.facts.idFee)} kwa ajili ya kitambulisho.`
    );
  }

  const tuitionAccount = primaryFacts.tuitionAccount || facts.tuitionAccount;
  const constructionAccount = primaryFacts.constructionAccount || facts.constructionAccount;
  if (tuitionAccount || constructionAccount) {
    if (tuitionAccount) {
      reply += t(
        lang,
        ` Pay tuition into the NBC Arusha Branch account ${tuitionAccount}`,
        ` Lipa ada kwenye akaunti ya NBC Arusha Branch namba ${tuitionAccount}`
      );
      if (constructionAccount && (selected ? selected.key !== 'PRE-FORM ONE' || construction : true)) {
        reply += t(
          lang,
          `, and construction into the separate CRDB account ${constructionAccount}.`,
          `, na mchango wa ujenzi kwenye akaunti ya CRDB namba ${constructionAccount}.`
        );
      } else {
        reply += '.';
      }
    } else if (constructionAccount) {
      reply += t(
        lang,
        ` Construction is paid into the CRDB account ${constructionAccount}.`,
        ` Mchango wa ujenzi unalipwa kwenye akaunti ya CRDB namba ${constructionAccount}.`
      );
    }
    reply += t(
      lang,
      ' Bring the bank slip - the school does not accept cash.',
      ' Leta bank slip - shule haipokei fedha taslimu.'
    );
  }

  if (selected || !detected) {
    reply += t(
      lang,
      ' You can pay the full amount, or half at the start of the year or term.',
      ' Unaweza kulipa yote, au nusu mwanzoni mwa mwaka au muhula.'
    );
  }

  reply += t(lang, ` Full breakdown: ${site}/school-fee.`, ` Maelezo yote: ${site}/school-fee.`);
  return reply;
}

function buildCashPolicyReply(lang, knowledgeBase) {
  const facts = extractFeeFacts(knowledgeBase);
  const tuitionAccount = facts.tuitionAccount;
  const constructionAccount = facts.constructionAccount;
  if (!tuitionAccount && !constructionAccount) {
    return t(
      lang,
      'The school does not accept cash. Please pay through the bank accounts shown on the school-fee page and bring the bank slip.',
      'Shule haipokei fedha taslimu. Tafadhali lipa kupitia akaunti za benki zilizo kwenye ukurasa wa ada na ulete bank slip.'
    );
  }
  let reply = t(lang, 'No - the school does not accept cash.', 'Hapana - shule haipokei fedha taslimu.');
  if (tuitionAccount) {
    reply += t(
      lang,
      ` Pay tuition into the NBC Arusha Branch account ${tuitionAccount}`,
      ` Lipa ada kwenye akaunti ya NBC Arusha Branch namba ${tuitionAccount}`
    );
    if (constructionAccount) {
      reply += t(
        lang,
        `, and construction into the CRDB account ${constructionAccount}.`,
        `, na mchango wa ujenzi kwenye akaunti ya CRDB namba ${constructionAccount}.`
      );
    } else {
      reply += '.';
    }
  } else if (constructionAccount) {
    reply += t(
      lang,
      ` Construction is paid into the CRDB account ${constructionAccount}.`,
      ` Mchango wa ujenzi unalipwa kwenye akaunti ya CRDB namba ${constructionAccount}.`
    );
  }
  reply += t(
    lang,
    ' Bring the bank slip after paying.',
    ' Leta bank slip baada ya malipo.'
  );
  return reply;
}

function buildAdmissionsReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const contacts = extractContactsFromKnowledge(knowledgeBase);
  const contact = contactClause(lang, contacts);
  const opening = extractOpeningInfo(knowledgeBase);
  let reply = t(
    lang,
    `Start with the requirements and steps on ${site}/admissions, then apply online at ${site}/admissions/apply. Places and dates depend on the current announcements, so check ${site}/announcements before you apply.`,
    `Anza kwa kuangalia mahitaji na hatua kwenye ${site}/admissions, kisha omba mtandaoni kupitia ${site}/admissions/apply. Nafasi na tarehe hutegemea matangazo ya sasa, kwa hiyo angalia ${site}/announcements kabla ya kuomba.`
  );
  if (opening && opening.status === 'upcoming' && opening.iso) {
    const when = formatIsoLong(opening.iso, lang);
    reply += t(
      lang,
      ` The current school notice also says students report on ${when}.`,
      ` Tangazo la sasa la shule pia linasema wanafunzi wanaripoti ${when}.`
    );
  }
  if (contact) {
    reply += t(
      lang,
      ` If you need help from the admissions office, ${contact}.`,
      ` Kama unahitaji msaada kutoka ofisi ya udahili, ${contact}.`
    );
  } else {
    reply += t(lang, ` More help: ${site}/contact.`, ` Msaada zaidi: ${site}/contact.`);
  }
  return reply;
}

function buildPreFormReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const contacts = extractContactsFromKnowledge(knowledgeBase);
  const contact = contactClause(lang, contacts);
  const opening = extractOpeningInfo(knowledgeBase);
  const intake = extractPreFormIntake(knowledgeBase, lang);

  let reply;
  if (opening && opening.status === 'upcoming' && opening.iso) {
    const when = formatIsoLong(opening.iso, lang);
    reply = t(
      lang,
      `The current school notice says Pre-Form One students report on ${when}, together with the other students. Requirements and the application steps are on ${site}/admissions, and you can apply at ${site}/admissions/apply.`,
      `Tangazo la sasa la shule linasema wanafunzi wa Pre-Form One wanaripoti ${when}, pamoja na wanafunzi wengine. Mahitaji na hatua za maombi yapo kwenye ${site}/admissions, na unaweza kuomba kupitia ${site}/admissions/apply.`
    );
  } else if (intake) {
    reply = t(
      lang,
      `The Pre-Form One intake is usually in ${intake}. Requirements and the application steps are on ${site}/admissions, and you can apply at ${site}/admissions/apply. Check ${site}/announcements for the current dates.`,
      `Udahili wa Pre-Form One huwa mwezi wa ${intake}. Mahitaji na hatua za maombi yapo kwenye ${site}/admissions, na unaweza kuomba kupitia ${site}/admissions/apply. Angalia ${site}/announcements kwa tarehe za sasa.`
    );
  } else {
    reply = t(
      lang,
      `Pre-Form One requirements and application steps are on ${site}/admissions, and you can apply at ${site}/admissions/apply. Check ${site}/announcements for this year's dates.`,
      `Mahitaji na hatua za maombi ya Pre-Form One yapo kwenye ${site}/admissions, na unaweza kuomba kupitia ${site}/admissions/apply. Angalia ${site}/announcements kwa tarehe za mwaka huu.`
    );
  }

  reply += t(
    lang,
    ` The Pre-Form One fee is ${PRE_FORM_ONE_FEE_EN}. ${PRE_FORM_ONE_JOINING_NOTE_EN}`,
    ` Ada ya Pre-Form One ni ${PRE_FORM_ONE_FEE_SW}. ${PRE_FORM_ONE_JOINING_NOTE_SW}`
  );

  reply += contact
    ? t(lang, ` For details, ${contact}.`, ` Kwa maelezo zaidi, ${contact}.`)
    : t(lang, ` More help: ${site}/contact.`, ` Msaada zaidi: ${site}/contact.`);
  return reply;
}

function buildContactReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const contacts = extractContactsFromKnowledge(knowledgeBase);
  const location = extractLocation(knowledgeBase, lang);
  const contact = contactClause(lang, contacts);
  const address = prettyAddress(contacts.address);

  let reply = contact
    ? t(lang, `To get in touch, ${contact}.`, `Kwa mawasiliano, ${contact}.`)
    : t(lang, `Our contact details are on ${site}/contact.`, `Mawasiliano yetu yapo kwenye ${site}/contact.`);

  if (location) {
    reply += t(lang, ` We’re ${location}.`, ` Tupo ${location}.`);
  }
  if (address) {
    reply += t(lang, ` Post: ${address}.`, ` Barua: ${address}.`);
  }
  reply += t(
    lang,
    ` The map and office hours are on ${site}/contact.`,
    ` Ramani na saa za ofisi zipo kwenye ${site}/contact.`
  );
  return reply;
}

function buildResultsReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const contacts = extractContactsFromKnowledge(knowledgeBase);
  const contact = contactClause(lang, contacts);
  let reply = t(
    lang,
    `Parents and students can check results with the admission number at ${site}/student-report. NECTA results are at ${site}/necta-results.`,
    `Wazazi na wanafunzi wanaweza kuangalia matokeo kwa namba ya usajili kwenye ${site}/student-report. Matokeo ya NECTA yapo kwenye ${site}/necta-results.`
  );
  if (contact) {
    reply += t(
      lang,
      ` If a result is missing, ${contact} — the office will help.`,
      ` Kama matokeo hayapatikani, ${contact} — ofisi itakusaidia.`
    );
  }
  return reply;
}

function buildStaffReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const contacts = extractContactsFromKnowledge(knowledgeBase);
  const contact = contactClause(lang, contacts);
  let reply = t(
    lang,
    `Our staff directory — including teachers and their subjects — is at ${site}/staff.`,
    `Orodha ya wafanyakazi — pamoja na walimu na masomo yao — ipo kwenye ${site}/staff.`
  );
  reply += contact
    ? t(lang, ` For a specific office, ${contact}.`, ` Kwa ofisi fulani, ${contact}.`)
    : t(lang, ` Office contacts are on ${site}/contact.`, ` Mawasiliano ya ofisi yapo kwenye ${site}/contact.`);
  return reply;
}

function buildAboutReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const year = extractFoundedYear(knowledgeBase);
  const founded = year
    ? t(lang, `, founded in ${year}`, `, ilianzishwa mwaka ${year}`)
    : '';
  return t(
    lang,
    `Arusha Catholic Seminary (ARUCASE) is a Catholic secondary seminary at Oldonyosambu in Arusha${founded}. We form young men academically, spiritually and morally. You can read more at ${site}/about.`,
    `Seminari ya Kikatoliki Arusha (ARUCASE) ni seminari ya sekondari ya Kikatoliki iliyopo Oldonyosambu, Arusha${founded}. Tunalenga kuwajenga vijana wa kiume kitaaluma, kiroho na kiadili. Soma zaidi kwenye ${site}/about.`
  );
}

function buildOpeningReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const contacts = extractContactsFromKnowledge(knowledgeBase);
  const contact = contactClause(lang, contacts);
  const info = extractOpeningInfo(knowledgeBase);

  if (!info || info.status === 'not published' || !info.iso) {
    return t(
      lang,
      `No new opening or reporting date is published yet. Please check ${site}/announcements before travelling${contact ? `, or ${contact}` : ', or call the school office'}.`,
      `Tarehe mpya ya kufungua shule bado haijatolewa. Tafadhali angalia ${site}/announcements kabla ya safari${contact ? `, au ${contact}` : ', au piga simu ofisi ya shule'}.`
    );
  }

  if (info.status === 'passed') {
    const shown = formatIsoLong(info.iso, lang);
    return t(
      lang,
      `The latest official notice we have mentions ${shown}, but that date has already passed and no newer date has been published yet. Please check ${site}/announcements or ${contact || 'contact the school office'} for the confirmed reporting date.`,
      `Tangazo la hivi karibuni linasema ${shown}, lakini tarehe hiyo imeshapita na tarehe mpya bado haijatolewa. Tafadhali angalia ${site}/announcements au ${contact || 'wasiliana na ofisi ya shule'} kwa tarehe kamili ya kuripoti.`
    );
  }

  const whenEn = formatIsoLong(info.iso, 'en');
  const whenSw = formatIsoLong(info.iso, 'sw');
  if (info.iso === todayIso()) {
    return t(
      lang,
      `School opens today, ${whenEn}. Please arrive on time and bring what the current notice asks for.${contact ? ` If you need help, ${contact}.` : ''}`,
      `Shule inafunguliwa leo, ${whenSw}. Tafadhali fika kwa wakati na uje na mahitaji yaliyo kwenye tangazo la sasa.${contact ? ` Kama unahitaji msaada, ${contact}.` : ''}`
    );
  }

  return t(
    lang,
    `School opens on ${whenEn}. Please arrive on time and bring what the current notice asks for.${contact ? ` If you need help, ${contact}.` : ` Check ${site}/announcements for the full notice.`}`,
    `Shule inafunguliwa ${whenSw}. Tafadhali fika kwa wakati na uje na mahitaji yaliyo kwenye tangazo la sasa.${contact ? ` Kama unahitaji msaada, ${contact}.` : ` Angalia ${site}/announcements kwa tangazo kamili.`}`
  );
}

function buildUnknownReply(lang, knowledgeBase) {
  const site = getPublicSiteUrl();
  const contacts = extractContactsFromKnowledge(knowledgeBase);
  const contact = contactClause(lang, contacts);
  if (contact) {
    return t(
      lang,
      `I’d rather not guess on that one. Please ${contact}. You can also use ${site}/contact — the office will help you directly.`,
      `Sitaki kukisia jibu kuhusu hilo. Tafadhali ${contact}. Unaweza pia kutumia ${site}/contact — ofisi itakusaidia moja kwa moja.`
    );
  }
  return t(
    lang,
    `I’d rather not guess on that one. Please use ${site}/contact to reach the school office — they’ll help you directly.`,
    `Sitaki kukisia jibu kuhusu hilo. Tafadhali tumia ${site}/contact kufikia ofisi ya shule — watakusaidia moja kwa moja.`
  );
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * @param {string} userMessage
 * @param {string} [knowledgeBase]
 * @returns {string}
 */
function buildChatFallbackReply(userMessage, knowledgeBase = '') {
  const message = String(userMessage || '').trim();
  const lang = detectLanguage(message);
  const text = message.toLowerCase();

  if (!message) return buildGreetingReply(lang);

  const instant = buildInstantChatReply(message);
  if (instant) return instant;

  const { isTodayDateQuestion, buildTodayDateReply } = require('./chatCurrentDate');
  if (isTodayDateQuestion(message)) {
    return buildTodayDateReply(message);
  }

  if (
    !/pre.?form|preform/i.test(text) &&
    /kufungua shule|shule\s+(?:inafungua|itafunguliwa|inafunguka)|tarehe\s+ya\s+kufungua|wanafunzi\s+(?:wanaripoti|watafungua|wanaanza)|muhula\s+(?:unaanza|uanze)|school\s+(?:open|opens|reopen|reopens|start|starts)|opening\s+date|reporting\s+date|when\s+does\s+school\s+(?:open|start|reopen)|when\s+do\s+students\s+report|shule\s+inaanza\s+lini|inaanza\s+lini/i.test(
      text
    )
  ) {
    return buildOpeningReply(lang, knowledgeBase);
  }

  if (/fedha\s+taslimu|pesa\s+taslimu|\bcash\b|kwa\s+mkono|hand\s+payment|pay\s+in\s+cash/i.test(text)) {
    return buildCashPolicyReply(lang, knowledgeBase);
  }

  if (/ada|malipo|fee|fees|tuition|tzs|pesa|gharama|cost|price|bei|kiasi|shilingi|pay|payment|school fee|how much/i.test(text)) {
    let reply = buildFeesReply(message, lang, knowledgeBase);
    if (/bring|aje na|mahitaji|requirements|vifaa|sare|matandiko|what should/i.test(text)) {
      const site = getPublicSiteUrl();
      reply += t(
        lang,
        ` For the full list of what to bring and requirements, see ${site}/admissions or the current notice on ${site}/announcements.`,
        ` Kwa orodha kamili ya mahitaji na vitu vya kuleta, angalia ${site}/admissions au tangazo la sasa kwenye ${site}/announcements.`
      );
    }
    return reply;
  }

  if (/url|tovuti|website|link|web site|anwani ya tovuti/i.test(text)) {
    if (/email|barua\s*pepe|phone|simu|whatsapp|contact|mawasiliano|address|anwani/i.test(text)) {
      const site = getPublicSiteUrl();
      const contact = contactClause(lang, extractContactsFromKnowledge(knowledgeBase));
      return contact
        ? t(
            lang,
            `Our official website is ${site}. You can reach the office by ${contact}.`,
            `Tovuti rasmi ni ${site}. Unaweza kuwafikia ofisi kwa ${contact}.`
          )
        : buildWebsiteReply(lang);
    }
    return buildWebsiteReply(lang);
  }

  if (/pre.?form|preform|pre form one/i.test(text)) {
    return buildPreFormReply(lang, knowledgeBase);
  }

  if (/matokeo|result|results|necta|ripoti|report card|student report|exam/i.test(text)) {
    return buildResultsReply(lang, knowledgeBase);
  }

  if (/udahili|admission|admissions|apply|application|nafasi|darasa la saba|standard seven|join form|kujiunga|mahitaji|requirements|deadline|tarehe za maombi/i.test(text)) {
    return buildAdmissionsReply(lang, knowledgeBase);
  }

  if (/simu|namba|phone|whatsapp|barua pepe|email|wasiliana|mawasiliano|contact|address|anwani|location|located|wapi|mlipo|office hours|saa za ofisi|ramani|map|oldonyosambu|arusha/i.test(text)) {
    return buildContactReply(lang, knowledgeBase);
  }

  if (/walimu|teacher|teachers|staff|wafanyakazi|mwalimu|headmaster|rector|mkuu/i.test(text)) {
    return buildStaffReply(lang, knowledgeBase);
  }

  if (/kuhusu|about|seminari|seminary|history|historia|shule yenu|school profile/i.test(text)) {
    return buildAboutReply(lang, knowledgeBase);
  }

  // A short, polite "where do I go?" answer is more useful than a dead end.
  return buildUnknownReply(lang, knowledgeBase);
}

module.exports = {
  getPublicSiteUrl,
  buildChatFallbackReply,
  buildInstantChatReply,
  extractContactsFromKnowledge,
  detectLanguage,
  prefersSwahili,
};
