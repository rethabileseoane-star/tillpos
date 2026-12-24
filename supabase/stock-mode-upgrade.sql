-- Per-product stock mode: whole units or weight in kilograms.
-- Existing products, and rows written by older builds, default to 'unit'.
-- Low-stock alerts also become fractional so weight products can set kg limits.

alter table products
  add column if not exists "stockMode" text not null default 'unit',
  alter column "lowStockThreshold" type numeric(14,3) using "lowStockThreshold"::numeric,
  alter column "lowStockThreshold" set default 0;
