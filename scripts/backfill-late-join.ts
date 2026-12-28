/* eslint-disable */
/**
 * scripts/backfill-late-join.ts
 * --------------------------------------------------------------------
 * Fill joined_late / match_result_void and the round win/loss scoping on past
 * ONLINE games (offline exports have no per-round attendance), then replay
 * XP / Elo and rebuild the read models.
 *
 *   npx tsx scripts/backfill-late-join.ts            dry run: writes NOTHING to the
 *                                                    DB, saves late-join-preview.md
 *   npx tsx scripts/backfill-late-join.ts --apply    write (needs the migration)
 *
 * The replay runs the real recomputeProgression against an in-memory overlay, so
 * the preview is what --apply would produce. Two replays separate the late-join
 * effect from the accolade XP restored by the 1000-row-cap fix.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { computeMatchCommit } from "../lib/ingestion/commit";
import { resolveRoster } from "../lib/ingestion/roster";
import { recomputeProgression } from "../lib/ingestion/progression";
import { getScoringConfig } from "../lib/scoring/config";
import { selectAll } from "../lib/supabase/select-all";
import { isLwa } from "../lib/ingestion/lwa";

const APPLY = process.argv.includes("--apply");
const env: Record<string, string> = {};
for (const l of readFileSync(".env.local", "utf8").split(/\r?\n/)) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, ""); }
const svc = createClient(env.NEXT_PUBLIC_SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

// Players who were there from the start but whose headset was not recorded online,
// so the round files make them look late. Left exactly as published.
const NOT_LATE = new Set([
  "LO-2026-29|Jens", // R1 headset (45) ran offline; switched to 40 for R2-5
]);

type Patch = { joined_late: boolean; match_result_void: boolean; rounds_won: number; rounds_lost: number };
type Row = any;
const NEW_COLS = ["joined_late", "match_result_void"];

/** Client that serves patched aggregates and captures writes instead of sending them. */
function overlay(rows: Row[], patches: Map<string, Patch>) {
  const updates: Row[] = [];
  const patched = rows.map((r) => ({ joined_late: false, match_result_void: false, ...r, ...(patches.get(r.id) ?? {}) }));
  const client: any = {
    from(table: string) {
      if (table === "match_player_aggregate") {
        return { select: () => ({ order: () => ({ range: async (a: number, b: number) => ({ data: patched.slice(a, b + 1), error: null }) }) }) };
      }
      return { select: (c: string) => svc.from(table).select(c), update: () => ({ in: async () => ({ error: null }) }) };
    },
    rpc: async (name: string, args: { rows: Row[] }) => {
      if (name !== "apply_match_progression") throw new Error(`unexpected rpc ${name}`);
      updates.push(...args.rows);
      return { error: null };
    },
  };
  return { client, updates, patched };
}

async function main() {
  const cols = await svc.from("match_player_aggregate").select(NEW_COLS.join(",")).limit(1);
  if (APPLY && cols.error) throw new Error(`Apply the migration first: ${cols.error.message}`);

  const matches = await selectAll<Row>(svc, "matches", "id, match_code, played_on, round_count, online_round_count, offline_round_count, exclude_headbands");
  const M = new Map(matches.map((m) => [m.id, m]));
  const rows = await selectAll<Row>(svc, "match_player_aggregate", "id, match_id, account_id, nickname, headset_label, team_colour, score, xp_total, rounds_won, rounds_lost, rounds_played, rounds_won_present, was_winner, xp_from_accolades, xp_multiplier, xp_total_after_match, elo_before, elo_change, elo_after, level_after, frags, deaths");
  const runtime = await getScoringConfig(svc);
  const patches = new Map<string, Patch>();
  const skipped: string[] = [];
  const notes: string[] = [];
  let checked = 0;

  // Load the (large) round files a few games at a time.
  const online = matches.filter((m) => m.online_round_count > 0 && !(m.offline_round_count > 0) && rows.some((r) => r.match_id === m.id));
  const loaded = new Map<string, { raws: Row[]; identity: Awaited<ReturnType<typeof resolveRoster>> }>();
  const queue = [...online];
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const [{ data, error }, identity] = await Promise.all([
        svc.from("match_ingest_rounds").select("raw_file, resolutions, winner_override, counts_as_round, identity_overrides").eq("match_id", m.id).order("created_at"),
        resolveRoster(svc, m.id),
      ]);
      if (error) throw error;
      loaded.set(m.id, { raws: data ?? [], identity });
    }
  }));

  for (const m of online) {
    const { raws, identity } = loaded.get(m.id)!;
    const mine = rows.filter((r) => r.match_id === m.id);
    const js = raws.filter((r: Row) => r.raw_file && !isLwa(r.raw_file));
    if (!js.length) { skipped.push(`${m.match_code}: no round files stored`); continue; }
    const res = computeMatchCommit(js.map((r: Row) => {
      const ov: Record<number, string> = {};
      for (const [hb, v] of Object.entries((r.identity_overrides ?? {}) as Record<string, { person?: string } | null>)) if (v?.person && Number.isFinite(Number(hb))) ov[Number(hb)] = identity(v.person).nickname || v.person;
      return { raw: r.raw_file, resolutions: r.resolutions ?? {}, winnerOverride: r.winner_override ?? null, countsAsRound: r.counts_as_round !== false, identityOverrides: Object.keys(ov).length ? ov : undefined };
    }), new Map(), identity, undefined, false, undefined, runtime, undefined, m.exclude_headbands ?? undefined);
    for (const r of mine) {
      let c = res.aggregates.find((a) => (r.account_id ? a.account_id === r.account_id : a.headset_label === r.headset_label));
      if (!c) {
        // Roster edited after publishing (headband unassigned): accept only a
        // single row with the same team, rounds, kills and deaths.
        const same = res.aggregates.filter((a) => !a.account_id && a.team_colour === r.team_colour && a.rounds_played === r.rounds_played && a.frags === r.frags && a.deaths === r.deaths);
        if (same.length === 1) { c = same[0]; notes.push(`${m.match_code} ${r.nickname}: headband no longer assigned; matched ${c.headset_label} on team, rounds, kills and deaths`); }
      }
      if (!c) { skipped.push(`${m.match_code} ${r.nickname}: not found in the round files`); continue; }
      if (c.team_colour !== r.team_colour || c.rounds_played !== r.rounds_played || c.was_winner !== r.was_winner) {
        skipped.push(`${m.match_code} ${r.nickname}: re-parse disagrees with the published row (team ${r.team_colour}/${c.team_colour}, rounds ${r.rounds_played}/${c.rounds_played}, win ${r.was_winner}/${c.was_winner})`);
        continue;
      }
      checked++;
      if (NOT_LATE.has(`${m.match_code}|${r.nickname}`)) { notes.push(`${m.match_code} ${r.nickname}: was present, headset not recorded in every round; left as published`); continue; }
      if (c.joined_late || c.match_result_void || c.rounds_won !== r.rounds_won || c.rounds_lost !== r.rounds_lost) {
        patches.set(r.id, { joined_late: c.joined_late, match_result_void: c.match_result_void, rounds_won: c.rounds_won, rounds_lost: c.rounds_lost });
      }
    }
  }

  // Replay twice: accolade fix only, then with the late-join patches too.
  const A = overlay(rows, new Map()), B = overlay(rows, patches);
  await Promise.all([recomputeProgression(A.client), recomputeProgression(B.client)]);
  const a = new Map(A.updates.map((u) => [u.id, u])), b = new Map(B.updates.map((u) => [u.id, u]));

  const out: string[] = [];
  const p = (s = "") => out.push(s);
  const byDate = (x: Row, y: Row) => String(M.get(x.match_id).match_code).localeCompare(M.get(y.match_id).match_code);
  p("# Late-join preview (nothing has been written)"); p();
  p(`Checked ${checked} player rows from online games. ${patches.size} rows change.`); p();
  p("## Match rows that change"); p();
  p("| Game | Player | Joined late | Match result | Rounds W-L | ELO change |"); p("|---|---|---|---|---|---|");
  for (const r of rows.filter((r) => patches.has(r.id)).sort(byDate)) {
    const c = patches.get(r.id)!;
    p(`| ${M.get(r.match_id).match_code} | ${r.nickname} | ${c.joined_late ? "yes" : "no"} | ${r.was_winner ? "Win" : "Loss"}${c.match_result_void ? " -> No result" : " (same)"} | ${r.rounds_won}-${r.rounds_lost} -> ${c.rounds_won}-${c.rounds_lost} | ${r.elo_change} -> ${b.get(r.id).elo_change} |`);
  }
  // Career rows.
  const acc = new Map<string, Row>();
  const order = new Map(A.updates.map((u, i) => [u.id, i]));
  for (const r of [...rows].sort((x, y) => order.get(x.id)! - order.get(y.id)!)) {
    if (!r.account_id) continue;
    const c: Patch = patches.get(r.id) ?? { joined_late: false, match_result_void: false, rounds_won: r.rounds_won, rounds_lost: r.rounds_lost };
    const o = acc.get(r.account_id) ?? { name: r.nickname, w: 0, g: 0, w2: 0, g2: 0, rw: 0, rl: 0, rw2: 0, rl2: 0, xp0: 0, xp1: 0 };
    o.name = r.nickname; o.g++; if (r.was_winner) o.w++;
    if (!c.match_result_void) { o.g2++; if (r.was_winner) o.w2++; }
    o.rw += r.rounds_won ?? 0; o.rl += r.rounds_lost ?? 0; o.rw2 += c.rounds_won ?? 0; o.rl2 += c.rounds_lost ?? 0;
    o.xp0 += r.xp_total ?? 0; o.xp1 += b.get(r.id).xp_total;
    o.elo0 = r.elo_after; o.eloA = a.get(r.id).elo_after; o.elo1 = b.get(r.id).elo_after; o.lv0 = r.level_after; o.lv1 = b.get(r.id).level_after;
    acc.set(r.account_id, o);
  }
  const people = [...acc.values()].sort((x, y) => x.name.localeCompare(y.name));
  const pc = (w: number, g: number) => (g ? `${((w / g) * 100).toFixed(1)}%` : "n/a");
  p(); p("## Win rates that change"); p(); p("| Player | Match win rate | Round win rate |"); p("|---|---|---|");
  for (const o of people.filter((o) => o.g !== o.g2 || o.rw !== o.rw2 || o.rl !== o.rl2)) p(`| ${o.name} | ${pc(o.w, o.g)} (${o.w}/${o.g}) -> ${pc(o.w2, o.g2)} (${o.w2}/${o.g2}) | ${pc(o.rw, o.rw + o.rl)} -> ${pc(o.rw2, o.rw2 + o.rl2)} |`);
  p(); p("## Current ELO that changes"); p(); p("| Player | Now | After | Change |"); p("|---|---|---|---|");
  for (const o of people.filter((o) => o.elo0 !== o.elo1).sort((x, y) => Math.abs(y.elo1 - y.elo0) - Math.abs(x.elo1 - x.elo0))) p(`| ${o.name} | ${o.elo0} | ${o.elo1} | ${o.elo1 - o.elo0 > 0 ? "+" : ""}${o.elo1 - o.elo0} |`);
  p(); p("## Accolade XP restored (separate bug)"); p(); p("| Player | XP now | XP after | Change | Level |"); p("|---|---|---|---|---|");
  for (const o of people.filter((o) => o.xp0 !== o.xp1).sort((x, y) => y.xp1 - y.xp0 - (x.xp1 - x.xp0))) p(`| ${o.name} | ${o.xp0} | ${o.xp1} | ${o.xp1 - o.xp0 > 0 ? "+" : ""}${o.xp1 - o.xp0} | ${o.lv0}${o.lv1 !== o.lv0 ? ` -> ${o.lv1}` : ""} |`);
  // Safety: anything the replay moves for reasons other than the two fixes.
  const drift = rows.filter((r) => a.get(r.id).elo_change !== r.elo_change);
  const xpOdd = rows.filter((r) => b.get(r.id).xp_total - (r.xp_total ?? 0) !== b.get(r.id).xp_from_accolades - (r.xp_from_accolades ?? 0));
  p(); p("## Checks"); p();
  p(`- ELO rows that move from a plain replay (no late-join change): ${drift.length}`);
  for (const r of drift.slice(0, 40)) p(`  - ${M.get(r.match_id).match_code} ${r.nickname}: ${r.elo_change} -> ${a.get(r.id).elo_change}`);
  p(`- XP changes not explained by accolades: ${xpOdd.length}`);
  for (const r of xpOdd.slice(0, 40)) p(`  - ${M.get(r.match_id).match_code} ${r.nickname}: ${r.xp_total} -> ${b.get(r.id).xp_total}`);
  p(`- Rows skipped: ${skipped.length}`); for (const s of skipped) p(`  - ${s}`);
  for (const s of notes) p(`- Note: ${s}`);
  if (!APPLY) { writeFileSync("late-join-preview.md", out.join("\n") + "\n"); console.log(out.join("\n")); return; }

  for (const [id, c] of patches) { const { error } = await svc.from("match_player_aggregate").update(c).eq("id", id); if (error) throw error; }
  await recomputeProgression(svc);
  const { error } = await svc.rpc("rollup_match_careers"); if (error) throw error;
  console.log(`Applied ${patches.size} row fixes, replayed XP/ELO, rebuilt read models.`);
}
main().catch((e) => { console.error(e); process.exit(1); });
