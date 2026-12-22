const DAY = 24 * 3_600_000;

export interface DiskReading {
  at: number;
  freeBytes: number;
  totalBytes: number;
}

// how far back the readings are needed
export const FORECAST_SPAN_MS = 15 * DAY;
// an estimate further away than this says nothing: until then the use has changed anyway
const HORIZON_DAYS = 60;
const MAX_DAYS = 5;
const MIN_DAYS = 3;
// a disk that changes its size by more than this was enlarged or exchanged
const RESIZED = 0.01;
// how much faster than the rate the use may have grown on average over all readings
const MAX_FASTER = 2;

// In how many days the disk is full if it goes on like this; null when there is nothing sensible to say. `readings` are
// in order of time, about one per hour, from the last FORECAST_SPAN_MS.
//
// The rate is the third largest growth of the last five days (with less data of the last three or four). One
// installation or deletion touches at most two days, so it never decides alone. A growth counts in full after three
// days, however quiet it was before, and no longer three days after it ended (four with an installation since).
//
// Rises that come less often, such as a weekly backup, are not predicted. So that they do not make the answer falsely
// reassuring, there is none when the use grew much faster over all readings than the rate says: no sentence is better
// than a wrong one.
export function daysUntilFull(readings: readonly DiskReading[], now: number): number | null {
  const first = readings[0];
  if (first === undefined) return null;
  // the growth since the first reading, from the free bytes: on file systems with a shared pool (ZFS) the total moves
  // with every write
  let last = first;
  let grown = 0;
  const curve = [{ at: first.at, grown }];
  for (const reading of readings) {
    // the clock was set back: these hours are known already
    if (reading.at <= last.at) continue;
    if (Math.abs(reading.totalBytes - last.totalBytes) <= last.totalBytes * RESIZED) grown += last.freeBytes - reading.freeBytes;
    curve.push({ at: reading.at, grown });
    last = reading;
  }
  // an old last reading (the disk cannot be read) says nothing about today
  if (last.freeBytes <= 0 || now - last.at > DAY) return null;

  const days: number[] = [];
  for (let day = 0; day < MAX_DAYS; day++) {
    const end = last.at - day * DAY;
    // not from before a longer gap: that would be the growth of several days
    const before = curve.findLast((point) => point.at <= end - DAY && point.at > end - 2 * DAY);
    const own = curve.findLast((point) => point.at <= end && point.at > end - DAY);
    // per day where they are further apart; a shorter time is not scaled up, it may hold the backup of the night
    if (before !== undefined && own !== undefined) days.push((own.grown - before.grown) / Math.max(1, (own.at - before.at) / DAY));
  }
  const rate = days.sort((a, b) => b - a)[MIN_DAYS - 1];
  if (rate === undefined || rate <= 0) return null;
  if (grown / ((last.at - first.at) / DAY) > rate * MAX_FASTER) return null;
  const left = last.freeBytes / rate;
  return left < HORIZON_DAYS ? Math.max(1, Math.floor(left)) : null;
}
