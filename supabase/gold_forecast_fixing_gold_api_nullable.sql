-- Run once in the Supabase SQL Editor. The forecast fixing is now based on
-- Swissquote; Gold-API is only captured alongside when it answers, so its
-- column has to allow null for the days it doesn't.

alter table public.gold_forecast_fixing alter column gold_spot_price drop not null;
