// Plain-text search in a log or a settings file, ignoring upper and lower case
export interface Matches {
  // start of every match, ascending
  starts: number[];
  length: number;
  // true when there are more matches than were collected
  capped: boolean;
}

export const MAX_MATCHES = 5000;
export const NO_MATCHES: Matches = { starts: [], length: 0, capped: false };

// Some characters change their length in lower case (İ), which would shift every position after them
const lower = (text: string): string => {
  const result = text.toLowerCase();
  return result.length === text.length ? result : Array.from(text, (char) => (char.toLowerCase().length === char.length ? char.toLowerCase() : char)).join('');
};

export function findMatches(text: string, needle: string, max = MAX_MATCHES): Matches {
  if (needle === '') return NO_MATCHES;
  const haystack = lower(text);
  const wanted = lower(needle);
  const starts: number[] = [];
  for (let at = haystack.indexOf(wanted); at >= 0; at = haystack.indexOf(wanted, at + wanted.length)) {
    if (starts.length === max) return { starts, length: wanted.length, capped: true };
    starts.push(at);
  }
  return { starts, length: wanted.length, capped: false };
}

// The match after (or before) `current`, starting over at the end
export const stepMatch = (current: number, count: number, step: 1 | -1): number => (count === 0 ? 0 : (current + step + count) % count);

// First match at or after a position; the first one when there is none
export function matchFrom(matches: Matches, position: number): number {
  const index = matches.starts.findIndex((start) => start >= position);
  return index < 0 ? 0 : index;
}
