// Pure validation, unit tested without a database.
function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (t.length === 0 || t.length > 200) return null;
  return t;
}
module.exports = { cleanTitle };
