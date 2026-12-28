/** Checks for the late-join rule + late-join Elo. No DB. npx tsx scripts/verify-late-join.ts */
import assert from "node:assert/strict";
import { lateJoinStatus } from "../lib/ingestion/late-join";
import { computeMatchElo, parseEloConfig, type EloRow } from "../lib/scoring/elo";

const R = (s: string) => [...s].map((c) => ({ winnerTeam: c === "-" ? null : c.toUpperCase(), counts: c === c.toUpperCase() }));
const all = (n: number) => Array.from({ length: n }, (_, i) => i);
const st = (rounds: string, played: number[], team: string, teams?: Record<string, number[]>) => {
  const r = R(rounds);
  const s = lateJoinStatus(r, played, teams ?? { A: all(r.length), B: all(r.length) }, team);
  return `${s.joinedLate ? "late" : "ontime"}/${s.decidedOnJoin ? "void" : "counts"}`;
};
const eq = (name: string, got: string, want: string) => { assert.equal(got, want, name); console.log("ok ", name); };

eq("0-3 of 5, team loses", st("AAABB", [3, 4], "B"), "late/void");
eq("0-2 of 5, still winnable", st("AAAAA", [2, 3, 4], "B"), "late/counts");
eq("joins a 3-0 winner", st("AAABB", [3, 4], "A"), "late/void");
eq("1-3 of 5, last round only", st("AABAB", [4], "B"), "late/void");
eq("0-3 of 6, can still tie", st("AAABBB", [3, 4, 5], "B"), "late/counts");
eq("full attendance loser", st("AAABB", all(5), "B"), "ontime/counts");
eq("leaves early at 0-3", st("AAABB", [0, 1, 2], "B"), "ontime/counts");
eq("misses a middle round", st("AAABB", [0, 3, 4], "B"), "ontime/counts");
eq("missed only an uncounted opener", st("aAAABB", [1, 2, 3, 4, 5], "B"), "ontime/counts");
eq("uncounted round does not count to the lead", st("AAaBB", [3, 4], "B"), "late/counts");
eq("drawn rounds use up time", st("AA-BA", [3, 4], "B"), "late/counts");
eq("round robin: team sits out round 1", st("ABC", [1, 2], "C", { A: [0, 1], B: [0, 2], C: [1, 2] }), "ontime/counts");

const p = parseEloConfig([]);
const row = (id: string, team: string, w: number, l: number, joinedLate = false): EloRow => ({ id, team, score: 100, elo: 1000, roundsWon: w, roundsLost: l, joinedLate });
const full = computeMatchElo(p, [row("a", "A", 3, 2), row("b", "B", 2, 3), row("c", "B", 2, 3)]);
const late1 = computeMatchElo(p, [row("a", "A", 3, 2), row("b", "B", 2, 3), row("c", "B", 2, 0, true)]);
const late2 = computeMatchElo(p, [row("c", "B", 2, 0, true), row("a", "A", 3, 2), row("b", "B", 2, 3)]);
assert.equal(late1.get("b")!.change, full.get("b")!.change); assert.equal(late1.get("a")!.change, full.get("a")!.change);
assert.ok(late1.get("c")!.change > full.get("c")!.change);
for (const id of ["a", "b", "c"]) assert.deepEqual(late1.get(id), late2.get(id));
console.log("ok  Elo: late joiner on own rounds, team-mates unchanged, row order irrelevant");
