// Shared display helpers for every page. Dates are always "7 Dec 2026" (never 7/12/2026, which reads as July in
// the US): built by hand so no browser locale or ICU version ("Sept") changes them.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function toDate(value) {
  if (value == null || value === "") return null;
  // A bare "2026-12-07" is a calendar day: read it as local midnight, not UTC (which shows 6 Dec in the Americas).
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? new Date(`${value}T00:00:00`) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "7 Dec 2026", or "" for a missing / unreadable date. */
function formatDate(value) {
  const d = toDate(value);
  return d ? `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}` : "";
}

/** "7 Dec 2026, 14:05" (24-hour, the viewer's time zone). */
function formatDateTime(value) {
  const d = toDate(value);
  if (!d) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${formatDate(d)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

if (typeof module !== "undefined") module.exports = { formatDate, formatDateTime };
