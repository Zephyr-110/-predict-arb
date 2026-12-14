// One day of five-minute rounds. Settlement can clear entries sooner.
const RECENT_ROUND_LIMIT = 288;

export function rememberRound<T>(rounds: Map<string, T>, roundId: string, value: T): void {
  rounds.set(roundId, value);
  if (rounds.size > RECENT_ROUND_LIMIT) {
    const oldest = rounds.keys().next();
    if (!oldest.done) rounds.delete(oldest.value);
  }
}
