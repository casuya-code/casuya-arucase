/**
 * Shared helpers for reading and writing school opening/reporting dates.
 * Dates on the site are written by hand in mixed formats (08.01.2027,
 * 3 Julai 2026, 2027-01-08), so we normalise them to ISO before comparing
 * or formatting them for the chatbot.
 */

const TZ = 'Africa/Dar_es_Salaam';

const MONTHS = {
  januari: 1,
  january: 1,
  februari: 2,
  february: 2,
  machi: 3,
  march: 3,
  aprili: 4,
  april: 4,
  mei: 5,
  may: 5,
  juni: 6,
  june: 6,
  julai: 7,
  july: 7,
  agosti: 8,
  august: 8,
  septemba: 9,
  september: 9,
  oktoba: 10,
  october: 10,
  novemba: 11,
  november: 11,
  desemba: 12,
  december: 12,
};

const MONTHS_EN = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MONTHS_SW = [
  'Januari',
  'Februari',
  'Machi',
  'Aprili',
  'Mei',
  'Juni',
  'Julai',
  'Agosti',
  'Septemba',
  'Oktoba',
  'Novemba',
  'Desemba',
];

const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAYS_SW = ['Jumapili', 'Jumatatu', 'Jumanne', 'Jumatano', 'Alhamisi', 'Ijumaa', 'Jumamosi'];

const OPENING_CONTEXT_RE =
  /shule\s+itafunguli|kufungua\s+shule|tarehe\s+ya\s+kufungua|wanafunzi\s+wanaripoti|wanafunzi\s+watafungua|kufungua\s+masomo|opening\s+date|reporting\s+date|school\s+(?:re)?opens?|students?\s+report|wanafunzi\s+watakaoanza|shule\s+inafunguka/i;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function isValidYmd(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function toIso(year, month, day) {
  if (!isValidYmd(year, month, day)) return '';
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Today's date in Tanzania as YYYY-MM-DD. */
function todayIso(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * Pull every plausible calendar date out of free text.
 * Handles DD.MM.YYYY, DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD and
 * "8 Januari 2027" / "8 January 2027".
 * @returns {Array<{iso: string, raw: string, index: number}>}
 */
function extractDatesFromText(text) {
  const source = String(text || '');
  const found = [];
  const seen = new Set();

  const push = (iso, raw, index) => {
    if (!iso) return;
    const key = `${iso}@${index}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ iso, raw, index });
  };

  // ISO first (so it is not also read as DD-MM-YYYY).
  const isoRe = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g;
  let m;
  while ((m = isoRe.exec(source))) {
    push(toIso(Number(m[1]), Number(m[2]), Number(m[3])), m[0], m.index);
  }

  // Tanzanian numeric dates: day first.
  const numericRe = /(^|[^\d])(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{4})(?!\d)/g;
  while ((m = numericRe.exec(source))) {
    const index = m.index + m[1].length;
    const raw = `${m[2]}${source.slice(index + m[2].length, index + m[0].length - m[1].length)}`;
    push(toIso(Number(m[4]), Number(m[3]), Number(m[2])), raw.trim(), index);
  }

  // "8 Januari 2027", "8th January 2027", "8 Jan 2027" (we check full month names).
  const namedRe = /\b(\d{1,2})(?:st|nd|rd|th)?[\s.]+([A-Za-z]+)[\s,]+(\d{4})\b/g;
  while ((m = namedRe.exec(source))) {
    const month = MONTHS[m[2].toLowerCase()];
    if (!month) continue;
    push(toIso(Number(m[3]), month, Number(m[1])), m[0], m.index);
  }

  return found;
}

/** Dates in lines that actually talk about opening/reporting. */
function extractOpeningDatesFromText(text) {
  const source = String(text || '');
  const candidates = [];
  const lines = source.split(/\r?\n/);
  let offset = 0;
  for (const line of lines) {
    const relevant = OPENING_CONTEXT_RE.test(line);
    if (relevant) {
      for (const hit of extractDatesFromText(line)) {
        candidates.push({ ...hit, index: hit.index + offset, line });
      }
    }
    offset += line.length + 1;
  }
  // If the notice has a date but our keyword list did not catch the sentence,
  // fall back to all dates in that short notice.
  if (!candidates.length && source.length <= 500) {
    for (const hit of extractDatesFromText(source)) candidates.push({ ...hit, line: source });
  }
  return candidates;
}

function isoToUtcMillis(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function compareIso(a, b, today = todayIso()) {
  // Future/today dates come before past dates; nearest upcoming first; for
  // past dates the most recent one comes first.
  const aPast = a < today;
  const bPast = b < today;
  if (aPast !== bPast) return aPast ? 1 : -1;
  if (a === b) return 0;
  return aPast ? (a > b ? -1 : 1) : a < b ? -1 : 1;
}

/**
 * Format an ISO date naturally in English or Kiswahili.
 * @param {string} iso
 * @param {'en'|'sw'} lang
 * @param {{ weekday?: boolean }} [opts]
 */
function formatIsoLong(iso, lang = 'en', { weekday = true } = {}) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidYmd(year, month, day)) return '';
  const date = new Date(Date.UTC(year, month - 1, day));
  const monthName = (lang === 'sw' ? MONTHS_SW : MONTHS_EN)[month - 1];
  const dayName = (lang === 'sw' ? WEEKDAYS_SW : WEEKDAYS_EN)[date.getUTCDay()];
  const base = `${day} ${monthName} ${year}`;
  return weekday ? `${dayName}, ${base}` : base;
}

module.exports = {
  TZ,
  MONTHS,
  OPENING_CONTEXT_RE,
  todayIso,
  toIso,
  isValidYmd,
  extractDatesFromText,
  extractOpeningDatesFromText,
  compareIso,
  isoToUtcMillis,
  formatIsoLong,
};
