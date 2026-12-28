/**
 * app/admin/matches/[id]/page.tsx
 * --------------------------------------------------------------------
 * Match detail. The body is organised into collapsed lifecycle groups
 * (Booking & pre-game / Match setup / Live game / After the game) so the page
 * opens clean; the group matching the game's current status is highlighted and
 * lifted to the top. A compact header + overview stays always-visible above them.
 */
import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { MatchStatusBadge } from "@/components/admin/MatchStatusBadge";
import { PlayerBar } from "@/components/portal/PlayerBar";
import { MatchPricingEditor } from "@/components/admin/MatchPricingEditor";
import { MatchLocationEditor } from "@/components/admin/MatchLocationEditor";
import { MatchSetupEditor } from "@/components/admin/MatchSetupEditor";
import { MatchAdminActions } from "@/components/admin/MatchAdminActions";
import { RescheduleMatchButton } from "@/components/admin/RescheduleMatchButton";
import { LadderResultActions } from "@/components/admin/LadderResultActions";
import { MatchSquadColours } from "@/components/admin/MatchSquadColours";
import { EditableMatchTitle } from "@/components/admin/EditableMatchTitle";
import { CopyInviteLink } from "@/components/portal/CopyInviteLink";
import { MatchParticipantsManager, type Participant, type ParticipantPayment } from "@/components/admin/MatchParticipantsManager";
import { Sensitive } from "@/components/admin/Sensitive";
import { IngestPanel, type SavedRound } from "@/components/admin/IngestPanel";
import { OfflineRoundResults } from "@/components/admin/OfflineRoundResults";
import { lwaMatchPlayers, isLwa } from "@/lib/ingestion/lwa";
import { MatchModeToggle } from "@/components/admin/MatchModeToggle";
import { MatchResultsBox } from "@/components/admin/MatchResultsBox";
import { orderMatchGuns } from "@/lib/guns/match-order";
import { LiveIngestWatcher } from "@/components/admin/LiveIngestWatcher";
import { LiveFeedToggle } from "@/components/admin/LiveFeedToggle";
import { NativeWatcherSetup } from "@/components/admin/NativeWatcherSetup";
import { CollapsibleSection } from "@/components/admin/CollapsibleSection";
import { LifecycleGroup } from "@/components/admin/LifecycleGroup";
import { RealtimeMatchRefresh } from "@/components/admin/RealtimeMatchRefresh";
import { MatchPhotosManager } from "@/components/admin/MatchPhotosManager";
import { fetchMatchPhotos } from "@/lib/match-photos";
import { parseRound } from "@/lib/ingestion/round-parser";
import { parseFormula, defaultFormula } from "@/lib/scoring/formula";
import type { StreakDef, StreakRuleConfig } from "@/lib/ingestion/streak-engine";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  const { data } = await supabase.from("matches").select("match_code, title").eq("id", id).maybeSingle();
  return { title: data?.title || data?.match_code ? `${data?.title ?? data?.match_code} · Matches` : "Match" };
}

type Entry = {
  id: string;
  nickname: string | null;
  headset_label: string | null;
  team_colour: string | null;
  gun_used: string | null;
  account_id: string | null;
  score: number | null;
  frags: number | null;
  deaths: number | null;
  kd: number | null;
  accuracy: number | null;
  was_winner: boolean | null;
  match_result_void: boolean | null;
  xp_total: number | null;
};

type Signup = {
  id: string;
  account_id: string | null;
  payment_intent: string | null;
  status: string | null;
  paid_at: string | null;
  paid_amount_eur: number | null;
  booked_gun: string | null;
  refund_status: string | null;
  created_at: string | null;
  account: { ops_tag: string | null; full_name: string | null; phone_e164: string | null } | null;
};

function fmtDateTime(iso: string | null, dateOnly: string | null): string {
  const src = iso ?? (dateOnly ? `${dateOnly}T00:00:00Z` : null);
  if (!src) return "–";
  const d = new Date(src);
  if (Number.isNaN(d.getTime())) return "–";
  return d.toLocaleString("en-GB", {
    timeZone: "Europe/Malta",
    day: "2-digit",
    month: "short",
    year: "numeric",
    ...(iso ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="border border-border bg-bg-elevated px-4 py-3">
      <p className="text-[0.6rem] font-semibold uppercase tracking-[0.14em] text-text-muted">{label}</p>
      <div className="mt-1 text-sm text-text">{children}</div>
    </div>
  );
}

export default async function MatchDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  const [{ data: match }, { data: signupRows }, { data: entryRows }] = await Promise.all([
    supabase
      .from("matches")
      .select(
        "id, match_code, title, status, scheduled_at, played_on, round_count, source_file_type, xp_distributed_at, elo_calculated_at, results_stale_at, live_feed_enabled, winning_team_colour, is_private, is_double_xp, game_style, is_beginner, beginner_max_level, min_players, max_players, price_eur, pricing_mode, deposit_eur, registered_count, paid_count, on_day_count, reached_quorum_at, entry_code, invite_code, ladder_id, home_squad_id, away_squad_id, winner_squad_id, home_squad_colour, away_squad_colour, scoring_mode, location_id",
      )
      .eq("id", id)
      .maybeSingle(),
    supabase
      .from("match_signups")
      .select("id, account_id, payment_intent, status, paid_at, paid_amount_eur, booked_gun, refund_status, created_at, account:accounts(ops_tag, full_name, phone_e164)")
      .eq("match_id", id)
      .order("created_at"),
    supabase
      .from("match_player_aggregate")
      .select(
        "id, nickname, headset_label, team_colour, gun_used, account_id, score, frags, deaths, kd, accuracy, was_winner, match_result_void, xp_total",
      )
      .eq("match_id", id)
      .order("score", { ascending: false, nullsFirst: false }),
  ]);

  if (!match) notFound();

  const [{ data: participantRows }, { data: gunRows }, { data: ingestRows }, { data: formulaRows }, { data: spawnRows }, { data: streakRows }] = await Promise.all([
    supabase
      .from("match_participants")
      .select("id, account_id, headset_label, extra_headbands, gun_used, display_name, source, payment_intent, paid_at, paid_amount_eur, settlement_token_intent, drinks_total_eur, settlement_method, settled_declared_at, player_marked_paid_at, account:accounts(ops_tag, full_name, email, discount_price_eur)")
      .eq("match_id", id)
      .order("joined_at"),
    supabase.from("guns").select("name").order("name"),
    supabase
      .from("match_ingest_rounds")
      .select("id, filename, raw_file, resolutions, winner_override")
      .eq("match_id", id)
      .order("created_at"),
    supabase.from("score_formula").select("structure, mode_slug"),
    supabase.from("spawn_camp_config").select("consequence_mode, protection_window_seconds, mode_slug"),
    supabase.from("streak_definitions").select("id, name, streak_key, rule").eq("is_active", true),
  ]);
  const { data: tradeRows } = await supabase
    .from("base_trading_config")
    .select("min_hold_seconds, recapture_window_seconds, recapture_same_player_points, mode_slug");

  // Live-feed watcher token (admin-only read) — shown in the Live feed section.
  const { data: ingestCfg } = match.live_feed_enabled
    ? await supabase.from("live_ingest_config").select("token").maybeSingle()
    : { data: null as { token: string } | null };
  const ingestToken = (ingestCfg?.token as string | undefined) ?? null;

  // Photos linked to this match (Cloudinary + match_photos).
  const matchPhotos = await fetchMatchPhotos(supabase, match.id as string);
  // photos_notified_at drives the Photos "Notify players" button; read it on its
  // own so a pre-migration DB (missing column) never errors the whole page.
  const { data: photoNotifyRow } = await supabase
    .from("matches")
    .select("photos_notified_at")
    .eq("id", match.id)
    .maybeSingle();
  const photosNotifiedAt = (photoNotifyRow as { photos_notified_at: string | null } | null)?.photos_notified_at ?? null;

  // Ladder / casual squad-vs-squad match: names for the two squads (record the
  // winner + assign team colours). Present whenever both squads are set; ladder
  // extras (result recording) only when ladder_id is also set.
  let squadPair: { home: { id: string; name: string } | null; away: { id: string; name: string } | null } | null = null;
  let teamColours: { colour: string; label: string }[] = [];
  if (match.home_squad_id && match.away_squad_id) {
    const [{ data: sqRows }, { data: teamRows }] = await Promise.all([
      supabase.from("squads").select("id, name").in("id", [match.home_squad_id, match.away_squad_id]),
      supabase.from("teams").select("colour, display_name").eq("is_active", true).order("sort_order"),
    ]);
    const byId = new Map(((sqRows ?? []) as { id: string; name: string }[]).map((s) => [s.id, s]));
    squadPair = { home: byId.get(match.home_squad_id) ?? null, away: byId.get(match.away_squad_id) ?? null };
    teamColours = ((teamRows ?? []) as { colour: string; display_name: string | null }[]).map((t) => ({
      colour: t.colour,
      label: t.display_name || t.colour,
    }));
  }
  const isLadderMatch = Boolean(match.ladder_id);

  // Slot contention: other still-open games whose ~3h window overlaps this one.
  // The one that reaches quorum first is the natural winner; the rest are flagged
  // so an admin can cancel the loser. Read-only detection, no auto-cancel.
  type Contender = {
    id: string;
    title: string | null;
    match_code: string | null;
    status: string | null;
    scheduled_at: string | null;
    reached_quorum_at: string | null;
    registered_count: number | null;
  };
  let contenders: Contender[] = [];
  if (match.scheduled_at && ["tentative", "awaiting_confirm", "confirmed"].includes(match.status ?? "")) {
    const t = new Date(match.scheduled_at).getTime();
    const WINDOW_MS = 3 * 60 * 60 * 1000;
    const { data: cRows } = await supabase
      .from("matches")
      .select("id, title, match_code, status, scheduled_at, reached_quorum_at, registered_count")
      .neq("id", match.id)
      .in("status", ["tentative", "awaiting_confirm", "confirmed"])
      .gte("scheduled_at", new Date(t - WINDOW_MS).toISOString())
      .lte("scheduled_at", new Date(t + WINDOW_MS).toISOString());
    contenders = (cRows ?? []) as Contender[];
  }
  // Who reached quorum first across this match + its contenders (null = not yet).
  const quorumTimes = [
    { id: match.id, at: match.reached_quorum_at as string | null, self: true },
    ...contenders.map((c) => ({ id: c.id, at: c.reached_quorum_at, self: false })),
  ].filter((x) => x.at);
  quorumTimes.sort((a, b) => new Date(a.at!).getTime() - new Date(b.at!).getTime());
  const firstToQuorum = quorumTimes[0] ?? null;
  // Exploit Control: spawn-protection window (spawn_camp_config) drives the
  // parser's spawn-kill/damage flagging, so parsing reads the admin's setting
  // rather than a hardcoded window.
  const spawnWindowSeconds =
    ((spawnRows ?? []) as { protection_window_seconds: number | null; mode_slug: string | null }[])
      .find((r) => r.mode_slug === "domination")?.protection_window_seconds ?? undefined;

  // Re-parse the stored raw file with the CURRENT parser on every load, so
  // parser improvements show without re-uploading. Falls back to nothing on a
  // parse error.
  const ingestRounds: SavedRound[] = ((ingestRows ?? []) as { id: string; filename: string | null; raw_file: string | null; resolutions: Record<string, unknown> | null; winner_override: string | null }[])
    .map((row) => {
      if (!row.raw_file || isLwa(row.raw_file)) return null;
      try {
        return { id: row.id, filename: row.filename, parsed: parseRound(row.raw_file, { spawnWindowSeconds }), resolutions: (row.resolutions ?? {}) as SavedRound["resolutions"], winner_override: row.winner_override };
      } catch {
        return null;
      }
    })
    .filter((x): x is SavedRound => x !== null);

  // Offline (LWA) ingest -> per-player aggregates, queried defensively so a
  // not-yet-applied migration (missing `mode` column) can't break the page.
  let offlinePlayers: ReturnType<typeof lwaMatchPlayers> = [];
  let offlineFile: { id: string; filename: string | null; playerCount: number } | null = null;
  {
    const { data: modeRows, error: modeErr } = await supabase
      .from("match_ingest_rounds")
      .select("id, filename, raw_file")
      .eq("match_id", id);
    if (!modeErr) {
      const offlineIngest = ((modeRows ?? []) as { id: string; filename: string | null; raw_file: string | null }[]).filter((r) => r.raw_file && isLwa(r.raw_file));
      offlinePlayers = offlineIngest.flatMap((r) => { try { return lwaMatchPlayers(r.raw_file as string); } catch { return []; } });
      if (offlineIngest.length > 0) offlineFile = { id: offlineIngest[0].id, filename: offlineIngest[0].filename, playerCount: offlinePlayers.length };
    }
  }
  const scoringMode: "online" | "offline" = (match.scoring_mode as string) === "offline" ? "offline" : "online";
  const isOfflineMatch = scoringMode === "offline";
  const offlineTeamColours = [...new Set([...offlinePlayers.map((p) => p.team), ...ingestRounds.flatMap((r) => r.parsed.players.map((pl) => pl.team))].filter(Boolean))];
  // Marshal-entered per-round winners (offline). Defensive read for the same reason.
  let offlineRoundResults: (string | null)[] = [];
  let offlineRoundTeams: string[][] = [];
  if (isOfflineMatch) {
    const { data: orr, error: orrErr } = await supabase.from("matches").select("offline_round_results, offline_round_teams").eq("id", id).maybeSingle();
    if (!orrErr && orr) {
      offlineRoundResults = ((orr as { offline_round_results: (string | null)[] | null }).offline_round_results) ?? [];
      offlineRoundTeams = ((orr as { offline_round_teams: string[][] | null }).offline_round_teams) ?? [];
    }
  }

  // Scoring formula (prefer domination) + spawn-camp consequence for the on-the-fly
  // LaserOps score in the ingest preview.
  const fRows = (formulaRows ?? []) as { structure: unknown; mode_slug: string | null }[];
  const fRow = fRows.find((r) => r.mode_slug === "domination") ?? fRows[0];
  const scoreFormula = fRow ? parseFormula(fRow.structure) : defaultFormula();
  const sRows = (spawnRows ?? []) as { consequence_mode: string | null; mode_slug: string | null }[];
  const sRow = sRows.find((r) => r.mode_slug === "domination") ?? sRows[0];
  const voidSpawn = sRow?.consequence_mode === "void";
  const tRows = (tradeRows ?? []) as {
    min_hold_seconds: number | null;
    recapture_window_seconds: number | null;
    recapture_same_player_points: number | null;
    mode_slug: string | null;
  }[];
  const tRow = tRows.find((r) => r.mode_slug === "domination") ?? tRows[0];
  const tradeMinHoldSeconds = tRow?.min_hold_seconds ?? null;
  const recaptureWindowSeconds = tRow?.recapture_window_seconds ?? null;
  const recapturePoints = tRow?.recapture_same_player_points ?? null;

  // Streak definitions with a rule -> the engine's config list.
  const streakDefs: StreakDef[] = ((streakRows ?? []) as { id: string; name: string | null; streak_key: string | null; rule: unknown }[])
    .filter((s) => s.rule)
    .map((s) => ({ key: s.streak_key ?? s.id, name: s.name ?? "Streak", rule: s.rule as StreakRuleConfig }));

  const signups = ((signupRows ?? []) as unknown as Signup[]).filter((s) => s.status !== "cancelled");
  const payments: Record<string, ParticipantPayment> = {};
  for (const s of signups) {
    if (s.account_id) payments[s.account_id] = { intent: s.payment_intent, paid: Boolean(s.paid_at) };
  }
  const entries = (entryRows ?? []) as Entry[];
  const { data: drinkRows } = await supabase.from("drink_menu").select("id, name, price_eur").eq("is_active", true).order("sort_order");
  const drinks = (drinkRows ?? []) as { id: string; name: string; price_eur: number }[];
  const participants = (participantRows ?? []) as unknown as Participant[];

  // Current game-token balance per signed-up player (for the settlement Tokens column).
  const tokenBalances: Record<string, number> = {};
  const linkedAccountIds = [...new Set(participants.map((p) => p.account_id).filter((x): x is string => !!x))];
  if (linkedAccountIds.length) {
    const { data: balRows } = await supabase.rpc("admin_token_balances", { p_account_ids: linkedAccountIds });
    for (const b of (balRows ?? []) as { account_id: string; balance: number }[]) tokenBalances[b.account_id] = Number(b.balance);
  }
  const guns = orderMatchGuns(((gunRows ?? []) as { name: string }[]).map((g) => g.name).filter(Boolean));
  const isPlayed = match.status === "completed" || entries.length > 0;
  const showRoster = ["confirmed", "live", "completed"].includes(match.status ?? "") || match.is_private || participants.length > 0;

  // headband number -> a label (ops tag / name) so the ingest preview can show
  // who each headband is instead of the raw "Head NN".
  const headbandLabels: Record<number, string> = {};
  for (const p of participants) {
    const label = p.account?.ops_tag || p.account?.full_name || p.display_name;
    if (label) {
      for (const hb of [p.headset_label, ...(p.extra_headbands ?? [])]) {
        const n = hb ? parseInt(hb, 10) : NaN;
        if (!Number.isNaN(n)) headbandLabels[n] = label;
      }
    }
  }

  // Distinct headbands seen across all ingested rounds -> identity-resolution rows.
  const ingestedHeadbands = new Set<number>();
  for (const r of ingestRounds) {
    for (const pl of r.parsed.players) {
      if (pl.headband_no != null) ingestedHeadbands.add(pl.headband_no);
    }
  }
  const offlineTeamByHb: Record<number, string> = {};
  const offlineStatByHb: Record<number, string> = {};
  for (const pl of offlinePlayers) {
    const m = pl.headband.match(/\d+/);
    const n = m ? parseInt(m[0], 10) : NaN;
    if (Number.isNaN(n)) continue;
    ingestedHeadbands.add(n);
    offlineTeamByHb[n] = pl.team;
    const acc = pl.shots > 0 ? Math.round((pl.hits / pl.shots) * 100) : 0;
    offlineStatByHb[n] = pl.frags + "K · " + pl.deaths + "D · " + acc + "%";
  }
  const ingestByHeadband: Record<number, { stat: string | null; team: string | null }> = {};
  for (const n of ingestedHeadbands) ingestByHeadband[n] = { stat: offlineStatByHb[n] ?? null, team: offlineTeamByHb[n] ?? null };

  // ---- Lifecycle grouping -------------------------------------------------
  // The body is split into collapsed phase groups; the one matching the current
  // status is highlighted and lifted to the top (CSS order). Everything is
  // collapsed by default so a freshly-opened match reads clean.
  const phase: "pregame" | "live" | "completed" | null =
    match.status === "live"
      ? "live"
      : match.status === "completed"
        ? "completed"
        : ["tentative", "awaiting_confirm", "confirmed"].includes(match.status ?? "")
          ? "pregame"
          : null;
  const hasRoster = showRoster || Object.keys(ingestByHeadband).length > 0;
  // All lifecycle groups stay on the page through later stages (ordered below the
  // active one). The pre-game group still hides only when it would be truly empty
  // - no signups ever, no pending team balancer, no slot contention.
  const hasPregame =
    !isPlayed ||
    signups.length > 0 ||
    ((participants.length > 0 || signups.length > 0) && !match.xp_distributed_at) ||
    contenders.length > 0;
  const hasResults = ingestRounds.length > 0 || offlinePlayers.length > 0 || !!match.xp_distributed_at;

  return (
    <div>
      <RealtimeMatchRefresh matchId={match.id} />
      <div className="mb-6 flex items-center gap-3 text-xs">
        <Link href="/admin/matches" className="font-semibold uppercase tracking-[0.12em] text-text-muted hover:text-accent">
          ← Match Manager
        </Link>
      </div>

      <header className="mb-6 flex flex-wrap items-center gap-4 border-b border-border pb-6">
        <span className="font-mono text-sm text-text-muted">{match.match_code ?? "No ID yet"}</span>
        <EditableMatchTitle
          matchId={match.id}
          initialTitle={match.title}
          fallback={match.match_code || "Match"}
        />
        <MatchStatusBadge status={match.status} />
        {match.is_double_xp && (
          <span className="border border-amber-700 bg-amber-950/40 px-2 py-0.5 text-[0.6rem] font-bold uppercase tracking-[0.12em] text-amber-300">
            Double XP
          </span>
        )}
        {match.is_private && (
          <span className="border border-border-strong px-2 py-0.5 text-[0.6rem] font-bold uppercase tracking-[0.12em] text-text-muted">
            Private
          </span>
        )}
      </header>

      {/* Lifecycle actions — always visible */}
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <MatchAdminActions matchId={match.id} status={match.status} scheduledAt={match.scheduled_at} />
        <RescheduleMatchButton matchId={match.id} status={match.status} scheduledAt={match.scheduled_at} />
      </div>

      {/* Overview — at a glance, always visible */}
      <div className="mb-6 max-w-md">
        <PlayerBar reg={match.registered_count ?? 0} min={match.min_players ?? 10} max={match.max_players} status={match.status} />
      </div>

      <div className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="Date / time">{fmtDateTime(match.scheduled_at, match.played_on)}</Fact>
        <Fact label="Registered">
          {match.registered_count ?? 0}
          <span className="text-text-subtle"> / {match.min_players ?? 10} min{match.max_players ? ` · ${match.max_players} max` : ""}</span>
        </Fact>
        <Fact label="Paid">
          {match.paid_count ?? 0} paid
          <span className="text-text-subtle"> · {match.on_day_count ?? 0} on the day</span>
        </Fact>
        <Fact label="Price">
          {match.price_eur != null
            ? `€${Number(match.price_eur).toFixed(2)}${match.pricing_mode === "flat" ? " flat" : " / player"}`
            : "–"}
          {match.deposit_eur != null && (
            <span className="text-text-subtle"> · €{Number(match.deposit_eur).toFixed(2)} deposit</span>
          )}
        </Fact>
        <Fact label="Rounds">{match.round_count ?? "–"}</Fact>
        <Fact label="Source file">{match.source_file_type ? match.source_file_type.toUpperCase() : "–"}</Fact>
        <Fact label="XP">
          {match.xp_distributed_at ? <span className="text-accent">Distributed</span> : <span className="text-text-subtle">Pending</span>}
        </Fact>
        <Fact label="ELO">
          {match.results_stale_at ? (
            <span className="text-amber-300">Out of date</span>
          ) : match.elo_calculated_at ? (
            <span className="text-accent">Calculated</span>
          ) : (
            <span className="text-text-subtle">Pending</span>
          )}
        </Fact>
      </div>

      {/* ---- Lifecycle groups (active stage first & highlighted; all collapsed) ---- */}
      <div className="flex flex-col gap-4">
        {/* Booking & pre-game ------------------------------------------------ */}
        {hasPregame && (
          <LifecycleGroup
            title="Booking & pre-game"
            hint="Signups, teams & invite"
            active={phase === "pregame"}
            order={phase === "pregame" ? 0 : 2}
          >
            {/* Team balancer */}
            {(participants.length > 0 || signups.length > 0) && !match.xp_distributed_at && (
              <div className="flex flex-wrap items-center justify-between gap-3 border border-accent/40 bg-accent/5 px-4 py-3">
                <div>
                  <p className="text-sm font-semibold text-text">Team balancer</p>
                  <p className="text-xs text-text-subtle">Split the roster into two ELO-balanced teams, with fraggers and objective players spread evenly.</p>
                </div>
                <Link
                  href={`/admin/matches/${match.id}/teams`}
                  className="border border-accent bg-accent px-4 py-2 text-[0.65rem] font-bold uppercase tracking-[0.12em] text-bg transition-opacity hover:opacity-90"
                >
                  Create teams
                </Link>
              </div>
            )}

            {/* Invite link */}
            {!isPlayed && (
              <div>
                <p className="mb-2 text-[0.6rem] font-semibold uppercase tracking-[0.14em] text-text-muted">Invite link</p>
                <CopyInviteLink code={match.invite_code} />
                <p className="mt-1.5 text-[0.65rem] text-text-subtle">Share this so players can view the game and sign up.</p>
              </div>
            )}

            {/* Signups (booking side) — kept as the booking record after play too */}
            {(!isPlayed || signups.length > 0) && (
              <CollapsibleSection title="Signups" count={signups.length} defaultOpen={false}>
                {signups.length === 0 ? (
                  <p className="border border-dashed border-border px-4 py-10 text-center text-sm text-text-muted">
                    No signups yet. Players sign up from the games list on their account.
                  </p>
                ) : (
                  <div className="overflow-x-auto border border-border">
                    <table className="w-full min-w-[640px] text-left text-sm">
                      <thead>
                        <tr className="border-b border-border bg-bg-elevated text-[0.6rem] uppercase tracking-[0.14em] text-text-muted">
                          <th className="px-4 py-3 font-semibold">Player</th>
                          <th className="px-4 py-3 font-semibold">Phone</th>
                          <th className="px-4 py-3 font-semibold">Paying</th>
                          <th className="px-4 py-3 font-semibold">Gun</th>
                          <th className="px-4 py-3 font-semibold">Signed up</th>
                        </tr>
                      </thead>
                      <tbody>
                        {signups.map((s) => (
                          <tr key={s.id} className="border-b border-border last:border-0">
                            <td className="px-4 py-3 font-semibold text-text">
                              {s.account?.full_name ? <Sensitive>{s.account.full_name}</Sensitive> : (s.account?.ops_tag || "–")}
                              {s.account?.full_name && s.account?.ops_tag && (
                                <span className="ml-2 font-mono text-xs text-text-subtle">{s.account.ops_tag}</span>
                              )}
                            </td>
                            <td className="px-4 py-3 font-mono text-text-muted">{s.account?.phone_e164 ? <Sensitive>{s.account.phone_e164}</Sensitive> : "–"}</td>
                            <td className="px-4 py-3 text-text-muted">
                              {s.payment_intent === "on_day" ? "On the day" : s.payment_intent === "online" ? "Online" : "Not chosen"}
                            </td>
                            <td className="px-4 py-3 text-text-muted">
                              {s.booked_gun ? s.booked_gun : <span className="text-text-subtle">–</span>}
                            </td>
                            <td className="px-4 py-3 text-text-muted">{fmtDateTime(s.created_at, null)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CollapsibleSection>
            )}

            {/* Slot contention */}
            {contenders.length > 0 && (
              <div className="border border-amber-700 bg-amber-950/30 px-5 py-4">
                <p className="text-sm font-bold uppercase tracking-[0.1em] text-amber-300">
                  Slot contention · {contenders.length} overlapping game{contenders.length === 1 ? "" : "s"}
                </p>
                <p className="mt-1 text-xs text-text-muted">
                  {firstToQuorum
                    ? firstToQuorum.self
                      ? "This game reached quorum first – it's the one to keep."
                      : "Another overlapping game reached quorum first. Consider cancelling this one."
                    : "None have reached quorum yet. The first to hit its minimum is the one to keep."}
                </p>
                <ul className="mt-3 space-y-1.5">
                  {contenders.map((c) => (
                    <li key={c.id} className="flex flex-wrap items-center gap-3 text-xs">
                      <Link href={`/admin/matches/${c.id}`} className="font-semibold text-accent hover:text-accent-soft">
                        {c.title || c.match_code || "Match"}
                      </Link>
                      <span className="text-text-muted">{fmtDateTime(c.scheduled_at, null)}</span>
                      <MatchStatusBadge status={c.status} />
                      <span className="text-text-subtle">{c.registered_count ?? 0} registered</span>
                      {c.reached_quorum_at && (
                        <span className={firstToQuorum && firstToQuorum.id === c.id ? "font-bold text-amber-300" : "text-text-subtle"}>
                          quorum {fmtDateTime(c.reached_quorum_at, null)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </LifecycleGroup>
        )}

        {/* Match setup — type, capacity, pricing & location (always available) */}
        <LifecycleGroup title="Match setup" hint="Type, capacity, pricing & location" order={1}>
          <MatchSetupEditor
            matchId={match.id}
            isPrivate={!!match.is_private}
            isDoubleXp={!!match.is_double_xp}
            gameStyle={(match as { game_style: string | null }).game_style ?? null}
            minPlayers={match.min_players ?? null}
            maxPlayers={match.max_players ?? null}
            isBeginner={!!(match as { is_beginner: boolean | null }).is_beginner}
            beginnerMaxLevel={(match as { beginner_max_level: number | null }).beginner_max_level ?? null}
          />
          <MatchPricingEditor
            matchId={match.id}
            price={match.price_eur != null ? Number(match.price_eur) : null}
            pricingMode={match.pricing_mode ?? null}
            deposit={match.deposit_eur != null ? Number(match.deposit_eur) : null}
          />
          <MatchLocationEditor matchId={match.id} currentLocationId={(match as { location_id: string | null }).location_id} />
        </LifecycleGroup>

        {/* Live game -------------------------------------------------------- */}
        <LifecycleGroup
          title="Live game"
          hint="Headbands, live feed & game data"
          active={phase === "live"}
          order={phase === "live" ? 0 : 3}
        >
          {/* Join code */}
          {match.status === "live" && match.entry_code && (
            <div className="flex flex-wrap items-center gap-5 border border-accent bg-accent/10 px-5 py-4">
              <div>
                <p className="text-[0.6rem] font-semibold uppercase tracking-[0.14em] text-accent">Join code</p>
                <p className="font-mono text-4xl font-extrabold tracking-[0.3em] text-accent">{match.entry_code}</p>
              </div>
              <p className="max-w-xs text-xs text-text-muted">
                Read this out to players on site. They enter it under &quot;Join live game&quot; to be added
                to this match.
              </p>
            </div>
          )}

          {/* Scoring mode */}
          <div>
            <p className="mb-2 text-[0.6rem] font-semibold uppercase tracking-[0.14em] text-text-muted">Scoring mode</p>
            <div className="max-w-md">
              <MatchModeToggle matchId={match.id} mode={scoringMode} />
            </div>
            <p className="mt-2 text-[0.65rem] text-text-subtle">
              {isOfflineMatch
                ? "Offline: upload the .lwa below, enter round results, then publish - scored kill-only across every round."
                : "Online: ingest the per-round JSON as the game runs."}
            </p>
          </div>

          {/* Players & headbands */}
          {hasRoster && (
            <MatchParticipantsManager
              matchId={match.id}
              initial={participants}
              guns={guns}
              drinks={drinks}
              payments={payments}
              ingest={ingestByHeadband}
              published={!!match.xp_distributed_at}
              perPlayer={match.pricing_mode === "per_player"}
              priceEur={match.price_eur}
              tokenBalances={tokenBalances}
              only="headbands"
            />
          )}

          {/* Live feed */}
          <CollapsibleSection
            defaultOpen={false}
            title="Live feed"
            subtitle="Stream the game live to players' phones + a venue screen. Turn it on for public games; leave it off for private bookings (upload JSONs manually instead)."
          >
            {isOfflineMatch ? (
              <p className="border border-border bg-bg-elevated px-4 py-3 text-sm text-text-muted">
                The live feed isn&apos;t available for offline games. They&apos;re scored from a .lwa after the match, not streamed live. Switch this match to Online to use it.
              </p>
            ) : (
              <LiveFeedToggle matchId={match.id} enabled={!!match.live_feed_enabled} />
            )}
            {!isOfflineMatch && match.live_feed_enabled && (
              <div className="mt-5 space-y-5 border-t border-border pt-5">
                <div>
                  <Link href={`/admin/matches/${match.id}/live`} className="text-xs font-semibold uppercase tracking-[0.12em] text-accent hover:text-accent-soft">
                    Open global live view →
                  </Link>
                  <span className="ml-2 text-[0.65rem] text-text-subtle">Bases, global kill feed &amp; leaderboard — for a venue screen. Players get their own view in the portal.</span>
                </div>

                {/* Game-day checklist */}
                <details className="rounded border border-accent/40 bg-accent/5">
                  <summary className="cursor-pointer px-4 py-2.5 text-xs font-bold uppercase tracking-[0.12em] text-accent">Game-day checklist</summary>
                  <div className="border-t border-border p-4">
                    <ol className="ml-4 list-decimal space-y-1.5 text-[0.72rem] text-text-muted">
                      <li><strong className="text-text">Before:</strong> Live feed <strong>on</strong> (above) and headbands assigned to players (Identity resolution) so names show live.</li>
                      <li>On the tablet, start the <strong>watcher</strong> (run-live-lasertag-watcher.bat) and point it at the AlphaTag folder.</li>
                      <li>Set the match <strong>Live</strong> (Start match, above) — the watcher auto-attaches to it.</li>
                      <li>Open the <strong>global live view</strong> on the venue screen (link above). Players open <em>Game Portal → the live game</em> on their phones.</li>
                      <li>Play. Rounds stream automatically; the feed switches round as each new file starts.</li>
                      <li><strong className="text-text">After:</strong> stop the watcher, review any capture ambiguities (Game data), then <strong>Publish scores</strong> (2FA). Turn Live feed off if you like.</li>
                    </ol>
                    <p className="mt-2 text-[0.65rem] text-text-subtle">Tip: download the watcher from the live site (not localhost) so its URL + token are correct for the tablet.</p>
                  </div>
                </details>

                {/* Native background watcher — the robust path (keeps running when Chrome is minimised). */}
                {ingestToken && <NativeWatcherSetup token={ingestToken} />}

                {/* Browser watcher — quick test / no install; needs the tab open + in front. */}
                <details className="rounded border border-border bg-bg-elevated">
                  <summary className="cursor-pointer px-4 py-2.5 text-xs font-bold uppercase tracking-[0.12em] text-text-muted">
                    Quick test in the browser (no install)
                  </summary>
                  <div className="border-t border-border p-4">
                    <p className="mb-3 text-[0.65rem] text-text-subtle">
                      For a quick test only — this needs the tab left open <strong>and in front</strong> (a minimised tab stalls). Use the native watcher above for real games.
                    </p>
                    <LiveIngestWatcher matchId={match.id} isLive={match.status === "live"} />
                  </div>
                </details>
              </div>
            )}
          </CollapsibleSection>

          {/* Game data (round ingest preview) */}
          <CollapsibleSection
            defaultOpen={false}
            title="Game data"
            subtitle="Upload the round JSON file(s) to preview the extracted stats. Preview only for now; committing stats (XP / ELO) turns on once the parser is validated against a real game file."
          >
            <IngestPanel
              matchId={match.id}
              rounds={ingestRounds}
              headbandLabels={headbandLabels}
              formula={scoreFormula}
              voidSpawn={voidSpawn}
              streakDefs={streakDefs}
              tradeMinHoldSeconds={tradeMinHoldSeconds}
              spawnWindowSeconds={spawnWindowSeconds}
              recaptureWindowSeconds={recaptureWindowSeconds}
              recapturePoints={recapturePoints}
            />
          </CollapsibleSection>

          {/* Offline round results – marshal enters per-round winners */}
          {isOfflineMatch && (
            <CollapsibleSection
              defaultOpen={false}
              title="Offline rounds"
              subtitle="The offline file and its per-round winners. Offline files don't record the winner, so enter the winning team of each offline round (numbered after the online rounds). Save before publishing."
            >
              <OfflineRoundResults
                matchId={match.id}
                teamColours={offlineTeamColours}
                initial={offlineRoundResults}
                initialTeams={offlineRoundTeams}
                startRound={ingestRounds.length + 1}
                offlineFile={offlineFile}
              />
            </CollapsibleSection>
          )}
        </LifecycleGroup>

        {/* After the game --------------------------------------------------- */}
        <LifecycleGroup
          title="After the game"
          hint="Payments, results & photos"
          active={phase === "completed"}
          order={phase === "completed" ? 0 : 4}
        >
          {/* Players & payments */}
          {showRoster && (
            <MatchParticipantsManager
              matchId={match.id}
              initial={participants}
              guns={guns}
              drinks={drinks}
              payments={payments}
              ingest={ingestByHeadband}
              published={!!match.xp_distributed_at}
              perPlayer={match.pricing_mode === "per_player"}
              priceEur={match.price_eur}
              tokenBalances={tokenBalances}
              only="payments"
            />
          )}

          {/* Results: publish / re-publish + recompute, with a stale flag */}
          {hasResults && (
            <MatchResultsBox matchId={match.id} published={!!match.xp_distributed_at} stale={!!match.results_stale_at} />
          )}

          {/* Squad / ladder result recording */}
          {squadPair?.home && squadPair.away && (
            <div className="space-y-4">
              <MatchSquadColours
                matchId={match.id}
                homeName={squadPair.home.name}
                awayName={squadPair.away.name}
                colours={teamColours}
                initialHomeColour={match.home_squad_colour}
                initialAwayColour={match.away_squad_colour}
              />
              {isLadderMatch && (
                <LadderResultActions
                  matchId={match.id}
                  homeSquadId={squadPair.home.id}
                  homeName={squadPair.home.name}
                  homeColour={match.home_squad_colour}
                  awaySquadId={squadPair.away.id}
                  awayName={squadPair.away.name}
                  awayColour={match.away_squad_colour}
                  winnerSquadId={match.winner_squad_id}
                />
              )}
            </div>
          )}

          {/* Player entries (played side) */}
          {isPlayed && (
            <CollapsibleSection title="Player entries" count={entries.length} defaultOpen={false}>
              {entries.length === 0 ? (
                <p className="border border-dashed border-border px-4 py-10 text-center text-sm text-text-muted">
                  No entries yet. Players joining a live match or a JSON/CSV import will populate this.
                </p>
              ) : (
                <div className="overflow-x-auto border border-border">
                  <table className="w-full min-w-[820px] text-left text-sm">
                    <thead>
                      <tr className="border-b border-border bg-bg-elevated text-[0.6rem] uppercase tracking-[0.14em] text-text-muted">
                        <th className="px-4 py-3 font-semibold">Player</th>
                        <th className="px-4 py-3 font-semibold">Headband</th>
                        <th className="px-4 py-3 font-semibold">Team</th>
                        <th className="px-4 py-3 font-semibold">Gun</th>
                        <th className="px-4 py-3 text-right font-semibold">Score</th>
                        <th className="px-4 py-3 text-right font-semibold">K</th>
                        <th className="px-4 py-3 text-right font-semibold">D</th>
                        <th className="px-4 py-3 text-right font-semibold">K/D</th>
                        <th className="px-4 py-3 text-right font-semibold">Acc</th>
                        <th className="px-4 py-3 text-right font-semibold">XP</th>
                        <th className="px-4 py-3 text-center font-semibold">Linked</th>
                      </tr>
                    </thead>
                    <tbody>
                      {entries.map((e) => (
                        <tr key={e.id} className="border-b border-border last:border-0 hover:bg-bg-elevated/50">
                          <td className="px-4 py-3">
                            <span className="font-semibold text-text">{e.nickname ?? "–"}</span>
                            {e.match_result_void ? <span className="ml-2 text-[0.6rem] font-bold uppercase text-text-muted" title="Joined after the match was decided: no win or loss">No result</span> : e.was_winner && <span className="ml-2 text-[0.6rem] font-bold uppercase text-accent">Win</span>}
                          </td>
                          <td className="px-4 py-3 font-mono text-text-muted">{e.headset_label ?? "–"}</td>
                          <td className="px-4 py-3 text-text-muted">{e.team_colour ?? "–"}</td>
                          <td className="px-4 py-3 text-text-muted">{e.gun_used ?? "–"}</td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums text-text">{e.score ?? "–"}</td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums text-text-muted">{e.frags ?? "–"}</td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums text-text-muted">{e.deaths ?? "–"}</td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums text-text-muted">
                            {e.kd === null || e.kd === undefined ? "–" : e.kd.toFixed(2)}
                          </td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums text-text-muted">
                            {e.accuracy === null || e.accuracy === undefined ? "–" : `${Math.round(e.accuracy * 100)}%`}
                          </td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums text-text-muted">{e.xp_total ?? "–"}</td>
                          <td className="px-4 py-3 text-center">
                            {e.account_id ? (
                              <span className="text-accent" title="Linked to an account">●</span>
                            ) : (
                              <span className="text-text-subtle/50" title="Unresolved (no linked account)">○</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CollapsibleSection>
          )}

          {/* Match photos */}
          <CollapsibleSection
            defaultOpen={false}
            title="Photos"
            count={matchPhotos.length}
            subtitle="Upload photos from this match. They appear in the match report's Images section and in the public gallery. Players can tag themselves from the report."
          >
            <MatchPhotosManager
              matchId={match.id}
              notifiedAt={photosNotifiedAt}
              initial={matchPhotos.map((p) => ({ id: p.id, url: p.url, caption: p.caption, width: p.width, height: p.height, featuredHome: p.featuredHome, taggedOps: p.taggedOps }))}
            />
          </CollapsibleSection>
        </LifecycleGroup>
      </div>
    </div>
  );
}
