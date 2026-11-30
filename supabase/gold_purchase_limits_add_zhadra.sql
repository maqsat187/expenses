-- Run once in the Supabase SQL Editor, after gold_purchase_limits_schema.sql.
-- Adds Жадра to the people whose purchases can be tracked.

alter table public.gold_purchase_limits drop constraint gold_purchase_limits_person_check;

alter table public.gold_purchase_limits add constraint gold_purchase_limits_person_check
  check (person in ('Максат', 'Мика', 'Мама', 'Жадра'));
