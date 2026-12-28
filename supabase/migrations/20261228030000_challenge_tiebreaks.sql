-- =============================================================================
-- Challenge tiebreaks: Tiebreak 1 and 2 now both count, for every ranking mode
-- =============================================================================
-- Previously only round_win_rate_descending was read (season totals only) and
-- tiebreak_2 was ignored. The admin form offers exactly the names handled here.
-- Engine otherwise unchanged from 20261228020000. Completed seasons stay frozen.
-- =============================================================================
alter table public.season_challenge_standings add column if not exists tiebreak_2_value numeric;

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
        sum(public.challenge_metric_value(c.metric, mpa)) as metric_value,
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
      -- XP and round wins list everyone who played; other metrics skip players on 0.
      having c.metric in ('XP_Total','Rounds_Won') or sum(public.challenge_metric_value(c.metric, mpa)) > 0
    ) agg
  ) ranked;

  -- ---- period_max (best calendar month; ties go to the higher season total) --
  insert into public.season_challenge_standings
    (operator_id, season_number, challenge_number, account_id, nickname, rank, metric_value, tiebreak_value, match_code, is_prize_winning, metric_detail)
  select op, season_number, challenge_number, account_id, nickname, rk, metric_value, tiebreak_value, null, rk <= prize_cutoff, null
  from (
    select agg.*, rank() over (partition by season_number, challenge_number order by metric_value desc, tiebreak_value desc) as rk
    from (
      select season_number, challenge_number, prize_cutoff, account_id, nickname,
             max(month_value) as metric_value, sum(month_value) as tiebreak_value
      from (
        select c.season_number, c.challenge_number, c.prize_cutoff, mpa.account_id, a.ops_tag as nickname,
               date_trunc('month', m.played_on) as mon,
               sum(public.challenge_metric_value(c.metric, mpa)) as month_value
        from public.challenges c
        join public.seasons s  on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
        join public.matches m  on m.operator_id = op and m.played_on between s.starts_on and s.ends_on
        join public.match_player_aggregate mpa on mpa.match_id = m.id
        join public.accounts a on a.id = mpa.account_id
        where c.operator_id = op and c.source_mode = 'period_max'
          and not exists (select 1 from public.excluded_players e
                          where e.operator_id = op and e.status = 'active' and lower(e.nickname) = lower(a.ops_tag))
        group by 1, 2, 3, 4, 5, 6
      ) months
      group by season_number, challenge_number, prize_cutoff, account_id, nickname
      having max(month_value) > 0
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
        public.challenge_metric_value(c.metric, mpa) as metric_value,
        case when coalesce(mpa.deaths,0) = 0 then coalesce(mpa.frags,0)*1000.0
             else coalesce(mpa.frags,0)::numeric / mpa.deaths end as tiebreak_value,
        m.match_code
      from public.challenges c
      join public.seasons s  on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
      join public.matches m  on m.operator_id = op and m.played_on between s.starts_on and s.ends_on
      join public.match_player_aggregate mpa on mpa.match_id = m.id
      join public.accounts a on a.id = mpa.account_id
      where c.operator_id = op and c.source_mode = 'match_top' and public.challenge_metric_value(c.metric, mpa) > 0
        and not exists (select 1 from public.excluded_players e
                        where e.operator_id = op and e.status = 'active' and lower(e.nickname) = lower(a.ops_tag))
      order by c.season_number, c.challenge_number, mpa.account_id, public.challenge_metric_value(c.metric, mpa) desc,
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
    (operator_id, season_number, challenge_number, account_id, nickname, rank, metric_value, tiebreak_value, match_code, is_prize_winning, metric_detail, metric_breakdown)
  select op, season_number, challenge_number, account_id, nickname, rk, metric_value, tiebreak_value, null, rk <= prize_cutoff, null, breakdown
  from (
    select agg.*, rank() over (partition by season_number, challenge_number order by metric_value desc, tiebreak_value desc) as rk
    from (
      select season_number, challenge_number, prize_cutoff, account_id, nickname,
             sum(kills * pts) as metric_value,
             sum(kills * pts) / nullif(sum(kills), 0) as tiebreak_value,
             jsonb_build_object(
               '5', coalesce(sum(kills) filter (where stars = 5), 0),
               '4', coalesce(sum(kills) filter (where stars = 4), 0),
               '3', coalesce(sum(kills) filter (where stars = 3), 0),
               '2', coalesce(sum(kills) filter (where stars = 2), 0),
               '0', coalesce(sum(kills) filter (where stars < 2), 0)
             ) as breakdown
      from (
        select c.season_number, c.challenge_number, c.prize_cutoff, mpa.account_id, a.ops_tag as nickname,
               greatest(0, coalesce((k.e->>'count')::numeric, 0) - coalesce((k.e->>'spawn')::numeric, 0)) as kills,
               coalesce((c.rating_points->>(v.stars::text))::numeric, greatest(v.stars, 1)) as pts,
               v.stars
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

  -- ---- configured tiebreaks ---------------------------------------------------
  -- The blocks above rank ties by a built-in default (best match: K/D in that
  -- match, best month: season total, bounty: average points per kill). When a
  -- challenge names its own tiebreaks, work them out here and re-rank it. A blank
  -- or unknown name falls back to the built-in default. Higher always wins, so
  -- "fewer is better" values are negated. Best-match challenges use that match
  -- only; everything else uses the whole season.
  with t as materialized (
    select c.season_number, c.challenge_number, c.tiebreak_1, c.tiebreak_2, st.account_id,
         jsonb_build_object(
           'round_win_rate_descending', coalesce(sum(mpa.rounds_won)::numeric / nullif(sum(coalesce(mpa.rounds_won,0) + coalesce(mpa.rounds_lost,0)), 0), 0),
           'kd_ratio_descending',       case when coalesce(sum(mpa.deaths),0) = 0 then coalesce(sum(mpa.frags),0) * 1000.0
                                             else coalesce(sum(mpa.frags),0)::numeric / sum(mpa.deaths) end,
           'xp_descending',             sum(public.challenge_metric_value('XP_Total', mpa)),
           'total_points_descending',   sum(public.challenge_metric_value('Total_Points', mpa)),
           'total_kills_descending',    sum(public.challenge_metric_value('Total_Kills', mpa)),
           'total_damage_descending',   sum(public.challenge_metric_value('Total_Damage', mpa)),
           'rounds_won_descending',     sum(public.challenge_metric_value('Rounds_Won', mpa)),
           'matches_won_descending',    sum(public.challenge_metric_value('Matches_Won', mpa)),
           'captures_descending',       sum(public.challenge_metric_value('Captures', mpa)),
           'capture_time_descending',   sum(public.challenge_metric_value('Capture_Time', mpa)),
           'deaths_ascending',          -coalesce(sum(mpa.deaths),0),
           'games_played_ascending',    -count(*)
         ) as vals
    from public.challenges c
    join public.seasons s on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
    join public.season_challenge_standings st on st.season_number = c.season_number and st.challenge_number = c.challenge_number
    join public.match_player_aggregate mpa on mpa.account_id = st.account_id
    join public.matches m on m.id = mpa.match_id and m.operator_id = op and m.played_on between s.starts_on and s.ends_on
    where c.operator_id = op
      and (coalesce(c.tiebreak_1, '') <> '' or coalesce(c.tiebreak_2, '') <> '')
      and (c.source_mode <> 'match_top' or m.match_code = st.match_code)
    group by c.season_number, c.challenge_number, c.tiebreak_1, c.tiebreak_2, st.account_id
  )
  update public.season_challenge_standings scs
     set tiebreak_value   = case when t.vals ? t.tiebreak_1 then (t.vals->>t.tiebreak_1)::numeric else scs.tiebreak_value end,
         tiebreak_2_value = case when t.vals ? t.tiebreak_2 then (t.vals->>t.tiebreak_2)::numeric else scs.tiebreak_value end
    from t
   where scs.season_number = t.season_number and scs.challenge_number = t.challenge_number and scs.account_id = t.account_id;

  update public.season_challenge_standings scs
     set rank = r.rk, is_prize_winning = r.rk <= r.prize_cutoff
    from (
      select st.season_number, st.challenge_number, st.account_id, c.prize_cutoff,
             rank() over (partition by st.season_number, st.challenge_number
                          order by st.metric_value desc, st.tiebreak_value desc nulls last, st.tiebreak_2_value desc nulls last) as rk
      from public.season_challenge_standings st
      join public.challenges c on c.operator_id = op and c.season_number = st.season_number and c.challenge_number = st.challenge_number
      join public.seasons s on s.operator_id = op and s.season_number = c.season_number and s.status is distinct from 'completed'
      where coalesce(c.tiebreak_1, '') <> '' or coalesce(c.tiebreak_2, '') <> ''
    ) r
   where scs.season_number = r.season_number and scs.challenge_number = r.challenge_number and scs.account_id = r.account_id;

  get diagnostics n = row_count;
  return (select count(*) from public.season_challenge_standings);
end;
$$;
