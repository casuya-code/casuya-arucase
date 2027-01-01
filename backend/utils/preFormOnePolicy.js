/**
 * Official Pre-Form One information used by the public chatbot.
 * The Pre-Form One fee is TZS 350,000 and the joining procedure is provided
 * on the joining form (application/joining form).
 */
const PRE_FORM_ONE_FEE = 350000;
const PRE_FORM_ONE_FEE_EN = 'TZS 350,000';
const PRE_FORM_ONE_FEE_SW = 'Tsh 350,000';

const PRE_FORM_ONE_JOINING_NOTE_EN =
  'The joining procedure will be provided on the joining form.';
const PRE_FORM_ONE_JOINING_NOTE_SW =
  'Utaratibu wa kujiunga utatolewa kwenye fomu ya kujiunga.';

function isPreFormOneLevel(level) {
  return /pre[\s-]*form[\s-]*one|^pre[\s-]*form/i.test(String(level || '').trim());
}

function isPreFormOneFeeQuestion(message) {
  const text = String(message || '').toLowerCase();
  if (!/pre[\s-]*form|preform/.test(text)) return false;
  return /\b(ada|fees?|malipo|gharama|bei|cost|how much|ngapi|shilingi|tsh|tzs|kulipa|pay)\b/.test(text);
}

module.exports = {
  PRE_FORM_ONE_FEE,
  PRE_FORM_ONE_FEE_EN,
  PRE_FORM_ONE_FEE_SW,
  PRE_FORM_ONE_JOINING_NOTE_EN,
  PRE_FORM_ONE_JOINING_NOTE_SW,
  isPreFormOneLevel,
  isPreFormOneFeeQuestion,
};
