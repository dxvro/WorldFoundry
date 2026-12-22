import type { DiscordProblem } from '../contract.js';

// Why the bot is not connected. `fatal`: trying again cannot help until the owner changes something.
export class DiscordProblemError extends Error {
  constructor(
    readonly problem: DiscordProblem,
    readonly fatal: boolean,
    // wait at least this long before the next attempt
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Discord bot: ${problem}`);
    this.name = 'DiscordProblemError';
  }
}
