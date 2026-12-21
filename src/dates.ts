/**
 * Dates for the log tools: local time, weekday and age, so the model can place
 * an entry without knowing today's date or converting from UTC.
 */
const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const pad = (n: number) => String(n).padStart(2, "0");

function localStamp(date: Date): string {
	return `${WEEKDAYS[date.getDay()]} ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Calendar days between two moments, unaffected by daylight saving changes. */
function daysBetween(from: Date, to: Date): number {
	const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
	return Math.round((day(to) - day(from)) / DAY_MS);
}

export function formatNow(now = new Date()): string {
	return localStamp(now);
}

/** For example `Tue 2026-12-08 11:04 (13 days ago)`. */
export function formatWhen(timestamp: string, now = new Date()): string {
	const date = new Date(timestamp);
	if (!timestamp || Number.isNaN(date.getTime())) return "unknown time";
	const days = daysBetween(date, now);
	const age = days < 0 ? "" : days === 0 ? " (today)" : days === 1 ? " (yesterday)" : ` (${days} days ago)`;
	return `${localStamp(date)}${age}`;
}
