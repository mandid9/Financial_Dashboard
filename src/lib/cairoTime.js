/**
 * DST-aware Egypt (Africa/Cairo) date and boundary helpers.
 * Automatically handles Egypt's UTC+2 (winter EET) and UTC+3 (summer EEST) transitions.
 */

const cairoPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/**
 * Extract calendar and clock parts in Africa/Cairo for a given Date.
 * Month is 0-indexed (0..11) to match JavaScript Date conventions.
 */
export function getCairoDateParts(date = new Date()) {
  const parts = cairoPartsFormatter.formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  const year = Number(map.year);
  const month = Number(map.month) - 1;
  const day = Number(map.day);
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const second = Number(map.second);
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  return { year, month, day, hour, minute, second, dateStr };
}

function getCairoOffsetMs(date) {
  const p = getCairoDateParts(date);
  const asUtc = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  const wholeSecMs = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - wholeSecMs;
}

/**
 * Return the exact UTC Date representing 00:00:00 in Africa/Cairo
 * for the given calendar year, 0-indexed month, and day.
 */
export function getCairoMidnightUtc(year, month, day) {
  const targetNaiveUtc = Date.UTC(year, month, day, 0, 0, 0);
  let candidateMs = targetNaiveUtc - getCairoOffsetMs(new Date(targetNaiveUtc));
  let check = getCairoDateParts(new Date(candidateMs));

  if (check.year !== year || check.month !== month || check.day !== day || check.hour !== 0) {
    const refinedMs = targetNaiveUtc - getCairoOffsetMs(new Date(candidateMs));
    const refinedCheck = getCairoDateParts(new Date(refinedMs));
    if (refinedCheck.year === year && refinedCheck.month === month && refinedCheck.day === day) {
      candidateMs = refinedMs;
    } else if (check.year === year && check.month === month && check.day === day) {
      // Skipped 00:00 hour on DST spring-forward day; keep the first instant of the day.
      return new Date(candidateMs);
    } else {
      candidateMs = refinedMs + 3600 * 1000;
    }
  }

  return new Date(candidateMs);
}
