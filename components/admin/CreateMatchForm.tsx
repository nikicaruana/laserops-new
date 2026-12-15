"use client";

/**
 * components/admin/CreateMatchForm.tsx
 * --------------------------------------------------------------------
 * Admin match creator. A type dropdown + a Double XP toggle drive everything:
 *   open match      -> public, tentative (awaiting signups)
 *   private booking -> not public, created already confirmed
 *   Double XP is a separate toggle, so ANY game (open or private) can double XP.
 * Setup order: type -> date (calendar) -> start time (30-min dropdown,
 * 08:00-21:00) -> end time (auto +3h, editable) -> title (auto from those,
 * editable). Inserts a matches row; match_code + created_by come from a DB
 * trigger. Only the start (scheduled_at) is stored; end time feeds the title.
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { createClient } from "@/lib/supabase/client";

type MatchType = "open" | "private";

const TYPE_META: Record<MatchType, { label: string; title: string; hint: string }> = {
  open: {
    label: "Open match",
    title: "LaserOps Open Match",
    hint: "Public. Players sign up; confirms for your sign-off once it hits the minimum.",
  },
  private: {
    label: "Private booking",
    title: "Private Booking",
    hint: "Not shown on the public games list. Created already confirmed (a direct booking).",
  },
};

const input =
  "h-11 w-full rounded-none border border-border-strong bg-bg px-3 text-sm text-text placeholder:text-text-subtle focus:border-accent focus:outline-none";
const lbl = "mb-1.5 block text-[0.65rem] font-semibold uppercase tracking-[0.12em] text-text-muted";
const numOrNull = (v: string) => (v.trim() === "" ? null : Number(v));

const fmtMins = (mins: number) => {
  const h = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};
// Start: 08:00 -> 21:00. End: 08:30 -> 24:00 (shown as 00:00) so 21:00 + 3h works.
const START_OPTIONS = Array.from({ length: (1260 - 480) / 30 + 1 }, (_, i) => fmtMins(480 + i * 30));
const END_OPTIONS = Array.from({ length: (1440 - 510) / 30 + 1 }, (_, i) => fmtMins(510 + i * 30));
const addHours = (hhmm: string, hrs: number) => {
  const [h, m] = hhmm.split(":").map(Number);
  return fmtMins((h * 60 + m + hrs * 60) % 1440);
};

export function CreateMatchForm() {
  const router = useRouter();
  const [matchType, setMatchType] = useState<MatchType>("open");
  const [doubleXp, setDoubleXp] = useState(false);
  const [date, setDate] = useState("");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [endDirty, setEndDirty] = useState(false);
  const [title, setTitle] = useState("");
  const [titleDirty, setTitleDirty] = useState(false);
  const [minPlayers, setMinPlayers] = useState("10");
  const [maxPlayers, setMaxPlayers] = useState("");
  const [priceEur, setPriceEur] = useState("");
  const [pricingMode, setPricingMode] = useState<"per_player" | "flat">("per_player");
  const [isBeginner, setIsBeginner] = useState(false);
  const [beginnerMaxLevel, setBeginnerMaxLevel] = useState("");
  const [depositEur, setDepositEur] = useState("");
  const [locations, setLocations] = useState<{ id: string; name: string; is_default: boolean }[]>([]);
  const [locationId, setLocationId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isPrivate = matchType === "private";
  // Only private bookings can be a flat lump sum; everything else is per player.
  const effectiveMode = isPrivate ? pricingMode : "per_player";
  // Open games must carry a per-player price; private bookings are quoted, so optional.
  const priceRequired = !isPrivate;
  const priceLabel = effectiveMode === "flat" ? "Flat rate (EUR)" : priceRequired ? "Price per player (EUR)" : "Price per player (EUR, optional)";

  // Title is a fixed label per type (the date/time show in the subtext), until
  // the admin edits it.
  useEffect(() => {
    if (titleDirty) return;
    setTitle(doubleXp && matchType === "open" ? "LaserOps Double XP Event" : TYPE_META[matchType].title);
  }, [matchType, doubleXp, titleDirty]);

  // Default the price to the operator's normal per-player price (admin Pricing
  // & Sessions). Runs once on mount, before any admin edit.
  useEffect(() => {
    const supabase = createClient();
    supabase.from("pricing_config").select("default_price_eur").eq("id", 1).maybeSingle().then(({ data }) => {
      if (data?.default_price_eur != null) setPriceEur(String(Number(data.default_price_eur)));
    });
  }, []);

  useEffect(() => {
    const supabase = createClient();
    supabase.from("locations").select("id, name, is_default").order("sort_order").then(({ data }) => {
      const list = (data ?? []) as { id: string; name: string; is_default: boolean }[];
      setLocations(list);
      const def = list.find((l) => l.is_default) ?? list[0];
      if (def) setLocationId((cur) => cur || def.id);
    });
  }, []);

  function onStart(v: string) {
    setStartTime(v);
    if (!endDirty && v) setEndTime(addHours(v, 3));
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!date || !startTime) {
      setError("Pick a date and start time.");
      return;
    }
    const when = new Date(`${date}T${startTime}:00`);
    if (Number.isNaN(when.getTime())) {
      setError("That date/time isn't valid.");
      return;
    }
    if (priceRequired && !(Number(priceEur) > 0)) {
      setError("Set a price per player - open games must have a price.");
      return;
    }
    if (!isPrivate && isBeginner && !(Number(beginnerMaxLevel) > 0)) {
      setError("Set a max level for the beginners game.");
      return;
    }
    setSaving(true);
    const supabase = createClient();
    const { data, error: err } = await supabase
      .from("matches")
      .insert({
        title: title.trim() || null,
        scheduled_at: when.toISOString(),
        status: isPrivate ? "confirmed" : "tentative",
        min_players: Number(minPlayers) || (isPrivate ? 0 : 10),
        max_players: numOrNull(maxPlayers),
        price_eur: numOrNull(priceEur),
        pricing_mode: effectiveMode,
        deposit_eur: isPrivate ? numOrNull(depositEur) : null,
        is_double_xp: doubleXp,
        is_private: isPrivate,
        is_beginner: !isPrivate && isBeginner,
        beginner_max_level: !isPrivate && isBeginner ? (Number(beginnerMaxLevel) || null) : null,
        location_id: locationId || null,
      })
      .select("id")
      .single();
    if (err || !data) {
      setSaving(false);
      setError(err?.message || "Couldn't create the match.");
      return;
    }
    // Private bookings are created already "confirmed", so they skip the /confirm
    // route that emails the .ics calendar invites. Fire them here so the business
    // (and any registered players) get a calendar event. Best-effort - the booking
    // is confirmed regardless.
    if (isPrivate) {
      try {
        await fetch(`/api/matches/${data.id}/send-invites`, { method: "POST" });
      } catch {
        // ignore - the booking is still created and confirmed
      }
    }
    setSaving(false);
    router.push(`/admin/matches/${data.id}`);
  }

  return (
    <form onSubmit={onSubmit} className="max-w-2xl space-y-5">
      <fieldset className="border border-border bg-bg-elevated px-5 py-5">
        <legend className="px-2 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-accent">
          Match type
        </legend>
        <select
          className={input}
          value={matchType}
          onChange={(e) => setMatchType(e.target.value as MatchType)}
        >
          {(Object.keys(TYPE_META) as MatchType[]).map((t) => (
            <option key={t} value={t}>{TYPE_META[t].label}</option>
          ))}
        </select>
        <p className="mt-1.5 text-[0.65rem] text-text-subtle">{TYPE_META[matchType].hint}</p>
      </fieldset>

      <fieldset className="border border-border bg-bg-elevated px-5 py-5">
        <legend className="px-2 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-accent">
          When
        </legend>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="sm:col-span-3">
            <label className={lbl}>Date</label>
            <input
              type="date"
              className={`${input} [color-scheme:dark]`}
              value={date}
              onChange={(e) => setDate(e.target.value)}
              onClick={(e) => e.currentTarget.showPicker?.()}
            />
          </div>
          <div>
            <label className={lbl}>Start time</label>
            <select className={input} value={startTime} onChange={(e) => onStart(e.target.value)}>
              <option value="">Select…</option>
              {START_OPTIONS.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={lbl}>End time</label>
            <select
              className={input}
              value={endTime}
              onChange={(e) => {
                setEndTime(e.target.value);
                setEndDirty(true);
              }}
            >
              <option value="">Select…</option>
              {END_OPTIONS.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
            <p className="mt-1 text-[0.65rem] text-text-subtle">Defaults to 3 hours after the start.</p>
          </div>
        </div>
      </fieldset>

      <fieldset className="border border-border bg-bg-elevated px-5 py-5">
        <legend className="px-2 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-accent">
          Where
        </legend>
        <label className={lbl}>Location</label>
        <select className={input} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
          {locations.length === 0 && <option value="">No locations set up</option>}
          {locations.map((l) => (
            <option key={l.id} value={l.id}>{l.name}{l.is_default ? " (default)" : ""}</option>
          ))}
        </select>
        <p className="mt-1.5 text-[0.65rem] text-text-subtle">Sets the parking + playing map links sent in reminders and calendar invites. Manage at Admin &rarr; Locations.</p>
      </fieldset>

      <fieldset className="border border-border bg-bg-elevated px-5 py-5">
        <legend className="px-2 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-accent">
          Details
        </legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <div className="mb-1.5 flex items-center justify-between">
              <label className={`${lbl} mb-0`}>Title</label>
              {titleDirty && (
                <button
                  type="button"
                  onClick={() => setTitleDirty(false)}
                  className="text-[0.6rem] font-semibold uppercase tracking-[0.1em] text-text-subtle hover:text-accent"
                >
                  Reset to auto
                </button>
              )}
            </div>
            <input
              className={input}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setTitleDirty(true);
              }}
              placeholder="Fills in from the type, date and times above"
            />
          </div>
          <div>
            <label className={lbl}>{isPrivate ? "Expected players" : "Min players (quorum)"}</label>
            <input type="number" min="0" className={input} value={minPlayers} onChange={(e) => setMinPlayers(e.target.value)} onFocus={(e) => e.target.select()} />
            {!isPrivate && (
              <p className="mt-1 text-[0.65rem] text-text-subtle">Confirms for admin sign-off once this many sign up.</p>
            )}
          </div>
          <div>
            <label className={lbl}>Max players (optional)</label>
            <input type="number" min="1" className={input} value={maxPlayers} onChange={(e) => setMaxPlayers(e.target.value)} onFocus={(e) => e.target.select()} placeholder="No cap" />
          </div>

          <div className="sm:col-span-2 border-t border-border pt-4">
            <label className="flex cursor-pointer items-center gap-2.5">
              <input type="checkbox" checked={doubleXp} onChange={(e) => setDoubleXp(e.target.checked)} className="h-4 w-4 accent-[color:var(--color-accent)]" />
              <span className="text-sm font-semibold text-text">Double XP event</span>
            </label>
            <p className="mt-1 text-[0.65rem] text-text-subtle">All XP earned in this game is doubled. Works for open or private games.</p>
          </div>

          {!isPrivate && (
            <div className="sm:col-span-2 border-t border-border pt-4">
              <label className="flex cursor-pointer items-center gap-2.5">
                <input type="checkbox" checked={isBeginner} onChange={(e) => setIsBeginner(e.target.checked)} className="h-4 w-4 accent-[color:var(--color-accent)]" />
                <span className="text-sm font-semibold text-text">Beginners only game</span>
              </label>
              <p className="mt-1 text-[0.65rem] text-text-subtle">Caps the game to players at or below a level. Shown clearly to players browsing; higher-level players can&apos;t sign up.</p>
              {isBeginner && (
                <div className="mt-3 max-w-[14rem]">
                  <label className={lbl}>Max level</label>
                  <input type="number" min="1" className={input} value={beginnerMaxLevel} onChange={(e) => setBeginnerMaxLevel(e.target.value)} onFocus={(e) => e.target.select()} placeholder="e.g. 10" />
                </div>
              )}
            </div>
          )}

          {isPrivate && (
            <div>
              <label className={lbl}>Pricing</label>
              <select className={input} value={pricingMode} onChange={(e) => setPricingMode(e.target.value as "per_player" | "flat")}>
                <option value="per_player">Per player</option>
                <option value="flat">Flat rate (lump sum)</option>
              </select>
            </div>
          )}
          <div>
            <label className={lbl}>{priceLabel}</label>
            <input type="number" step="0.01" min="0" className={input} value={priceEur} onChange={(e) => setPriceEur(e.target.value)} onFocus={(e) => e.target.select()} placeholder={effectiveMode === "flat" ? "e.g. 300" : "e.g. 15"} />
          </div>
          {isPrivate && (
            <div>
              <label className={lbl}>Deposit (EUR, optional)</label>
              <input type="number" step="0.01" min="0" className={input} value={depositEur} onChange={(e) => setDepositEur(e.target.value)} onFocus={(e) => e.target.select()} placeholder="e.g. 50" />
              <p className="mt-1 text-[0.65rem] text-text-subtle">A deposit payment link can be generated later.</p>
            </div>
          )}
        </div>
      </fieldset>

      {error && (
        <p className="border border-red-800 bg-red-950/40 px-4 py-3 text-sm text-red-400">{error}</p>
      )}

      <Button type="submit" size="md" disabled={saving}>
        {saving ? "Creating…" : "Create match"}
      </Button>
    </form>
  );
}
