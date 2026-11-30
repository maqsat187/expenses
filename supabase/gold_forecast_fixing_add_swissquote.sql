-- Run once in the Supabase SQL Editor, after gold_forecast_fixing_schema.sql.
-- Stores the Swissquote gold spot price captured at the same moment as the
-- Gold-API one, so both "forecast for tomorrow" figures can later be
-- compared against the National Bank's actual price. Nullable: older rows
-- predate it, and Swissquote may not answer at capture time.

alter table public.gold_forecast_fixing add column if not exists swissquote_price double precision;
