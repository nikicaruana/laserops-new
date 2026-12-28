-- =============================================================================
-- Late joiners: no match win or loss when the match was already decided
-- =============================================================================
-- A player who steps in at 0-3 of 5 to help the losing side was given a full
-- match loss. Ingestion now flags them (lib/ingestion/late-join.ts):
--   match_result_void  joined once the match was decided -> no win or loss
--   joined_late        missed their team's opening round(s) -> Elo uses only the
--                      rounds they played
-- was_winner stays the TEAM result. Every match win/loss count below skips void
-- rows; games, rounds, kills and XP still include them. Function bodies are
-- otherwise unchanged from 20260823000000, 20260892000000 and 20261228010000.
--
-- Changes no stats by itself: both flags default to false. Past games are
-- filled in by scripts/backfill-late-join.ts. Apply BEFORE deploying the code,
-- which writes and reads the new columns.
-- =============================================================================
alter table public.match_player_aggregate
  add column if not exists joined_late       boolean not null default false,
  add column if not exists match_result_void boolean not null default false;

alter table public.player_armory
  add column if not exists matches_decided integer;

create or replace function public.refresh_player_stats_lifetime()
returns integer language plpgsql
security definer set search_path = public as $$
declare n integer;
begin
  delete from public.player_stats_lifetime where true;
  insert into public.player_stats_lifetime (
    account_id, nickname, profile_pic_url, games, rounds, wins, losses, win_rate,
    total_kills, total_deaths, total_hits, total_shots, total_wounds, total_damage, total_score,
    kills_per_round, deaths_per_round, damage_per_round, score_per_round,
    avg_accuracy, avg_kd, avg_match_rating, current_elo, current_level, total_xp,
    rounds_won, rounds_lost,
    online_games, online_rounds, total_captures, total_hold_seconds, obj1_per_round, obj2_per_round,
    updated_at)
  select
    x.account_id, x.ops_tag, x.profile_pic_url, count(*), sum(coalesce(x.rounds_played, x.round_count)),
    count(*) filter (where x.was_winner and not x.match_result_void), count(*) filter (where x.was_winner is not true and not x.match_result_void),
    coalesce(round(count(*) filter (where x.was_winner and not x.match_result_void)::numeric / nullif(count(*) filter (where not x.match_result_void),0), 4), 0),
    sum(x.frags), sum(x.deaths), sum(x.hits), sum(x.shots), sum(x.wounds), sum(x.damage), sum(x.score),
    round(sum(x.frags)::numeric  / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 3),
    round(sum(x.deaths)::numeric / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 3),
    round(sum(x.damage)          / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 2),
    round(sum(x.score)           / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 2),
    round(avg(x.accuracy), 4), round(avg(x.kd), 3), round(avg(x.match_rating), 2),
    (array_agg(x.elo_after   order by x.played_on desc nulls last, x.sequence_no desc))[1],
    (array_agg(x.level_after order by x.played_on desc nulls last, x.sequence_no desc))[1],
    sum(x.xp_total), sum(x.rounds_won), sum(x.rounds_lost),
    count(*) filter (where x.is_online),
    coalesce(sum(coalesce(x.online_rounds_played, x.online_round_count)) filter (where x.is_online), 0),
    sum(x.captures)     filter (where x.is_online),
    sum(x.hold_seconds) filter (where x.is_online),
    round(sum(x.slot1_value) filter (where x.is_online) / nullif(sum(coalesce(x.online_rounds_played, x.online_round_count)) filter (where x.is_online), 0), 3),
    round(sum(x.slot2_value) filter (where x.is_online) / nullif(sum(coalesce(x.online_rounds_played, x.online_round_count)) filter (where x.is_online), 0), 3),
    now()
  from (
    select mpa.account_id, a.ops_tag, a.profile_pic_url,
           mpa.was_winner, mpa.match_result_void, mpa.frags, mpa.deaths, mpa.hits, mpa.shots, mpa.wounds, mpa.damage, mpa.score,
           mpa.accuracy, mpa.kd, mpa.match_rating, mpa.elo_after, mpa.level_after, mpa.xp_total,
           mpa.rounds_won, mpa.rounds_lost, mpa.captures, mpa.hold_seconds,
           mpa.rounds_played, mpa.online_rounds_played,
           m.round_count, m.played_on, m.sequence_no,
           coalesce(m.online_round_count, 0) as online_round_count,
           (coalesce(m.online_round_count, 0) > 0) as is_online,
           case gm.obj_slot1_stat
             when 'captures'     then coalesce(mpa.captures, 0)::numeric
             when 'hold_seconds' then coalesce(mpa.hold_seconds, 0)
             else 0 end as slot1_value,
           case gm.obj_slot2_stat
             when 'captures'     then coalesce(mpa.captures, 0)::numeric
             when 'hold_seconds' then coalesce(mpa.hold_seconds, 0)
             else 0 end as slot2_value
    from public.match_player_aggregate mpa
    join public.matches m on mpa.match_id = m.id
    join public.accounts a on a.id = mpa.account_id
    left join public.game_modes gm on gm.slug = m.mode_slug
    where mpa.account_id is not null
  ) x
  group by x.account_id, x.ops_tag, x.profile_pic_url;
  get diagnostics n = row_count; return n;
end;
$$;

create or replace function public.refresh_leaderboard_period_stats()
returns integer language plpgsql
security definer set search_path = public as $$
declare n integer;
begin
  delete from public.leaderboard_period_stats where true;
  insert into public.leaderboard_period_stats (
    account_id, nickname, profile_pic_url, period_type, period_key, games, rounds, wins, losses, win_rate,
    rounds_won, rounds_lost,
    total_kills, total_deaths, total_hits, total_shots, total_wounds, total_damage, total_score,
    kills_per_round, deaths_per_round, damage_per_round, score_per_round,
    avg_accuracy, avg_kd, avg_match_rating, updated_at)
  select
    x.account_id, a.ops_tag, a.profile_pic_url, x.period_type, x.period_key,
    count(*), sum(coalesce(x.rounds_played, x.round_count)),
    count(*) filter (where x.was_winner and not x.match_result_void),
    count(*) filter (where x.was_winner is not true and not x.match_result_void),
    coalesce(round(count(*) filter (where x.was_winner and not x.match_result_void)::numeric / nullif(count(*) filter (where not x.match_result_void),0), 4), 0),
    sum(x.rounds_won), sum(x.rounds_lost),
    sum(x.frags), sum(x.deaths), sum(x.hits), sum(x.shots), sum(x.wounds), sum(x.damage), sum(x.score),
    round(sum(x.frags)::numeric  / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 3),
    round(sum(x.deaths)::numeric / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 3),
    round(sum(x.damage)          / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 2),
    round(sum(x.score)           / nullif(sum(coalesce(x.rounds_played, x.round_count)),0), 2),
    round(avg(x.accuracy), 4), round(avg(x.kd), 3), round(avg(x.match_rating), 2), now()
  from (
    select mpa.frags, mpa.deaths, mpa.hits, mpa.shots, mpa.wounds, mpa.damage, mpa.score,
           mpa.accuracy, mpa.kd, mpa.match_rating, mpa.was_winner, mpa.match_result_void, mpa.account_id, m.round_count,
           mpa.rounds_won, mpa.rounds_lost, mpa.rounds_played,
           p.period_type, p.period_key
    from public.match_player_aggregate mpa
    join public.matches m on mpa.match_id = m.id
    cross join lateral (values
      ('all-time', 'all'),
      ('year',  to_char(m.played_on, 'YYYY')),
      ('month', to_char(m.played_on, 'YYYY-MM'))
    ) as p(period_type, period_key)
    where mpa.account_id is not null and m.played_on is not null
    union all
    select mpa.frags, mpa.deaths, mpa.hits, mpa.shots, mpa.wounds, mpa.damage, mpa.score,
           mpa.accuracy, mpa.kd, mpa.match_rating, mpa.was_winner, mpa.match_result_void, mpa.account_id, m.round_count,
           mpa.rounds_won, mpa.rounds_lost, mpa.rounds_played,
           'season', s.season_number::text
    from public.match_player_aggregate mpa
    join public.matches m on mpa.match_id = m.id
    join public.seasons s on m.played_on between s.starts_on and s.ends_on
    where mpa.account_id is not null and m.played_on is not null
  ) x
  join public.accounts a on a.id = x.account_id
  group by x.account_id, a.ops_tag, a.profile_pic_url, x.period_type, x.period_key;
  get diagnostics n = row_count; return n;
end;
$$;

create or replace function public.refresh_player_armory()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare n integer;
begin
  -- ---- 1. per-gun performance stats ---------------------------------------
  update public.player_armory
  set matches_used = 0, matches_decided = 0, kills_total = 0, avg_kills = 0, deaths_total = 0,
      hits_total = 0, shots_total = 0, damage_total = 0, avg_damage = 0,
      score_total = 0, avg_score = 0, avg_accuracy = 0, kd_ratio = 0,
      wins_using_gun = 0, rounds_won_using_gun = 0, avg_match_rating = 0,
      captures_total = 0, hold_seconds_total = 0, avg_captures = 0, avg_hold_seconds = 0,
      has_used_gun = false
  where account_id is not null;

  with agg as (
    select mpa.account_id,
           lower(trim(mpa.gun_used)) as gun_key,
           count(*)                                   as matches_used,
           count(*) filter (where not mpa.match_result_void) as matches_decided,
           sum(coalesce(mpa.frags,0))                 as kills_total,
           sum(coalesce(mpa.deaths,0))                as deaths_total,
           sum(coalesce(mpa.hits,0))                  as hits_total,
           sum(coalesce(mpa.shots,0))                 as shots_total,
           sum(coalesce(mpa.damage,0))                as damage_total,
           sum(coalesce(mpa.score,0))                 as score_total,
           sum(coalesce(mpa.captures,0))              as captures_total,
           sum(coalesce(mpa.hold_seconds,0))          as hold_seconds_total,
           count(*) filter (where mpa.was_winner and not mpa.match_result_void) as wins_using_gun,
           sum(coalesce(mpa.rounds_won,0))            as rounds_won_using_gun,
           avg(mpa.match_rating)                      as avg_match_rating
    from public.match_player_aggregate mpa
    where mpa.account_id is not null and coalesce(trim(mpa.gun_used),'') <> ''
    group by mpa.account_id, lower(trim(mpa.gun_used))
  )
  update public.player_armory pa
  set matches_used         = a.matches_used,
      matches_decided      = a.matches_decided,
      kills_total          = a.kills_total,
      deaths_total         = a.deaths_total,
      hits_total           = a.hits_total,
      shots_total          = a.shots_total,
      damage_total         = a.damage_total,
      score_total          = a.score_total,
      captures_total       = a.captures_total,
      hold_seconds_total   = a.hold_seconds_total,
      avg_kills            = a.kills_total::numeric  / nullif(a.matches_used,0),
      avg_damage           = a.damage_total          / nullif(a.matches_used,0),
      avg_score            = a.score_total           / nullif(a.matches_used,0),
      avg_accuracy         = a.hits_total::numeric   / nullif(a.shots_total,0),
      kd_ratio             = a.kills_total::numeric  / nullif(a.deaths_total,0),
      avg_captures         = a.captures_total::numeric / nullif(a.matches_used,0),
      avg_hold_seconds     = a.hold_seconds_total    / nullif(a.matches_used,0),
      wins_using_gun       = a.wins_using_gun,
      rounds_won_using_gun = a.rounds_won_using_gun,
      avg_match_rating     = coalesce(a.avg_match_rating, 0),
      has_used_gun         = true,
      updated_at           = now()
  from agg a
  where pa.account_id = a.account_id
    and lower(trim(pa.gun_name)) = a.gun_key;

  -- ---- 2. unlocks from tree XP + level ------------------------------------
  with txp as (
    select mpa.account_id, g2.tree_branch, sum(coalesce(mpa.xp_total,0))::numeric as xp
    from public.match_player_aggregate mpa
    join public.guns g2 on g2.name = mpa.gun_used
    where mpa.account_id is not null and g2.tree_branch is not null
    group by mpa.account_id, g2.tree_branch
  ),
  plvl as (
    select account_id, max(coalesce(level_after, 0)) as level
    from public.match_player_aggregate where account_id is not null group by account_id
  ),
  calc as (
    select pa.id as pa_id,
           g.name as gun_name,
           g.tree_branch, g.unlock_type,
           g.unlock_prerequisite_class as pclass, g.unlock_prerequisite_gun as pgun,
           g.unlock_requirement_points as req, g.unlock_requirement_level as reqlvl,
           g.unlock_display_text as disp,
           coalesce(l.level, 0) as lvl,
           coalesce(t.xp, 0) as treexp,
           (g.unlock_type = 'Default' or g.unlock_requirement_points is null) as is_default
    from public.player_armory pa
    join public.guns g on g.name = pa.gun_name
    left join txp  t on t.account_id = pa.account_id and t.tree_branch = g.tree_branch
    left join plvl l on l.account_id = pa.account_id
    where pa.account_id is not null
  )
  update public.player_armory pa
  set tree_branch               = c.tree_branch,
      unlock_type               = c.unlock_type,
      unlock_prereq_class       = c.pclass,
      unlock_prereq_gun         = c.pgun,
      unlock_req_points         = c.req,
      unlock_req_level          = c.reqlvl,
      unlock_display_text       = c.disp,
      gun_display_title         = c.gun_name,
      points_toward_unlock      = c.treexp,
      gun_is_unlocked           = c.is_default or (c.treexp >= coalesce(c.req, 0) and c.lvl >= coalesce(c.reqlvl, 0)),
      unlock_progress_pct       = case when c.is_default or coalesce(c.req, 0) = 0 then 1 else least(1, c.treexp / c.req) end,
      unlock_progress_remaining = greatest(0, coalesce(c.req, 0) - c.treexp),
      unlock_progress_text      = case
                                    when c.is_default then ''
                                    when c.treexp >= coalesce(c.req, 0) and c.lvl < coalesce(c.reqlvl, 0) then 'Reach Level ' || c.reqlvl
                                    else '' end,
      gun_player_status         = case when c.is_default or (c.treexp >= coalesce(c.req, 0) and c.lvl >= coalesce(c.reqlvl, 0)) then 'unlocked' else 'locked' end,
      updated_at                = now()
  from calc c
  where c.pa_id = pa.id;

  get diagnostics n = row_count;
  return n;
end;
$$;

create or replace function public.challenge_metric_value(p_metric text, p public.match_player_aggregate)
returns numeric language sql immutable as $$
  select coalesce(case p_metric
    when 'XP_Total'         then p.xp_total::numeric
    when 'Rounds_Won'       then p.rounds_won::numeric
    when 'Matches_Won'      then (case when p.was_winner and not p.match_result_void then 1 else 0 end)::numeric
    when 'Games_Played'     then 1::numeric
    when 'Total_Points'     then p.score::numeric
    when 'PlayerFragsCount' then p.frags::numeric
    when 'Total_Kills'      then p.frags::numeric
    when 'Total_Damage'     then p.damage::numeric
    when 'Capture_Time'     then p.hold_seconds::numeric
    when 'Captures'         then p.captures::numeric
  end, 0);
$$;
