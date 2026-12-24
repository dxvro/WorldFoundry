import type { RawField } from './fields';
import { skipMark } from './lines';

export interface CommentSigns {
  line: string;
  // start and end of a comment over several lines
  block?: readonly [string, string];
}

const isBlank = (char: string | undefined): boolean => char === ' ' || char === '\t' || char === '\r' || char === '\f' || char === '\v' || char === '\u00a0' || char === '\uFEFF';

// Walks through a text and keeps the comments for the value they belong to: the lines directly above it, and the one
// behind it on the same line
export class Cursor {
  position: number;
  private comments: string[] = [];
  // where a comment on the same line goes; null at the start of a line, where it belongs to the next value
  private sameLine: string[] | null = null;

  constructor(
    readonly text: string,
    private readonly signs: CommentSigns,
  ) {
    this.position = skipMark(text);
  }

  get char(): string | undefined {
    return this.text[this.position];
  }

  get isAtEnd(): boolean {
    return this.position >= this.text.length;
  }

  blanks(): void {
    while (isBlank(this.char)) this.position++;
  }

  // Goes on to the next sign that is neither space nor comment. False: a comment does not end.
  skip(): boolean {
    const { text, signs } = this;
    let breaks = 0;
    for (;;) {
      this.blanks();
      if (this.char === '\n') {
        this.sameLine = null;
        // an empty line ends the comments of whatever comes before it
        if (++breaks > 1) this.comments = [];
        this.position++;
      } else if (signs.block !== undefined && text.startsWith(signs.block[0], this.position)) {
        const from = this.position + signs.block[0].length;
        const end = text.indexOf(signs.block[1], from);
        if (end < 0) return false;
        this.note(text.slice(from, end).split('\n').map((line) => line.trim().replace(/^\*+/, '')));
        this.position = end + signs.block[1].length;
        breaks = 0;
      } else if (text.startsWith(signs.line, this.position)) {
        const end = text.indexOf('\n', this.position);
        const to = end < 0 ? text.length : end;
        this.note([text.slice(this.position + signs.line.length, to)]);
        this.position = to;
        breaks = 0;
      } else return true;
    }
  }

  private note(lines: string[]): void {
    for (const line of lines) (this.sameLine ?? this.comments).push(line);
  }

  // The comments above; what follows is no longer about the value before
  take(): string[] {
    const { comments } = this;
    this.comments = [];
    this.sameLine = [];
    return comments;
  }

  // A comment on the rest of the line belongs to this value, or to nothing in the form
  done(field: RawField | null): void {
    this.sameLine = field?.comments ?? [];
  }
}
