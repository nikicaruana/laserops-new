"use client";

/**
 * components/admin/ChallengeEditor.tsx
 * --------------------------------------------------------------------
 * Create/edit a challenge (challenges table) within a season. source_mode +
 * metric define how players are ranked; the standings engine recomputes from
 * these on refresh. Writes via the admin session (admin-write RLS).
 */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { createClient } from "@/lib/supabase/client";

export type ChallengeRecord = {
  id: string;
  season_number: number | null;
  challenge_number: number | null;
  challenge_name: string | null;
  description: string | null;
  prize: string | null;
  priority: number | null;
  source_mode: string | null;
  metric: string | null;
  tiebreak_1: string | null;
  tiebreak_2: string | null;
  top_n: number | null;
  prize_cutoff: number | null;
  threshold: number | null;
  /** bounty_kills only: points per kill by victim stars ("0" = unranked). */
  rating_points: Record<string, number> | null;
};

const input =
  "h-11 w-full rounded-none border border-border-strong bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none";
const lbl = "mb-1.5 block text-[0.65rem] font-semibold uppercase tracking-[0.12em] text-text-muted";

const SOURCE_MODES: { value: string; label: string; hint: string }[] = [
  { value: "period_summed", label: "Summed over season", hint: "Sum the metric across the season (e.g. total XP, total round wins)." },
  { value: "period_max", label: "Best month", hint: "Highest single-month total of the metric." },
  { value: "match_top", label: "Best match", hint: "Best single-match value of the metric. Ties go to the higher K/D in that match." },
  { value: "gun_threshold_count", label: "Guns over threshold", hint: "How many guns reach the kill threshold over the season." },
  { value: "bounty_kills", label: "Bounty kills", hint: "Each kill pays points by the victim's star rating going into that game. Online rounds only." },
];

// Every metric here is computed by challenge_metric_value() in the database.
// Adding one means adding it in both places, or it scores 0.
const PER_MATCH_METRICS = [
  { value: "XP_Total", label: "XP" },
  { value: "Total_Points", label: "Points (match score)" },
  { value: "Total_Kills", label: "Kills" },
  { value: "Total_Damage", label: "Damage" },
  { value: "Rounds_Won", label: "Rounds won" },
  { value: "Captures", label: "Captures (online rounds only)" },
  { value: "Capture_Time", label: "Capture time (online rounds only)" },
];
const PERIOD_METRICS = [
  ...PER_MATCH_METRICS,
  { value: "Matches_Won", label: "Matches won" },
  { value: "Games_Played", label: "Games played" },
];

const METRICS_BY_MODE: Record<string, { value: string; label: string }[]> = {
  period_summed: PERIOD_METRICS,
  period_max: PERIOD_METRICS,
  // PlayerFragsCount is the original key for single-match kills (Season 1).
  match_top: PER_MATCH_METRICS.map((m) => (m.value === "Total_Kills" ? { ...m, value: "PlayerFragsCount" } : m)),
  gun_threshold_count: [{ value: "PlayerFragsCount", label: "Kills" }],
  bounty_kills: [{ value: "Bounty_Points", label: "Bounty points" }],
};

// Tiebreaks handled by refresh_season_challenge_standings() in the database.
// Adding one means adding it in both places, or it is ignored. `metrics` are the
// ranking metrics it would only repeat, so it is hidden for those.
const TIEBREAKS: { value: string; label: string; metrics?: string[]; seasonOnly?: boolean }[] = [
  { value: "kd_ratio_descending", label: "Higher K/D" },
  { value: "round_win_rate_descending", label: "Higher round win rate" },
  { value: "total_points_descending", label: "More points (match score)", metrics: ["Total_Points"] },
  { value: "total_kills_descending", label: "More kills", metrics: ["Total_Kills", "PlayerFragsCount"] },
  { value: "total_damage_descending", label: "More damage", metrics: ["Total_Damage"] },
  { value: "xp_descending", label: "More XP", metrics: ["XP_Total"] },
  { value: "rounds_won_descending", label: "More rounds won", metrics: ["Rounds_Won"] },
  { value: "matches_won_descending", label: "More matches won", metrics: ["Matches_Won"], seasonOnly: true },
  { value: "captures_descending", label: "More captures (online only)", metrics: ["Captures"] },
  { value: "capture_time_descending", label: "More capture time (online only)", metrics: ["Capture_Time"] },
  { value: "deaths_ascending", label: "Fewer deaths" },
  { value: "games_played_ascending", label: "Fewer games played", metrics: ["Games_Played"], seasonOnly: true },
];

/** What settles a tie when no tiebreak is picked. */
const DEFAULT_TIEBREAK: Record<string, string> = {
  match_top: "Automatic: higher K/D in that match",
  period_max: "Automatic: higher season total",
  bounty_kills: "Automatic: higher average points per kill",
};

function tiebreaksFor(mode: string, metric: string | null) {
  return TIEBREAKS.filter((t) => {
    if (mode === "match_top" && t.seasonOnly) return false;
    // Repeats the metric itself only when the metric is a season total or a
    // single match; for best month, guns and bounty the season total still helps.
    const repeats = (mode === "period_summed" || mode === "match_top") && t.metrics?.includes(metric ?? "");
    return !repeats;
  });
}

const BOUNTY_TIERS: { stars: string; label: string; points: number }[] = [
  { stars: "0", label: "Unranked", points: 1 },
  { stars: "2", label: "2 star", points: 2 },
  { stars: "3", label: "3 star", points: 3 },
  { stars: "4", label: "4 star", points: 4 },
  { stars: "5", label: "5 star", points: 5 },
];
const DEFAULT_RATING_POINTS = Object.fromEntries(BOUNTY_TIERS.map((t) => [t.stars, t.points]));

export function ChallengeEditor({
  challenge,
  mode = "edit",
}: {
  challenge: ChallengeRecord;
  mode?: "edit" | "create";
}) {
  const router = useRouter();
  const isCreate = mode === "create";
  const [f, setF] = useState<ChallengeRecord>(challenge);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  function set<K extends keyof ChallengeRecord>(k: K, v: ChallengeRecord[K]) {
    setF((p) => ({ ...p, [k]: v }));
    setSaved(false);
  }
  const num = (v: string): number | null => (v.trim() === "" ? null : Number(v));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    if (f.season_number === null) return setError("Season number is required.");
    if (f.challenge_number === null) return setError("Challenge number is required.");
    if (!f.metric) return setError("Pick a metric.");
    const isBounty = f.source_mode === "bounty_kills";
    const ratingPoints = { ...DEFAULT_RATING_POINTS, ...(f.rating_points ?? {}) };
    if (isBounty && Object.values(ratingPoints).some((v) => !Number.isFinite(v) || v < 0))
      return setError("Bounty points must be zero or more.");
    setSaving(true);
    const supabase = createClient();
    const payload = {
      season_number: f.season_number,
      challenge_number: f.challenge_number,
      challenge_name: f.challenge_name,
      description: f.description,
      prize: f.prize,
      priority: f.priority ?? 999,
      source_mode: f.source_mode || "period_summed",
      metric: f.metric,
      tiebreak_1: f.tiebreak_1,
      tiebreak_2: f.tiebreak_2,
      top_n: f.top_n ?? 50,
      prize_cutoff: f.prize_cutoff ?? 2,
      threshold: f.threshold,
      rating_points: isBounty ? ratingPoints : null,
    };
    if (isCreate) {
      const { data, error: err } = await supabase.from("challenges").insert(payload).select("id").single();
      setSaving(false);
      if (err || !data) return setError(err?.message || "Couldn't create challenge.");
      router.push(`/admin/challenges/${data.id}`);
      return;
    }
    const { error: err } = await supabase.from("challenges").update(payload).eq("id", challenge.id);
    setSaving(false);
    if (err) return setError(err.message || "Couldn't save.");
    setSaved(true);
    router.refresh();
  }

  const rankMode = f.source_mode ?? "period_summed";
  const metricOptions = METRICS_BY_MODE[rankMode] ?? [];
  // Keep showing an older saved value the engine no longer offers.
  const legacyMetric = f.metric && !metricOptions.some((m) => m.value === f.metric) ? f.metric : null;

  // Drop a picked tiebreak that no longer applies to the new mode or metric.
  function withRanking(p: ChallengeRecord, mode: string, metric: string | null): ChallengeRecord {
    const allowed = new Set(tiebreaksFor(mode, metric).map((t) => t.value));
    const keep = (v: string | null) => (v && allowed.has(v) ? v : "");
    return { ...p, source_mode: mode, metric, tiebreak_1: keep(p.tiebreak_1), tiebreak_2: keep(p.tiebreak_2) };
  }

  function changeMode(next: string) {
    const options = METRICS_BY_MODE[next] ?? [];
    setF((p) => withRanking(p, next, options.some((m) => m.value === p.metric) ? p.metric : options.length === 1 ? options[0].value : ""));
    setSaved(false);
  }

  function changeMetric(next: string) {
    setF((p) => withRanking(p, p.source_mode ?? "period_summed", next));
    setSaved(false);
  }

  const tiebreakOptions = tiebreaksFor(rankMode, f.metric);
  // Keep showing an older saved value that is no longer offered.
  const legacyTiebreak = (v: string | null) => (v && !tiebreakOptions.some((t) => t.value === v) ? v : null);

  const modeHint = SOURCE_MODES.find((m) => m.value === (f.source_mode ?? "period_summed"))?.hint;

  return (
    <form onSubmit={save} className="max-w-2xl space-y-5">
      <fieldset className="border border-border bg-bg-elevated px-5 py-5">
        <legend className="px-2 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-accent">
          Challenge
        </legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={lbl}>Season number</label>
            <input type="number" className={input} value={f.season_number ?? ""} onChange={(e) => set("season_number", num(e.target.value))} />
          </div>
          <div>
            <label className={lbl}>Challenge number</label>
            <input type="number" className={input} value={f.challenge_number ?? ""} onChange={(e) => set("challenge_number", num(e.target.value))} />
          </div>
          <div className="sm:col-span-2">
            <label className={lbl}>Name</label>
            <input className={input} value={f.challenge_name ?? ""} onChange={(e) => set("challenge_name", e.target.value)} placeholder="e.g. XP" />
          </div>
          <div className="sm:col-span-2">
            <label className={lbl}>Description</label>
            <input className={input} value={f.description ?? ""} onChange={(e) => set("description", e.target.value)} placeholder="Shown to players, e.g. The 2 players with the most XP." />
          </div>
          <div className="sm:col-span-2">
            <label className={lbl}>Prize</label>
            <input className={input} value={f.prize ?? ""} onChange={(e) => set("prize", e.target.value)} placeholder="e.g. 1 free open game + merch" />
          </div>
        </div>
      </fieldset>

      <fieldset className="border border-border bg-bg-elevated px-5 py-5">
        <legend className="px-2 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-accent">
          Ranking
        </legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={lbl}>How players are ranked</label>
            <select className={input} value={f.source_mode ?? "period_summed"} onChange={(e) => changeMode(e.target.value)}>
              {SOURCE_MODES.map((m) => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
            {modeHint && <p className="mt-1 text-[0.65rem] text-text-subtle">{modeHint}</p>}
          </div>
          <div>
            <label className={lbl}>Metric</label>
            <select className={input} value={f.metric ?? ""} onChange={(e) => changeMetric(e.target.value)}>
              <option value="">Pick a metric</option>
              {metricOptions.map((m) => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
              {legacyMetric && <option value={legacyMetric}>{legacyMetric} (not supported)</option>}
            </select>
          </div>
          <div>
            <label className={lbl}>Priority</label>
            <input type="number" className={input} value={f.priority ?? ""} onChange={(e) => set("priority", num(e.target.value))} />
          </div>
          <div>
            <label className={lbl}>Threshold <span className="text-text-subtle">(guns-over-threshold only)</span></label>
            <input type="number" className={input} value={f.threshold ?? ""} onChange={(e) => set("threshold", num(e.target.value))} />
          </div>
          <div>
            <label className={lbl}>Prize cutoff (top N win)</label>
            <input type="number" className={input} value={f.prize_cutoff ?? ""} onChange={(e) => set("prize_cutoff", num(e.target.value))} />
          </div>
          <div>
            <label className={lbl}>Show top N</label>
            <input type="number" className={input} value={f.top_n ?? ""} onChange={(e) => set("top_n", num(e.target.value))} />
          </div>
          <div>
            <label className={lbl}>Tiebreak 1</label>
            <select className={input} value={f.tiebreak_1 ?? ""} onChange={(e) => {
                const v = e.target.value;
                setF((p) => ({ ...p, tiebreak_1: v, tiebreak_2: v === "" || p.tiebreak_2 === v ? "" : p.tiebreak_2 }));
                setSaved(false);
              }}>
              <option value="">{DEFAULT_TIEBREAK[rankMode] ?? "None"}</option>
              {tiebreakOptions.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
              {legacyTiebreak(f.tiebreak_1) && <option value={f.tiebreak_1 ?? ""}>{f.tiebreak_1} (not supported)</option>}
            </select>
            <p className="mt-1 text-[0.65rem] text-text-subtle">
              Used when players are level. {rankMode === "match_top" ? "Counts that match only." : "Counts the whole season."}
            </p>
          </div>
          <div>
            <label className={lbl}>Tiebreak 2</label>
            <select className={input} disabled={!f.tiebreak_1} value={f.tiebreak_2 ?? ""} onChange={(e) => set("tiebreak_2", e.target.value)}>
              <option value="">{DEFAULT_TIEBREAK[rankMode] ?? "None"}</option>
              {tiebreakOptions.filter((t) => t.value !== f.tiebreak_1).map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
              {legacyTiebreak(f.tiebreak_2) && <option value={f.tiebreak_2 ?? ""}>{f.tiebreak_2} (not supported)</option>}
            </select>
            <p className="mt-1 text-[0.65rem] text-text-subtle">Only used if players are still level after tiebreak 1.</p>
          </div>
        </div>
      </fieldset>

      {rankMode === "bounty_kills" && (
        <fieldset className="border border-border bg-bg-elevated px-5 py-5">
          <legend className="px-2 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-accent">
            Points per kill
          </legend>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
            {BOUNTY_TIERS.map((t) => (
              <div key={t.stars}>
                <label className={lbl}>{t.label}</label>
                <input
                  type="number"
                  min={0}
                  className={input}
                  value={f.rating_points?.[t.stars] ?? t.points}
                  onChange={(e) => set("rating_points", { ...DEFAULT_RATING_POINTS, ...(f.rating_points ?? {}), [t.stars]: Number(e.target.value) })}
                />
              </div>
            ))}
          </div>
          <p className="mt-3 text-[0.65rem] text-text-subtle">
            Ratings are frozen per game when it goes live. Changing these points re-scores the whole season.
          </p>
        </fieldset>
      )}

      {error && <p className="border border-red-800 bg-red-950/40 px-4 py-3 text-sm text-red-400">{error}</p>}
      {saved && <p className="border border-accent bg-bg px-4 py-3 text-sm text-accent">Saved.</p>}

      <Button type="submit" size="md" disabled={saving}>
        {saving ? (isCreate ? "Creating…" : "Saving…") : isCreate ? "Create challenge" : "Save challenge"}
      </Button>
    </form>
  );
}
