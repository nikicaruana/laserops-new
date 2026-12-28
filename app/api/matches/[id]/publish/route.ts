/**
 * app/api/matches/[id]/publish/route.ts
 * --------------------------------------------------------------------
 * Publish Scores (commit step). Verifies the caller is an admin with a 2FA
 * (aal2) session, checks every capture ambiguity is reviewed, computes the
 * per-player aggregates + accolade awards + XP from the ingested rounds, writes
 * them, and stamps the match as scored. Idempotent: re-publishing replaces the
 * match's aggregate + award rows.
 *
 * Two ingest modes (match_ingest_rounds.mode):
 *   - online: JSON event-stream rounds -> computeMatchCommit (full stats).
 *   - offline: one .lwa/CSV whole-match aggregate -> computeOfflineMatchCommit
 *     (killScore only; damage reconstructed from hits x per-gun damage; round
 *     winners are marshal-entered on matches.offline_round_results).
 */
import { NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { parseRound } from "@/lib/ingestion/round-parser";
import { unreviewedCount, type RoundResolutions } from "@/lib/ingestion/resolutions";
import { computeMatchCommit, type CommitResult } from "@/lib/ingestion/commit";
import { computeOfflineMatchCommit, type OfflinePlayerStat } from "@/lib/ingestion/offline-commit";
import { getScoringConfig } from "@/lib/scoring/config";
import { lwaMatchPlayers, isLwa } from "@/lib/ingestion/lwa";
import { parseXpConfig } from "@/lib/scoring/xp";
import { resolveRoster } from "@/lib/ingestion/roster";
import { recomputeProgression } from "@/lib/ingestion/progression";
import { emitNotification } from "@/lib/notifications";
import { matchDateLabel, matchTimeRangeLabel } from "@/lib/match-time";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  // Auth: signed-in admin with a 2FA-elevated (aal2) session.
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const { data: isAdmin } = await supabase.rpc("is_admin");
  if (!isAdmin) return NextResponse.json({ error: "Admins only." }, { status: 403 });
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel !== "aal2") return NextResponse.json({ error: "Two-factor authentication is required to publish scores." }, { status: 403 });

  // Load ingested rounds (raw file + mode).
  const { data: rows, error: rErr } = await supabase.from("match_ingest_rounds").select("raw_file, resolutions, mode, winner_override, counts_as_round, identity_overrides").eq("match_id", id).order("created_at");
  if (rErr) return NextResponse.json({ error: rErr.message }, { status: 500 });
  const ingested = (rows ?? []).filter((r) => r.raw_file);
  if (ingested.length === 0) return NextResponse.json({ error: "No ingested rounds to publish." }, { status: 400 });
  // (offline vs online is the admin-chosen matches.scoring_mode, read below)

  // Config + roster shared by both paths.
  const { data: accs } = await supabase.from("accolade_definitions").select("id, name, xp").eq("scope", "match");
  const { data: xpCfg } = await supabase.from("xp_config").select("key, value");
  const cfg = parseXpConfig((xpCfg ?? []) as { key: string; value: number | null }[]);
  const accoladeByKey = new Map((accs ?? []).map((a) => [norm(a.name as string), { id: a.id as string, xp: (a.xp as number) ?? 0 }]));
  const { data: streakDefs } = await supabase.from("streak_definitions").select("streak_key, name, points").eq("is_active", true);
  const streakConfig = Object.fromEntries((streakDefs ?? []).map((sd) => [sd.streak_key as string, { name: sd.name as string, points: Number(sd.points) || 0 }]));
  const identity = await resolveRoster(supabase, id);
  // Admin-authoritative scoring config (formula + exploit thresholds) for the mode.
  const scoringRuntime = await getScoringConfig(supabase);

  // Per-round identity overrides: match_ingest_rounds.identity_overrides is
  // { "<headband>": { person: "<ops_tag>" } } for a round where that headband was
  // worn by someone OTHER than the match-level roster owner (same headband, two
  // people across rounds). Resolve each stored ops tag to the engine's canonical
  // nickname so the round's stats aggregate to the right person (splitting them
  // into separate player rows). Empty / absent -> use the match-level roster.
  const roundOverrides = (raw: unknown): Record<number, string> | undefined => {
    const o = (raw ?? {}) as Record<string, { person?: string | null } | null>;
    const out: Record<number, string> = {};
    for (const [hb, v] of Object.entries(o)) {
      const person = v?.person;
      const hbNum = Number(hb);
      if (!person || !Number.isFinite(hbNum)) continue;
      out[hbNum] = identity(person).nickname || person;
    }
    return Object.keys(out).length ? out : undefined;
  };

  // Match flags + date (date drives date-scoped gun damage for offline).
  const { data: mFlags } = await supabase.from("matches").select("played_on, scheduled_at, is_double_xp, offline_round_results, offline_round_teams, scoring_mode, title, match_code, duration_minutes, pricing_mode, exclude_headbands").eq("id", id).maybeSingle();
  const excludeHeadbands = ((mFlags?.exclude_headbands as number[] | null) ?? undefined);
  const now = new Date().toISOString();
  const playedOn = (mFlags?.played_on as string | null) || ((mFlags?.scheduled_at as string | null)?.slice(0, 10)) || now.slice(0, 10);
  const isDoubleXp = mFlags?.is_double_xp === true;
  const isOffline = mFlags?.scoring_mode === "offline";

  let result: CommitResult;
  let onlineRoundCount = 0;
  let offlineRoundCount = 0;
  if (isOffline) {
    // A match with offline data is either PURE OFFLINE (only .lwa rounds -> every
    // round kill-only) or HYBRID (online JSON rounds + offline .lwa rounds -> the
    // online rounds score in full, the offline rounds kill-only, summed).
    const jsonRows = ingested.filter((r) => !isLwa(r.raw_file as string));
    const lwaRows = ingested.filter((r) => isLwa(r.raw_file as string));
    const offlineWinners = ((mFlags?.offline_round_results ?? []) as (string | null)[]).map((c) => c || null);
    // Participating teams per offline round (round robin); null/absent per round
    // means "not recorded" and the scorer falls back to full attendance.
    const offlineParticipants = ((mFlags?.offline_round_teams ?? []) as (string[] | null)[]).map(
      (p) => (Array.isArray(p) ? p.filter(Boolean) : null),
    );
    // Date-scoped gun damage (offline damage = hits × gun profile; Unknown Gun fallback).
    const { data: gd } = await supabase.rpc("all_gun_damage_at", { p_at: playedOn });
    const dmgMap = new Map(((gd ?? []) as { name: string; damage: number | null }[]).map((x) => [String(x.name).toLowerCase().trim(), Number(x.damage) || 0]));
    const unknownDmg = dmgMap.get("unknown gun") ?? 0;
    const gunDamage = (name: string | null | undefined) => (name ? dmgMap.get(name.toLowerCase().trim()) ?? unknownDmg : unknownDmg);

    if (jsonRows.length > 0 && lwaRows.length > 0) {
      // HYBRID (option B): online rounds full (kill + objective + streak) via
      // buildMatchReportV2; offline .lwa kill stats injected (merged into kill
      // totals, no objective/streaks) with the marshal-entered offline winners.
      if (offlineWinners.length === 0) return NextResponse.json({ error: "Enter the round results for the offline rounds before publishing." }, { status: 400 });
      const statsByHeadband: Record<number, { frags: number; deaths: number; hits: number; shots: number; damage: number; wounds: number; team: string }> = {};
      const opsTagByHeadband: Record<number, string> = {};
      for (const r of lwaRows) {
        let pls: ReturnType<typeof lwaMatchPlayers> = [];
        try { pls = lwaMatchPlayers(r.raw_file as string); } catch { pls = []; }
        for (const pl of pls) {
          const hb = Number(String(pl.headband).match(/\d+/)?.[0]);
          if (!Number.isFinite(hb)) continue;
          const e = identity(String(hb));
          const prev = statsByHeadband[hb];
          statsByHeadband[hb] = {
            frags: (prev?.frags ?? 0) + pl.frags, deaths: (prev?.deaths ?? 0) + pl.deaths,
            hits: (prev?.hits ?? 0) + pl.hits, shots: (prev?.shots ?? 0) + pl.shots,
            damage: (prev?.damage ?? 0) + pl.hits * gunDamage(e.gun), wounds: (prev?.wounds ?? 0) + (pl.wounds ?? 0),
            team: pl.team,
          };
          if (e.accountId) opsTagByHeadband[hb] = e.nickname;
        }
      }
      const onlineRounds = jsonRows.map((r) => ({ raw: r.raw_file as string, resolutions: (r.resolutions ?? {}) as RoundResolutions, winnerOverride: (r.winner_override as string | null) ?? null, countsAsRound: (r as { counts_as_round?: boolean }).counts_as_round !== false, identityOverrides: roundOverrides((r as { identity_overrides?: unknown }).identity_overrides) }));
      onlineRoundCount = onlineRounds.filter((r) => r.countsAsRound).length;
      offlineRoundCount = offlineWinners.length;
      result = computeMatchCommit(onlineRounds, accoladeByKey, identity, cfg, isDoubleXp, streakConfig, scoringRuntime, { statsByHeadband, roundWinners: offlineWinners, opsTagByHeadband, excludeHeadbands });
    } else {
      // Pure offline: one or more .lwa whole-match aggregates, scored kill-only.
      const players: OfflinePlayerStat[] = [];
      for (const r of lwaRows) {
        try { players.push(...lwaMatchPlayers(r.raw_file as string)); } catch { /* skip bad file */ }
      }
      if (players.length === 0) return NextResponse.json({ error: "No players found in the ingested files." }, { status: 400 });
      if (offlineWinners.length === 0) return NextResponse.json({ error: "Enter the round results for the offline rounds before publishing." }, { status: 400 });
      const roundResults = offlineWinners.map((w) => ({ winnerColour: w }));
      offlineRoundCount = offlineWinners.length;
      result = computeOfflineMatchCommit(players, roundResults, identity, gunDamage, cfg, isDoubleXp, scoringRuntime.formula, accoladeByKey, offlineParticipants);
    }
  } else {
    // Online: JSON event-stream rounds.
    const rounds = ingested.filter((r) => !isLwa(r.raw_file as string)).map((r) => ({ raw: r.raw_file as string, resolutions: (r.resolutions ?? {}) as RoundResolutions, winnerOverride: (r.winner_override as string | null) ?? null, countsAsRound: (r as { counts_as_round?: boolean }).counts_as_round !== false, identityOverrides: roundOverrides((r as { identity_overrides?: unknown }).identity_overrides) }));
    if (rounds.length === 0) return NextResponse.json({ error: "No online (JSON) rounds to score. If this game was played offline, switch the match to Offline mode." }, { status: 400 });
    // Gate: every same-second capture ambiguity must be reviewed first.
    let unreviewed = 0;
    for (const rd of rounds) unreviewed += unreviewedCount(parseRound(rd.raw, { spawnWindowSeconds: scoringRuntime.scoring.spawnWindowSeconds }), rd.resolutions);
    if (unreviewed > 0) return NextResponse.json({ error: `${unreviewed} unreviewed capture ambiguity${unreviewed === 1 ? "" : "ies"} — resolve them before publishing.` }, { status: 400 });
    onlineRoundCount = rounds.filter((r) => r.countsAsRound).length;
    result = computeMatchCommit(rounds, accoladeByKey, identity, cfg, isDoubleXp, streakConfig, scoringRuntime, undefined, excludeHeadbands);
  }

  // Write via the service role (RLS-bypassing; grants added in migration).
  const svc = createServiceClient();
  if (!svc) return NextResponse.json({ error: "Server is not configured for writes (service role key missing)." }, { status: 500 });
  await svc.from("match_awards").delete().eq("match_id", id);
  await svc.from("match_player_aggregate").delete().eq("match_id", id);
  await svc.from("killstreak_deployments").delete().eq("match_id", id); // transient jams — not kept past the match

  const { error: aggErr } = await svc.from("match_player_aggregate").insert(result.aggregates.map((a) => ({ ...a, match_id: id })));
  if (aggErr) return NextResponse.json({ error: `Aggregate write failed: ${aggErr.message}` }, { status: 500 });

  if (result.awards.length) {
    const { error: awErr } = await svc.from("match_awards").insert(result.awards.map((a) => ({ ...a, match_id: id, awarded_at: now })));
    if (awErr) return NextResponse.json({ error: `Awards write failed: ${awErr.message}` }, { status: 500 });
  }

  // Squad-vs-squad / ladder matches: auto-derive each squad's team colour from
  // the committed per-player data (overwrite=false never clobbers a manual
  // admin choice) BEFORE stamping winning_team_colour below, so the ladder
  // auto-movement trigger can map the winning colour to a squad and move
  // positions with zero admin input. No-op for non-squad matches; non-fatal.
  try {
    await svc.rpc("derive_match_squad_colours", { p_match_id: id, p_overwrite: false });
  } catch {
    /* ladder colour derivation is a convenience, not core scoring */
  }

  // Stamp the match scored. Ensure played_on is set (needed for chronological
  // XP/level/ELO ordering + player history) — keep any existing date.
  const { error: mErr } = await svc.from("matches").update({
    status: "completed",
    winning_team_colour: result.winnerColour,
    net_result_summary: result.netResultSummary,
    round_count: result.roundCount,
    online_round_count: onlineRoundCount,
    offline_round_count: offlineRoundCount,
    played_on: playedOn,
    xp_distributed_at: now,
    results_stale_at: null, // re-scored from the current line-up: the only place the alert clears
  }).eq("id", id);
  if (mErr) return NextResponse.json({ error: `Match stamp failed: ${mErr.message}` }, { status: 500 });

  // The LO-YYYY-NN code is minted by the matches_before_write trigger when status
  // becomes 'completed' (above), so re-read it for the notification labels. The
  // report links themselves use the stable match UUID, not the code, so they
  // survive any future renumber.
  const { data: mAfter } = await svc.from("matches").select("match_code").eq("id", id).maybeSingle();
  const mintedCode = (mAfter?.match_code as string | null) ?? (mFlags?.match_code as string | null) ?? null;

  // Roll the match into careers: chronological XP/level/Elo back-fill across all
  // matches, then rebuild lifetime stats + grant level rewards + clear stale flags.
  try {
    await recomputeProgression(supabase, id);
  } catch (e) {
    return NextResponse.json({ error: `Scores saved, but the XP/Elo recompute failed: ${e instanceof Error ? e.message : "unknown error"}` }, { status: 500 });
  }
  // Run the career rollup (progression + read-model rebuild) as the SERVICE role,
  // not the authenticated admin: the authenticated role has a short Postgres
  // statement_timeout, and this combined recompute exceeds it, which cancelled
  // the rollup ("canceling statement due to statement timeout"). rollup_match_careers
  // already permits service_role. It completes in a few seconds this way.
  //
  // The rollup rebuilds lifetime read-models + leaderboards; it does NOT affect
  // the per-match report or the post-game emails below. So a failure here must
  // NOT abort the publish and swallow those emails (it used to early-return,
  // which is exactly how a hiccuped publish sent zero match-report emails). Retry
  // once for a transient timeout, then carry on with a non-fatal warning — the
  // admin can re-run "Recompute XP & ELO" to rebuild the leaderboards.
  let rollupWarning: string | null = null;
  let rollupErr = (await svc.rpc("rollup_match_careers")).error;
  if (rollupErr) rollupErr = (await svc.rpc("rollup_match_careers")).error;
  if (rollupErr) {
    console.error("[publish] career rollup failed (non-fatal):", rollupErr.message);
    rollupWarning = `Scores and emails are done, but the career rollup failed, so lifetime stats and leaderboards may be out of date until you re-run "Recompute XP & ELO". (${rollupErr.message})`;
  }

  // Report is live: tell everyone who played that their report is up (bell for
  // all who played, email for those with an address). Recency-guarded (14d) so
  // the launch backlog ingestion of old games does not notify for months-old
  // matches, and deduped per match so re-publishing does not re-notify.
  try {
    const reportRecent = Date.now() - new Date(playedOn).getTime() < 14 * 86400000;
    if (reportRecent) {
      const matchCode = mintedCode;
      const rlHref = `/match-report?match=${encodeURIComponent(id)}`;
      const matchLabel = (mFlags?.title as string | null) || matchCode || "your recent game";
      const schedAt = (mFlags?.scheduled_at as string | null) || null;
      const matchDate = schedAt ? matchDateLabel(schedAt) : "";
      const matchTimeRange = schedAt ? matchTimeRangeLabel(schedAt, (mFlags?.duration_minutes as number | null) ?? null) : "";
      const rlPerPlayer = (mFlags?.pricing_mode as string | null) === "per_player";
      const rlSiteBase = (process.env.NEXT_PUBLIC_SITE_URL || "https://www.laseropsmalta.com").replace(/\/$/, "");
      const rlPayUrl = `${rlSiteBase}/player-portal/pay/${id}`;
      const reportType = rlPerPlayer ? "match_report_settle" : "match_report_live";
      const { data: rlParts } = await svc.from("match_player_aggregate").select("account_id").eq("match_id", id).not("account_id", "is", null);
      const rlIds = [...new Set(((rlParts ?? []) as { account_id: string }[]).map((p) => p.account_id))];
      if (rlIds.length) {
        const { data: rlAlready } = await svc.from("notifications").select("account_id").eq("type_key", reportType).eq("href", rlHref).in("account_id", rlIds);
        const rlSent = new Set(((rlAlready ?? []) as { account_id: string }[]).map((n) => n.account_id));
        for (const accId of rlIds) {
          if (rlSent.has(accId)) continue;
          await emitNotification(svc, accId, reportType, {
            title: "Your match report is live",
            body: `The report for ${matchLabel} is up. See your kills, captures, accolades and where you ranked.`,
            href: rlHref,
            data: { matchLabel, matchDate, matchTimeRange, payUrl: rlPayUrl },
          });
        }
      }
    }
  } catch (e) {
    console.error("[publish] match-report-live emit failed:", e);
  }

  // Settle up: per-player games get a post-game nudge to pay (token / Revolut /
  // cash) on the login-gated pay page, to players who have not paid yet. Recency-
  // guarded + deduped per match so re-publishing or backlog ingestion does not nag.
  try {
    const perPlayer = (mFlags?.pricing_mode as string | null) === "per_player";
    const settleRecent = Date.now() - new Date(playedOn).getTime() < 14 * 86400000;
    if (perPlayer && settleRecent) {
      const suHref = `/player-portal/pay/${id}`;
      const suCode = mintedCode;
      const suLabel = (mFlags?.title as string | null) || suCode || "your recent game";
      const suSched = (mFlags?.scheduled_at as string | null) || null;
      const suDate = suSched ? ` on ${matchDateLabel(suSched)}` : "";
      const { data: suParts } = await svc.from("match_participants").select("account_id, paid_at").eq("match_id", id).not("account_id", "is", null);
      const suIds = [...new Set(((suParts ?? []) as { account_id: string; paid_at: string | null }[]).filter((x) => !x.paid_at).map((x) => x.account_id))];
      if (suIds.length) {
        const { data: suAlready } = await svc.from("notifications").select("account_id").eq("type_key", "game_settle_up").eq("href", suHref).in("account_id", suIds);
        const suSent = new Set(((suAlready ?? []) as { account_id: string }[]).map((n) => n.account_id));
        for (const accId of suIds) {
          if (suSent.has(accId)) continue;
          await emitNotification(svc, accId, "game_settle_up", {
            title: "Time to settle up",
            body: `Settle up for ${suLabel} - use a game token, Revolut or cash.`,
            href: suHref,
            data: { matchLabel: suLabel, matchDate: suDate },
          });
        }
      }
    }
  } catch (e) {
    console.error("[publish] game-settle-up emit failed:", e);
  }

  // First-game welcome: congratulate genuine first-timers (claimed accounts with
  // an email whose only game so far is this one), with a review ask + unlocks
  // nudge. Runs after the rollup so lifetime games is current; recency-guarded so
  // the launch backlog ingestion of old games does not retro-spam. Best-effort.
  try {
    const recentFirstGame = Date.now() - new Date(playedOn).getTime() < 14 * 86400000;
    if (recentFirstGame) {
      const { data: fgParts } = await svc.from("match_player_aggregate").select("account_id").eq("match_id", id).not("account_id", "is", null);
      const fgIds = [...new Set(((fgParts ?? []) as { account_id: string }[]).map((p) => p.account_id))];
      if (fgIds.length) {
        const [{ data: lifetimes }, { data: fgAccs }, { data: fgAlready }] = await Promise.all([
          svc.from("player_stats_lifetime").select("account_id, games").in("account_id", fgIds),
          svc.from("accounts").select("id, email, auth_user_id").in("id", fgIds),
          svc.from("notifications").select("account_id").eq("type_key", "first_game_followup").in("account_id", fgIds),
        ]);
        const firstTimers = new Set(((lifetimes ?? []) as { account_id: string; games: number }[]).filter((l) => Number(l.games) === 1).map((l) => l.account_id));
        const fgSent = new Set(((fgAlready ?? []) as { account_id: string }[]).map((n) => n.account_id));
        for (const a of ((fgAccs ?? []) as { id: string; email: string | null; auth_user_id: string | null }[])) {
          if (!firstTimers.has(a.id) || fgSent.has(a.id) || !a.auth_user_id || !a.email) continue;
          await emitNotification(svc, a.id, "first_game_followup", {
            title: "Great first game!",
            body: "You just played your first LaserOps game. Here is how to make the most of it.",
            href: "/player-portal/player-stats",
          });
        }
      }
    }
  } catch (e) {
    console.error("[publish] first-game follow-up emit failed:", e);
  }

  // Refresh the cached, player-agnostic leaderboard/Hall of Fame boards.
  revalidateTag("leaderboards");
  return NextResponse.json({ ok: true, players: result.aggregates.length, awards: result.awards.length, winner: result.winnerColour, warning: rollupWarning ?? undefined });
}
