-- =============================================================================
-- Season 1 XP challenge: restore the final standings as announced
-- =============================================================================
-- Season 1 was frozen with XP already re-scored by the 2.0 engine, which put
-- TheHolySpirit in 2nd. The published result under the original engine was:
--   1st Glenn 140,414 XP, 2nd JRilez 72,977 XP.
-- Completed seasons are skipped by refresh_season_challenge_standings(), so
-- these values persist through recomputes while Season 1 stays 'completed'.
-- Rows from 3rd down keep their 2.0 XP values (original values not on record);
-- the Hall of Fame only shows the top 2.
-- =============================================================================
do $$
declare
  op uuid := '00000000-0000-0000-0000-000000000001';
  n int;
begin
  -- A fresh database has no Season 1 results to correct.
  if not exists (select 1 from public.season_challenge_standings
                 where operator_id = op and season_number = 1 and challenge_number = 1) then
    return;
  end if;

  if not exists (select 1 from public.seasons
                 where operator_id = op and season_number = 1 and status = 'completed') then
    raise exception 'Season 1 is not completed, so its standings are not frozen';
  end if;

  update public.season_challenge_standings s
     set rank = v.new_rank,
         metric_value = v.new_value,
         is_prize_winning = v.new_rank <= 2,
         updated_at = now()
    from (values
      ('961689e9-40d4-4f3f-aee9-f00e3d817965'::uuid, 1, 1, 92540::numeric, 140414::numeric), -- Glenn
      ('d5e44db3-3b9a-4b36-9142-c59a6c76c3b9'::uuid, 3, 2, 50824::numeric, 72977::numeric),  -- JRilez
      ('f261cc45-3d17-441d-8c9a-d4c8df98d708'::uuid, 2, 3, 52196::numeric, 52196::numeric)   -- TheHolySpirit
    ) as v(account_id, old_rank, new_rank, old_value, new_value)
   where s.operator_id = op and s.season_number = 1 and s.challenge_number = 1
     and s.account_id = v.account_id and s.rank = v.old_rank and s.metric_value = v.old_value;

  get diagnostics n = row_count;
  if n <> 3 then
    raise exception 'Expected to correct 3 Season 1 XP rows, matched %', n;
  end if;
end $$;
