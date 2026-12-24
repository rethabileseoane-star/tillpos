-- Allow fractional stock for weighed manual sales (for example 1.5kg pork).
-- Existing whole-number stock and movements convert without loss.

alter table products
  alter column "stockQty" type numeric(14,3) using "stockQty"::numeric,
  alter column "stockQty" set default 0;

alter table stock_movements
  alter column delta type numeric(14,3) using delta::numeric,
  alter column delta set default 0;
