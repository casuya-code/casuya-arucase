/** Strip common Markdown from AI replies (chat UI shows plain text). */
function toPlainTextReply(text) {
  if (!text) return '';
  let s = String(text);

  // Links: [label](url) → label, and bare "🔗 " decoration
  // Keep the URL visible so the chat UI can render it clickable.
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, url) => {
    const cleanUrl = String(url || '').trim();
    const cleanLabel = String(label || '').trim();
    if (!cleanUrl) return cleanLabel;
    if (!cleanLabel || cleanLabel === cleanUrl) return cleanUrl;
    return `${cleanLabel} (${cleanUrl})`;
  });
  s = s.replace(/🔗\s*/g, '');

  // Emphasis / code / headings
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/\*([^*\n]+)\*/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/^#{1,6}\s+/gm, '');

  // Guard against stray regex-like punctuation around currency labels
  // (e.g. "Tshs.?1,800,000/=") leaking into model replies.
  s = s.replace(/\b(TShs?|Tshs?|TZS|Tzs)\.\?\s*(?=[\d,])/g, '$1 ');

  // Tidy whitespace so replies read like a person wrote them
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/\t/g, ' ');
  s = s.replace(/[ \u00a0]+$/gm, '');
  s = s.replace(/^[ \u00a0]+/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');

  return s.trim();
}

module.exports = { toPlainTextReply };
