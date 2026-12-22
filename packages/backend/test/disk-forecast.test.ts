import { describe, expect, it } from 'vitest';
import { daysUntilFull, type DiskReading } from '../src/system/disk-forecast.js';

const HOUR = 3_600_000;
const GB = 1024 ** 3;
const START = Date.parse('2026-12-07T00:00:00Z');

// one reading per hour; `used` in GB at the hour
function readings(hours: number, used: (hour: number) => number, total: number | ((hour: number) => number) = 1000): DiskReading[] {
  return Array.from({ length: hours + 1 }, (_, hour) => {
    const size = typeof total === 'number' ? total : total(hour);
    return { at: START + hour * HOUR, totalBytes: size * GB, freeBytes: Math.round((size - used(hour)) * GB) };
  });
}
const estimate = (list: DiskReading[]): number | null => daysUntilFull(list, list.at(-1)?.at ?? START);
const DAYS = (days: number): number => days * 24;
// a backup every night at three
const nights = (hour: number): number => Math.floor((hour + 21) / 24);
// small changes up and down, as logs and temporary files make them
const noise = (hour: number): number => ((hour * 7) % 11) / 20;

describe('the estimate of when the disk is full', () => {
  it('follows a steady growth', () => {
    // 10 GB a day; 1000 - 700 - 100 = 200 GB free
    expect(estimate(readings(DAYS(10), (hour) => 699.5 + (hour * 10) / 24))).toBe(20);
    expect(estimate(readings(DAYS(10), (hour) => 699.5 + (hour * 10) / 24 + noise(hour)))).toBeGreaterThanOrEqual(18);
  });

  it('follows a growth in steps, such as a backup every night', () => {
    const days = estimate(readings(DAYS(10), (hour) => 700 + nights(hour) * 10));
    expect(days).toBeGreaterThanOrEqual(18);
    expect(days).toBeLessThanOrEqual(23);
    // already with three days of data
    const early = estimate(readings(DAYS(3), (hour) => 800 + nights(hour) * 10));
    expect(early).toBeGreaterThanOrEqual(12);
    expect(early).toBeLessThanOrEqual(24);
  });

  it('says nothing about a flat or shrinking use', () => {
    expect(estimate(readings(DAYS(10), () => 990))).toBeNull();
    expect(estimate(readings(DAYS(10), (hour) => 990 + noise(hour)))).toBeNull();
    expect(estimate(readings(DAYS(10), (hour) => 990 - hour / 10))).toBeNull();
  });

  it('does not take one big installation for a trend', () => {
    for (const days of [3, 10, 30]) {
      for (const at of [1, DAYS(days) / 2, DAYS(days) - 1]) {
        expect(estimate(readings(DAYS(days), (hour) => (hour < at ? 500 : 900)))).toBeNull();
        // a slow line: eleven hours for the download
        expect(estimate(readings(DAYS(days), (hour) => 500 + 400 * Math.min(1, Math.max(0, (hour - at) / 11))))).toBeNull();
      }
    }
  });

  it('sees the growth behind one big deletion or installation', () => {
    const grow = (hour: number): number => (hour * 10) / 24;
    // the use shrank altogether, but grows by 10 GB a day; 250 GB free at the end
    expect(estimate(readings(DAYS(10), (hour) => (hour < 100 ? 900 : 649.5) + grow(hour)))).toBe(25);
    expect(estimate(readings(DAYS(10), (hour) => (hour < 100 ? 560 : 649.5) + grow(hour)))).toBe(25);
    // so big that the ten days grew far more than the rate says: rather no answer
    expect(estimate(readings(DAYS(10), (hour) => (hour < 100 ? 200 : 649.5) + grow(hour)))).toBeNull();
    // one of each
    expect(estimate(readings(DAYS(10), (hour) => (hour < 60 ? 600 : hour < 160 ? 850 : 649.5) + grow(hour)))).toBe(25);
  });

  it('says nothing once the old backups are removed for every new one', () => {
    // ten nights of growth, then as many are removed as made
    expect(estimate(readings(DAYS(24), (hour) => 800 + Math.min(10, nights(hour)) * 10))).toBeNull();
  });

  describe.each([
    ['steady growth', (hour: number) => Math.max(0, hour) / 24],
    ['a backup every night', (hour: number) => (hour < 0 ? 0 : nights(hour))],
  ])('after 30 quiet days, with %s', (_, grown) => {
    // 20 GB a day from 200 GB free on
    const after = (hours: number): number | null => estimate(readings(DAYS(30) + hours, (hour) => 800 + 20 * grown(hour - DAYS(30))).slice(-DAYS(15)));

    it('follows the present growth, not the quiet days', () => {
      for (let hours = DAYS(3); hours < DAYS(9); hours += 5) {
        const truth = (200 - 20 * grown(hours)) / 20;
        const days = after(hours);
        expect(days, `after ${hours} hours`).not.toBeNull();
        expect(days).toBeGreaterThanOrEqual(Math.max(1, Math.floor(truth * 0.99)));
        expect(days).toBeLessThanOrEqual(Math.max(1, truth * 1.01));
      }
    });

    it('says nothing in the first two days', () => {
      for (let hours = 1; hours <= DAYS(2); hours++) expect(after(hours), `after ${hours} hours`).toBeNull();
    });
  });

  it('is silent three days after a growth has ended', () => {
    for (let hours = DAYS(3); hours < DAYS(12); hours += 7) {
      expect(estimate(readings(DAYS(10) + hours, (hour) => 700 + 10 * Math.min(10, nights(hour)) + noise(hour)))).toBeNull();
      expect(estimate(readings(DAYS(10) + hours, (hour) => 700 + Math.min(100, (hour * 10) / 24) + noise(hour)))).toBeNull();
    }
  });

  it('does not predict a weekly backup, and gives no falsely reassuring answer beside one', () => {
    const weeks = (hour: number): number => Math.floor((hour + DAYS(4)) / DAYS(7));
    for (let hours = DAYS(3); hours < DAYS(30); hours += 5) {
      expect(estimate(readings(hours, (hour) => 500 + 70 * weeks(hour)).slice(-DAYS(15))), `after ${hours} hours`).toBeNull();
      // 5 GB a night, but 19 GB a day with the weekly one
      if (hours > DAYS(11)) expect(estimate(readings(hours, (hour) => 300 + 5 * nights(hour) + 100 * weeks(hour)).slice(-DAYS(15))), `after ${hours} hours`).toBeNull();
    }
  });

  it('is not misled by a larger rise before the nightly backups', () => {
    // 25 GB on the third day, then 20 GB a night from the 13th day on
    const used = (hour: number): number => 895 + (hour < 48 ? 0 : 25) + 20 * Math.max(0, Math.floor((hour - 288) / 24));
    // two nights: 40 GB free, two days left, too early to tell
    expect(estimate(readings(359, used))).toBeNull();
    // the third one: 20 GB free
    expect(estimate(readings(360, used))).toBe(1);
  });

  it('does not take one jump after an ended growth for a new one', () => {
    // 50 GB a day for twelve days, then nothing but one jump after a day and a half
    const used = (change: number) => (hour: number): number => 300 + (Math.min(hour, DAYS(12)) * 50) / 24 + (hour < 324 ? 0 : change);
    expect(estimate(readings(DAYS(15), used(-100), 1100))).toBeNull();
    // an installation counts as one of the days that grew: silent a day later
    expect(estimate(readings(DAYS(16), used(100), 1100))).toBeNull();
  });

  it('sees the growth beside a weekly backup and a weekly clean-up', () => {
    const used = (hour: number): number => 549.5 + (hour * 20) / 24 + 70 * Math.floor((hour + 144) / 168) - 70 * Math.floor((hour + 60) / 168);
    for (let hours = DAYS(7); hours <= DAYS(15); hours += 5) {
      const list = readings(hours, used);
      const truth = (list.at(-1)?.freeBytes ?? 0) / GB / 20;
      expect(estimate(list), `after ${hours} hours`).toBe(Math.floor(truth));
    }
  });

  it('does not warn for ever about a weekly backup that replaces an old one', () => {
    const ready = DAYS(24);
    const weeks = (hour: number): number => Math.min(3, Math.floor((hour + DAYS(4)) / DAYS(7)));
    // the old one is removed at once, or six hours later
    const late = (hour: number): number => (hour > DAYS(20) && (hour + DAYS(4)) % DAYS(7) < 6 ? 70 : 0);
    for (let hours = ready + DAYS(1); hours < ready + DAYS(16); hours += 5) {
      expect(estimate(readings(hours, (hour) => 550 + 70 * weeks(hour) + noise(hour)).slice(-DAYS(15))), `after ${hours} hours`).toBeNull();
      expect(estimate(readings(hours, (hour) => 550 + 70 * weeks(hour) + late(hour) + noise(hour)).slice(-DAYS(15))), `after ${hours} hours`).toBeNull();
    }
  });

  it('is not misled by a clock that was set back', () => {
    const list = readings(DAYS(5), (hour) => 800 + (hour * 10) / 24);
    expect(estimate(list)).toBe(15);
    // a day is measured again
    expect(estimate([...list.slice(0, 110), ...list.slice(86)])).toBe(15);
    // still behind: the newest reading counts, not the last one in the list
    expect(daysUntilFull([...list, ...list.slice(20, 40)], START + DAYS(5) * HOUR)).toBe(15);
  });

  it('copes with gaps', () => {
    const all = readings(DAYS(10), (hour) => 699.5 + (hour * 10) / 24);
    // off for three days
    expect(estimate(all.filter((_, hour) => hour < 80 || hour > 152))).toBe(20);
    // on for four hours a day
    expect(estimate(all.filter((_, hour) => hour % 24 < 4))).toBe(20);
    // a game was installed while WorldFoundry was off
    expect(estimate(readings(DAYS(10), (hour) => (hour < 100 ? 500 : 900)).filter((_, hour) => hour < 80 || hour > 120))).toBeNull();
  });

  describe('on a machine that is not always on', () => {
    // 5 GB a day, 470 GB free at the end: 94 days
    const slow = (days: number): DiskReading[] => readings(DAYS(days), (hour) => 530 - ((DAYS(days) - hour) * 5) / 24);
    // 10 GB a day, 205 GB free at the end
    const grow = readings(DAYS(15), (hour) => 645 + (hour * 10) / 24);

    it('does not take the growth of two days for that of one', () => {
      for (const on of [1, 4, 8, 12, 20]) {
        // it ran for some hours every second day, and is looked at in any of these hours
        for (let end = 0; end < on; end++) {
          const list = slow(14).filter((_, hour) => hour <= DAYS(12) + end && hour % 48 < on);
          expect(estimate(list), `${on} hours, at ${end}`).toBeNull();
        }
      }
    });

    it('needs three days again after a longer time off', () => {
      const off = (hours: number): DiskReading[] => grow.filter((_, hour) => hour < DAYS(15) - hours - DAYS(3) || hour >= DAYS(15) - hours);
      expect(estimate(off(DAYS(2)))).toBeNull();
      expect(estimate(off(DAYS(3)))).toBe(20);
    });

    it('takes the growth per day when the readings are 35 hours apart', () => {
      expect(estimate(grow.filter((_, hour) => (DAYS(15) - hour) % 35 === 0))).toBe(20);
      expect(estimate(slow(15).filter((_, hour) => (DAYS(15) - hour) % 35 === 0))).toBeNull();
    });

    it('does not mind that it is off at night', () => {
      for (let end = DAYS(13) + 8; end < DAYS(13) + 23; end++) {
        const list = grow.filter((_, hour) => hour <= end && hour % 24 >= 8 && hour % 24 < 23);
        expect(estimate(list), `at ${end}`).toBe(Math.floor((list.at(-1)?.freeBytes ?? 0) / GB / 10));
      }
    });

    it('is right or silent when it is also off at weekends', () => {
      // the first day is a Monday
      const week = [9, 10, 11].map((day) => estimate(grow.filter((_, hour) => hour <= DAYS(day) + 20 && hour % 24 >= 8 && hour % 24 < 23 && Math.floor(hour / 24) % 7 < 5)));
      // Wednesday: only Tuesday and Wednesday have a day before them since the weekend
      expect(week).toEqual([null, 24, 23]);
    });
  });

  it('says nothing with too little or outdated data', () => {
    const grow = (hour: number): number => 900 + hour / 2;
    expect(daysUntilFull([], START)).toBeNull();
    expect(estimate(readings(0, grow))).toBeNull();
    expect(estimate(readings(DAYS(3) - 1, grow))).toBeNull();
    expect(estimate(readings(DAYS(3), grow))).not.toBeNull();
    // two days of the last five are left
    expect(estimate(readings(DAYS(10), grow).filter((_, hour) => hour < DAYS(5) || hour > DAYS(8)))).toBeNull();
    const list = readings(DAYS(5), grow);
    expect(daysUntilFull(list, (list.at(-1)?.at ?? 0) + DAYS(2) * HOUR)).toBeNull();
  });

  it('is only given within 60 days, and never below one', () => {
    // 1 GB a day
    const slow = (free: number): number | null => estimate(readings(DAYS(10), (hour) => 1000 - free - 10 + hour / 24));
    expect(slow(61)).toBeNull();
    expect(slow(59.5)).toBe(59);
    expect(slow(0.2)).toBe(1);
    expect(slow(0)).toBeNull();
  });

  it('does not take an enlarged disk for freed space', () => {
    // 100 GB more at noon of the sixth day, 5 of them reserved by the system; 200 GB free at the end
    const list = readings(DAYS(10), (hour) => 794.5 + (hour * 10) / 24 + (hour < 130 ? 0 : 5), (hour) => (hour < 130 ? 1000 : 1100));
    expect(estimate(list)).toBe(20);
    // also when each of the three days counts
    expect(estimate(readings(DAYS(3), (hour) => 864.5 + (hour * 10) / 24 + (hour < 40 ? 0 : 5), (hour) => (hour < 40 ? 1000 : 1100)))).toBe(20);
  });
});
