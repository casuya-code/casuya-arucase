/**
 * Split plain chat text into text and clickable link/email tokens.
 * URLs without a scheme get https://; emails get mailto:.
 */
const CHAT_LINK_RE =
  /(https?:\/\/[^\s<>"']+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?:www\.)?(?:[A-Z0-9-]+\.)+[A-Z]{2,}(?:\/[^\s<>"']*)?)/gi;

const TRAILING_PUNCTUATION_RE = /[.,;:!?)\]}'"]$/;

export function tokenizeChatLinks(text) {
  const source = String(text || '');
  const tokens = [];
  const re = new RegExp(CHAT_LINK_RE.source, CHAT_LINK_RE.flags);
  let lastIndex = 0;
  let match;

  while ((match = re.exec(source))) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: source.slice(lastIndex, match.index) });
    }
    let value = match[0];
    let trailing = '';
    const isEmail = /^[^@\s]+@[^@\s]+$/.test(value);
    if (!isEmail) {
      while (TRAILING_PUNCTUATION_RE.test(value)) {
        trailing = value.slice(-1) + trailing;
        value = value.slice(0, -1);
      }
    }
    if (value) {
      const href = isEmail
        ? `mailto:${value}`
        : /^https?:\/\//i.test(value)
          ? value
          : `https://${value}`;
      tokens.push({ type: 'link', value, href, isEmail });
    }
    if (trailing) tokens.push({ type: 'text', value: trailing });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < source.length) {
    tokens.push({ type: 'text', value: source.slice(lastIndex) });
  }
  return tokens;
}
