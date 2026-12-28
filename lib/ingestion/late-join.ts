/**
 * lib/ingestion/late-join.ts
 * --------------------------------------------------------------------
 * Late joiners and the match result.
 *
 * A player who joins once the match is already decided (e.g. steps in at 0-3 of
 * 5 to help the losing side) gets NO match result: neither a win nor a loss.
 * Their rounds, kills, XP and rating still count. If the match could still go
 * either way when they joined, the result counts as normal. Leaving early is
 * never voided, so quitting cannot protect a record.
 *
 * "Late" is relative to the player's own TEAM's first round, so a team that sits
 * out the opening round of a round robin is not late.
 */
export type LateJoinRound = { winnerTeam: string | null; counts: boolean };

/**
 * @param rounds         every round in order (uncounted ones flagged)
 * @param playerRounds   round indices the player was in
 * @param teamRounds     round indices each team had anyone in, by colour
 * @param team           the player's team colour
 */
export function lateJoinStatus(
  rounds: LateJoinRound[],
  playerRounds: Iterable<number>,
  teamRounds: Record<string, Iterable<number>>,
  team: string,
): { joinedLate: boolean; decidedOnJoin: boolean } {
  const no = { joinedLate: false, decidedOnJoin: false };
  const first = Math.min(...playerRounds);
  const teamCounted = [...(teamRounds[team] ?? [])].filter((i) => rounds[i]?.counts);
  if (!Number.isFinite(first) || teamCounted.length === 0) return no;
  if (first <= Math.min(...teamCounted)) return no;

  const wins: Record<string, number> = {};
  let remaining = 0;
  rounds.forEach((r, i) => {
    if (!r.counts) return;
    if (i >= first) remaining++;
    else if (r.winnerTeam) wins[r.winnerTeam] = (wins[r.winnerTeam] ?? 0) + 1;
  });
  const rivals = Object.keys(teamRounds).filter((t) => t !== team);
  const w = (t: string) => wins[t] ?? 0;
  // A lead equal to the rounds left can still be tied (then broken on score), so
  // only a strictly bigger lead is decided.
  const cannotWin = rivals.some((t) => w(t) - w(team) > remaining);
  const alreadyWon = rivals.length > 0 && rivals.every((t) => w(team) - w(t) > remaining);
  return { joinedLate: true, decidedOnJoin: cannotWin || alreadyWon };
}
