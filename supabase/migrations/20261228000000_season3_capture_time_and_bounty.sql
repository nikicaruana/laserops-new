-- =============================================================================
-- Season 3 challenges: Capture Time + Bounty Hunter
-- =============================================================================
-- 1. Capture_Time metric (period_summed): total hold seconds over the season.
-- 2. bounty_kills source mode: every kill pays points by the victim's star
--    rating GOING INTO that game (unrated 1, then 2/3/4/5 by default; editable
--    per challenge in challenges.rating_points).
-- 3. match_rating_snapshots freezes every player's stars per match, so later
--    rating changes never move past bounty points.
-- 4. Season 3 start date typo (2026-01-01 -> 2027-01-01).
-- =============================================================================

alter table public.challenges drop constraint if exists challenges_source_mode_check;
alter table public.challenges add constraint challenges_source_mode_check
  check (source_mode in ('period_summed','period_max','match_top','gun_threshold_count','bounty_kills'));

-- { "<stars>": points }, "0" = unrated. Only read by bounty_kills.
alter table public.challenges add column if not exists rating_points jsonb;

-- ---- Rating snapshots --------------------------------------------------------
create table if not exists public.match_rating_snapshots (
  match_id  uuid primary key references public.matches(id) on delete cascade,
  stars     jsonb not null,          -- { "<account_id>": stars }; absent = unrated
  source    text not null check (source in ('go_live','publish')),
  taken_at  timestamptz not null default now()
);
alter table public.match_rating_snapshots enable row level security;
revoke all on public.match_rating_snapshots from anon, authenticated;
grant select on public.match_rating_snapshots to service_role;

create or replace function public.current_rating_stars()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(account_id::text, rating_overall) filter (where rating_overall is not null), '{}'::jsonb)
  from public.player_ratings;
$$;
revoke execute on function public.current_rating_stars() from public, anon, authenticated;

-- Primary capture: the moment a game goes live. Going live again (after an undo)
-- refreshes it, but never once the game has published scores. A failure here must
-- not block go-live; the publish capture below is the backstop.
create or replace function public.snapshot_ratings_on_go_live()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.match_player_aggregate where match_id = new.id) then
    insert into public.match_rating_snapshots (match_id, stars, source)
    values (new.id, public.current_rating_stars(), 'go_live')
    on conflict (match_id) do update
      set stars = excluded.stars, source = excluded.source, taken_at = now();
  end if;
  return null;
exception when others then
  raise warning 'rating snapshot at go-live failed for match %: %', new.id, sqlerrm;
  return null;
end;
$$;
drop trigger if exists trg_snapshot_ratings_go_live on public.matches;
create trigger trg_snapshot_ratings_go_live
  after update of status on public.matches
  for each row when (new.status = 'live' and old.status is distinct from 'live')
  execute function public.snapshot_ratings_on_go_live();

-- Backstop: a game that never went live is captured when its scores are first
-- written, which is before the rollup recomputes ratings. Re-publishing keeps
-- the original snapshot. Games before Season 3 are skipped: re-publishing an old
-- game must not record today's ratings as if they applied back then.
create or replace function public.snapshot_ratings_on_first_scores()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.match_rating_snapshots (match_id, stars, source)
  select n.match_id, public.current_rating_stars(), 'publish'
  from (select distinct match_id from new_rows) n
  join public.matches m on m.id = n.match_id
  where coalesce(m.played_on, m.scheduled_at::date, current_date) >= date '2027-01-01'
    and not exists (select 1 from public.match_rating_snapshots s where s.match_id = n.match_id)
  on conflict (match_id) do nothing;
  return null;
end;
$$;
drop trigger if exists trg_snapshot_ratings_first_scores on public.match_player_aggregate;
create trigger trg_snapshot_ratings_first_scores
  after insert on public.match_player_aggregate
  referencing new table as new_rows
  for each statement execute function public.snapshot_ratings_on_first_scores();

-- ---- Season 3 dates ------------------------------------------------------------
update public.seasons set starts_on = '2027-01-01'
 where season_number = 3 and starts_on = '2026-01-01';

-- ---- Standings engine ------------------------------------------------------------
-- Same body as 20260809000600 plus the Capture_Time metric and bounty_kills block.
create or replace function public.refresh_season_challenge_standings()
returns integer
language plpgsql as $$
declare op uuid := '00000000-0000-0000-0000-000000000001'; n int;
begin
  -- Only clear standings for non-completed seasons; completed ones stay frozen.
  delete from public.season_challenge_standings
   where season_number in (
     select season_number from public.seasons
     where operator_id = op and status is distinct from 'completed'
   );

  -- ---- period_summed (XP_Total, Rounds_Won) --------------------------------
  insert into public.season_challenge_standings
    (operator_id, season_number, challenge_number, account_id, nickname, rank, metric_value, tiebreak_value, match_code, is_prize_winning, metric_detail)
  select op, season_number, challenge_number, account_id, nickname, rk, metric_value, tiebreak_value, null, rk <= prize_cutoff, null
  from (
    select agg.*, rank() over (partition by season_number, challenge_number order by metric_value desc, tiebreak_value desc) as rk
    from (
      select c.season_number, c.challenge_number, c.prize_cutoff, mpa.account_id, a.ops_tag as nickname,
        sum(case c.metric when 'XP_Total' then coalesce(mpa.xp_total,0)
                          when 'Rounds_Won' then coalesce(mpa.rounds_won,0)
                          when 'Capture_Time' then coalesce(mpa.hold_seconds,0) else 0 end) as metric_value,
        case when c.tiebreak_1 = 'round_win_rate_descending'
          then sum(coalesce(mpa.rounds_won,0))::numeric
               / nullif(sum(coalesce(mpa.rounds_won,0) + coalesce(mpa.rounds_lost,0)), 0)
          else 0 end as tiebreak_value
      from public.challenges c
      join public.seasons s  on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
      join public.matches m  on m.operator_id = op and m.played_on between s.starts_on and s.ends_on
      join public.match_player_aggregate mpa on mpa.match_id = m.id
      join public.accounts a on a.id = mpa.account_id
      where c.operator_id = op and c.source_mode = 'period_summed'
        and not exists (select 1 from public.excluded_players e
                        where e.operator_id = op and e.status = 'active' and lower(e.nickname) = lower(a.ops_tag))
      group by c.season_number, c.challenge_number, c.prize_cutoff, c.metric, c.tiebreak_1, mpa.account_id, a.ops_tag
      -- Capture time only exists for online rounds: leave out players with none.
      having c.metric is distinct from 'Capture_Time' or sum(coalesce(mpa.hold_seconds,0)) > 0
    ) agg
  ) ranked;

  -- ---- match_top (best single match, e.g. most kills in one match) ---------
  insert into public.season_challenge_standings
    (operator_id, season_number, challenge_number, account_id, nickname, rank, metric_value, tiebreak_value, match_code, is_prize_winning, metric_detail)
  select op, season_number, challenge_number, account_id, nickname, rk, metric_value, tiebreak_value, match_code, rk <= prize_cutoff, null
  from (
    select best.*, rank() over (partition by season_number, challenge_number order by metric_value desc, tiebreak_value desc) as rk
    from (
      select distinct on (c.season_number, c.challenge_number, mpa.account_id)
        c.season_number, c.challenge_number, c.prize_cutoff, mpa.account_id, a.ops_tag as nickname,
        coalesce(mpa.frags,0)::numeric as metric_value,
        case when coalesce(mpa.deaths,0) = 0 then coalesce(mpa.frags,0)*1000.0
             else coalesce(mpa.frags,0)::numeric / mpa.deaths end as tiebreak_value,
        m.match_code
      from public.challenges c
      join public.seasons s  on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
      join public.matches m  on m.operator_id = op and m.played_on between s.starts_on and s.ends_on
      join public.match_player_aggregate mpa on mpa.match_id = m.id
      join public.accounts a on a.id = mpa.account_id
      where c.operator_id = op and c.source_mode = 'match_top' and c.metric = 'PlayerFragsCount'
        and not exists (select 1 from public.excluded_players e
                        where e.operator_id = op and e.status = 'active' and lower(e.nickname) = lower(a.ops_tag))
      order by c.season_number, c.challenge_number, mpa.account_id, coalesce(mpa.frags,0) desc,
        (case when coalesce(mpa.deaths,0) = 0 then coalesce(mpa.frags,0)*1000.0 else coalesce(mpa.frags,0)::numeric / mpa.deaths end) desc
    ) best
  ) ranked;

  -- ---- gun_threshold_count (# guns with >= threshold kills over season) -----
  insert into public.season_challenge_standings
    (operator_id, season_number, challenge_number, account_id, nickname, rank, metric_value, tiebreak_value, match_code, is_prize_winning, metric_detail)
  select op, season_number, challenge_number, account_id, nickname, rk, metric_value, 0, null, rk <= prize_cutoff, metric_detail
  from (
    select counted.*, rank() over (partition by season_number, challenge_number order by metric_value desc) as rk
    from (
      select season_number, challenge_number, prize_cutoff, account_id, max(nickname) as nickname,
             count(*)::numeric as metric_value,
             array_agg(gun_used order by kills desc) as metric_detail
      from (
        select c.season_number, c.challenge_number, c.prize_cutoff, mpa.account_id, a.ops_tag as nickname, mpa.gun_used,
               sum(coalesce(mpa.frags,0)) as kills
        from public.challenges c
        join public.seasons s  on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
        join public.matches m  on m.operator_id = op and m.played_on between s.starts_on and s.ends_on
        join public.match_player_aggregate mpa on mpa.match_id = m.id
        join public.accounts a on a.id = mpa.account_id
        where c.operator_id = op and c.source_mode = 'gun_threshold_count' and coalesce(trim(mpa.gun_used),'') <> ''
          and not exists (select 1 from public.excluded_players e
                          where e.operator_id = op and e.status = 'active' and lower(e.nickname) = lower(a.ops_tag))
        group by c.season_number, c.challenge_number, c.prize_cutoff, c.threshold, mpa.account_id, a.ops_tag, mpa.gun_used
        having sum(coalesce(mpa.frags,0)) >= c.threshold
      ) guns
      group by season_number, challenge_number, prize_cutoff, account_id
    ) counted
  ) ranked;

  -- ---- bounty_kills (each kill worth points by the victim's star rating) ----
  -- Victims resolve by headset label inside the same match, so renames never
  -- matter. Stars come from the match's frozen snapshot, never from the current
  -- player_ratings. Unrated victims and walk-ins count as 0 stars. Kills voided
  -- by spawn protection (killed[].spawn) are not paid.
  insert into public.season_challenge_standings
    (operator_id, season_number, challenge_number, account_id, nickname, rank, metric_value, tiebreak_value, match_code, is_prize_winning, metric_detail)
  select op, season_number, challenge_number, account_id, nickname, rk, metric_value, tiebreak_value, null, rk <= prize_cutoff, null
  from (
    select agg.*, rank() over (partition by season_number, challenge_number order by metric_value desc, tiebreak_value desc) as rk
    from (
      select season_number, challenge_number, prize_cutoff, account_id, nickname,
             sum(kills * pts) as metric_value,
             sum(kills * pts) / nullif(sum(kills), 0) as tiebreak_value
      from (
        select c.season_number, c.challenge_number, c.prize_cutoff, mpa.account_id, a.ops_tag as nickname,
               greatest(0, coalesce((k.e->>'count')::numeric, 0) - coalesce((k.e->>'spawn')::numeric, 0)) as kills,
               coalesce((c.rating_points->>(v.stars::text))::numeric, greatest(v.stars, 1)) as pts
        from public.challenges c
        join public.seasons s  on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
        join public.matches m  on m.operator_id = op and m.played_on between s.starts_on and s.ends_on
        join public.match_player_aggregate mpa on mpa.match_id = m.id
        join public.accounts a on a.id = mpa.account_id
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(mpa.killed) = 'array' then mpa.killed else '[]'::jsonb end) as k(e)
        left join public.match_rating_snapshots snap on snap.match_id = m.id
        cross join lateral (
          select coalesce((snap.stars->>((
            select vic.account_id::text from public.match_player_aggregate vic
            where vic.match_id = m.id and vic.headset_label = k.e->>'headband'
            limit 1)))::int, 0) as stars
        ) v
        where c.operator_id = op and c.source_mode = 'bounty_kills'
          and not exists (select 1 from public.excluded_players e
                          where e.operator_id = op and e.status = 'active' and lower(e.nickname) = lower(a.ops_tag))
      ) scored
      group by season_number, challenge_number, prize_cutoff, account_id, nickname
      having sum(kills * pts) > 0
    ) agg
  ) ranked;

  get diagnostics n = row_count;
  return (select count(*) from public.season_challenge_standings);
end;
$$;
