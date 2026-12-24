-- Product cost from supplier invoices.
--
-- Receiving an order now records, per line, how much arrived and what it
-- cost (price per pack as on the invoice, before VAT, and its discount).
-- Each product keeps a weighted-average cost per stock unit, including
-- VAT: (stock × old average + received × new cost) ÷ (stock + received).
-- Invoices (photo or PDF) are kept per order in a private bucket.
-- Shift reports use the average cost, and count goods received between
-- two counts so deliveries don't look like negative use.

alter table inventory_items
  add column avg_cost numeric,
  add column avg_cost_updated_at timestamptz;

create table inventory_cost_receipts (
  id uuid primary key default gen_random_uuid(),
  inventory_item_id uuid not null references inventory_items(id) on delete cascade,
  purchase_order_id uuid references purchase_orders(id) on delete set null,
  received_quantity numeric not null,
  pack_price numeric,          -- before VAT, per pack as on the invoice
  discount_pct numeric not null default 0,
  units_per_pack integer not null default 1,
  vat_rate numeric not null,
  unit_cost numeric,           -- per stock unit, after discount, with VAT
  stock_before numeric not null,
  avg_before numeric,
  avg_after numeric,
  created_by uuid references app_users(id),
  created_at timestamptz not null default now()
);
create index inventory_cost_receipts_item on inventory_cost_receipts (inventory_item_id, created_at desc);

alter table inventory_cost_receipts enable row level security;
create policy inventory_cost_receipts_select_managers on inventory_cost_receipts for select
  using (current_app_role() in ('administrator', 'shift_manager', 'bar_manager'));

create table purchase_order_invoices (
  id uuid primary key default gen_random_uuid(),
  purchase_order_id uuid not null references purchase_orders(id) on delete cascade,
  storage_path text not null,
  file_name text not null,
  uploaded_by uuid references app_users(id) default auth.uid(),
  created_at timestamptz not null default now()
);
alter table purchase_order_invoices enable row level security;
create policy purchase_order_invoices_managers on purchase_order_invoices for all
  using (current_app_role() in ('administrator', 'shift_manager', 'bar_manager'))
  with check (current_app_role() in ('administrator', 'shift_manager', 'bar_manager'));

insert into storage.buckets (id, name, public)
values ('purchase-invoices', 'purchase-invoices', false)
on conflict (id) do nothing;

create policy purchase_invoices_read on storage.objects for select
  using (bucket_id = 'purchase-invoices' and current_app_role() in ('administrator', 'shift_manager', 'bar_manager'));
create policy purchase_invoices_insert on storage.objects for insert
  with check (bucket_id = 'purchase-invoices' and current_app_role() in ('administrator', 'shift_manager', 'bar_manager'));
create policy purchase_invoices_delete on storage.objects for delete
  using (bucket_id = 'purchase-invoices' and current_app_role() in ('administrator', 'shift_manager', 'bar_manager'));

-- p_lines: [{"line_id": <purchase_order_items.id>, "received": <stock units>,
--            "pack_price": <before VAT, or null>, "discount_pct": <0-100>}]
create or replace function receive_purchase_order_with_costs(
  p_order_id uuid,
  p_lines jsonb,
  p_vat_rate numeric default 0.18
)
returns purchase_orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order purchase_orders;
  v_line jsonb;
  v_poi purchase_order_items;
  v_item inventory_items;
  v_received numeric;
  v_pack_price numeric;
  v_discount numeric;
  v_units integer;
  v_unit_cost numeric;
  v_avg numeric;
begin
  if (current_app_role() in ('administrator', 'shift_manager')) is not true then
    raise exception 'only bar managers or administrators can receive purchase orders';
  end if;

  select * into v_order from purchase_orders where id = p_order_id for update;
  if not found then
    raise exception 'purchase order % not found', p_order_id;
  end if;
  if v_order.status != 'ordered' then
    raise exception 'purchase order must be ordered to mark as received (current status: %)', v_order.status;
  end if;

  for v_line in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
    select * into v_poi from purchase_order_items
    where id = (v_line->>'line_id')::uuid and purchase_order_id = p_order_id;
    if not found then
      raise exception 'line % is not part of this order', v_line->>'line_id';
    end if;

    v_received := coalesce((v_line->>'received')::numeric, v_poi.quantity);
    if v_received < 0 then
      raise exception 'received quantity cannot be negative';
    end if;
    if v_received = 0 then
      continue;
    end if;
    v_pack_price := nullif(v_line->>'pack_price', '')::numeric;
    v_discount := coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0);

    select * into v_item from inventory_items where id = v_poi.inventory_item_id for update;
    v_units := case when v_item.unit_type = 'box' and coalesce(v_item.units_per_box, 0) > 0 then v_item.units_per_box else 1 end;

    v_unit_cost := case
      when v_pack_price is null then null
      else round(v_pack_price * (1 - v_discount / 100) * (1 + p_vat_rate) / v_units, 4)
    end;
    v_avg := case
      when v_unit_cost is null then v_item.avg_cost
      when v_item.avg_cost is null or v_item.current_stock <= 0 then v_unit_cost
      else round((v_item.current_stock * v_item.avg_cost + v_received * v_unit_cost) / (v_item.current_stock + v_received), 4)
    end;

    insert into inventory_cost_receipts (
      inventory_item_id, purchase_order_id, received_quantity, pack_price, discount_pct,
      units_per_pack, vat_rate, unit_cost, stock_before, avg_before, avg_after, created_by
    ) values (
      v_item.id, p_order_id, v_received, v_pack_price, v_discount,
      v_units, p_vat_rate, v_unit_cost, v_item.current_stock, v_item.avg_cost, v_avg, auth.uid()
    );

    update inventory_items
    set current_stock = current_stock + v_received,
        avg_cost = v_avg,
        avg_cost_updated_at = case when v_unit_cost is null then avg_cost_updated_at else now() end
    where id = v_item.id;
  end loop;

  update purchase_orders
  set status = 'received', received_at = now()
  where id = p_order_id
  returning * into v_order;

  return v_order;
end;
$$;

-- Shift report functions: same as migrations 118 and 91, with the average
-- cost and goods received between counts. Everything else is unchanged.

create or replace function finish_shift_closing(p_shift_id uuid)
returns shift_reports
language plpgsql
security definer
set search_path = public
as $$
declare
  v_shift shifts;
  v_opening_shift_id uuid;
  v_snapshot jsonb;
  v_report shift_reports;
begin
  select * into v_shift from shifts where id = p_shift_id;
  if not found then
    raise exception 'shift % not found', p_shift_id;
  end if;

  -- A cancelled shift can coexist with a fresh non-cancelled one for the
  -- same (week, type) -- prefer the non-cancelled row, same dedup
  -- already applied elsewhere in the app.
  select id into v_opening_shift_id
  from shifts
  where week_start = v_shift.week_start and shift_type = 'opening'
  order by (status = 'cancelled')
  limit 1;

  if (
    exists (
      select 1 from app_users
      where id = auth.uid() and employee_id = v_shift.shift_manager_id
    )
    or current_app_role() in ('bar_manager', 'shift_manager', 'administrator')
  ) is not true then
    raise exception 'only a bar manager or administrator can close this shift';
  end if;

  if v_shift.status not in ('published', 'reopened') then
    raise exception 'shift must be published or reopened to close (current status: %)', v_shift.status;
  end if;

  if exists (
    select 1 from inventory_items ii
    where ii.active
      and not exists (
        select 1 from inventory_counts ic
        where ic.shift_id = p_shift_id and ic.inventory_item_id = ii.id
      )
      and not exists (
        select 1 from shift_inventory_exclusions sie
        where sie.shift_id = p_shift_id and sie.inventory_item_id = ii.id
      )
  ) then
    raise exception 'all active inventory items must be counted before closing this shift';
  end if;

  if not exists (select 1 from journal_entries where shift_id = p_shift_id) then
    raise exception 'at least one journal entry is required before closing this shift';
  end if;

  select jsonb_build_object(
    'shift', to_jsonb(v_shift),
    'attendance', coalesce((
      select jsonb_agg(jsonb_build_object(
        'employee_id', grouped.employee_id,
        'employee_name', e.full_name,
        'status', grouped.status,
        'note', grouped.note,
        'role', grouped.assignment_role
      ) order by
        case grouped.assignment_role
          when 'bar_manager' then 0
          when 'bartender' then 1
          when 'area_supervisor' then 2
          when 'area_manager' then 3
        end,
        e.full_name
      )
      from (
        select distinct on (sa.employee_id)
          sa.employee_id,
          sa.assignment_role,
          ar.status,
          ar.note
        from shift_assignments sa
        left join attendance_records ar on ar.shift_assignment_id = sa.id
        where sa.shift_id in (p_shift_id, v_opening_shift_id)
        order by sa.employee_id, (ar.status is not null) desc, sa.created_at
      ) grouped
      join employees e on e.id = grouped.employee_id
    ), '[]'::jsonb),
    'journal_entries', coalesce((
      select jsonb_agg(jsonb_build_object(
        'category', je.category,
        'description', je.description,
        'quantity', je.quantity,
        'requires_follow_up', je.requires_follow_up,
        'author_id', je.author,
        'created_at', je.created_at
      ))
      from journal_entries je
      where je.shift_id = p_shift_id
    ), '[]'::jsonb),
    'inventory_counts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'item_name', ii.name,
        'unit', ii.unit,
        'quantity_counted', ic.quantity_counted,
        'kept_as_stock', ic.kept_as_stock,
        'previous_quantity', prev.quantity_counted,
        'unit_price', coalesce(ii.avg_cost, ii.unit_price),
        'received_quantity', rcv.qty,
        'used_quantity', case
          when prev.quantity_counted is not null then prev.quantity_counted + coalesce(rcv.qty, 0) - ic.quantity_counted
          else null
        end,
        'cost', case
          when prev.quantity_counted is not null and coalesce(ii.avg_cost, ii.unit_price) is not null
            then (prev.quantity_counted + coalesce(rcv.qty, 0) - ic.quantity_counted) * coalesce(ii.avg_cost, ii.unit_price)
          else null
        end
      ) order by coalesce(pc.sort_order, 999), ii.display_order nulls last, ii.name)
      from inventory_counts ic
      join inventory_items ii on ii.id = ic.inventory_item_id
      left join product_categories pc on pc.id = ii.category_id
      left join lateral (
        select ic2.quantity_counted, ic2.created_at
        from inventory_counts ic2
        where ic2.inventory_item_id = ic.inventory_item_id
          and ic2.created_at < ic.created_at
        order by ic2.created_at desc
        limit 1
      ) prev on true
      left join lateral (
        -- Goods received between the previous count and this one (recorded
        -- by receive_purchase_order_with_costs), so they don't look like
        -- negative use.
        select sum(r.received_quantity) as qty
        from inventory_cost_receipts r
        where r.inventory_item_id = ic.inventory_item_id
          and r.created_at > prev.created_at
          and r.created_at <= ic.created_at
      ) rcv on true
      where ic.shift_id = p_shift_id
    ), '[]'::jsonb)
  ) into v_snapshot;

  insert into shift_reports (shift_id, generated_by, generated_at, snapshot)
  values (p_shift_id, auth.uid(), now(), v_snapshot)
  on conflict (shift_id) do update
    set generated_by = excluded.generated_by,
        generated_at = excluded.generated_at,
        snapshot = excluded.snapshot
  returning * into v_report;

  update shifts set status = 'completed' where id = p_shift_id;

  return v_report;
end;
$$;

create or replace function refresh_shift_report_consumption(p_shift_id uuid)
returns shift_reports
language plpgsql
security definer
set search_path = public
as $$
declare
  v_report shift_reports;
begin
  if (current_app_role() in ('shift_manager', 'bar_manager', 'administrator')) is not true then
    raise exception 'only managers can refresh a report';
  end if;

  if not exists (select 1 from shift_reports where shift_id = p_shift_id) then
    raise exception 'shift % has no closing report to refresh', p_shift_id;
  end if;

  update shift_reports
  set snapshot = jsonb_set(
        snapshot,
        '{inventory_counts}',
        coalesce((
          select jsonb_agg(jsonb_build_object(
            'item_name', ii.name,
            'unit', ii.unit,
            'quantity_counted', ic.quantity_counted,
            'kept_as_stock', ic.kept_as_stock,
            'previous_quantity', prev.quantity_counted,
            'unit_price', coalesce(ii.avg_cost, ii.unit_price),
            'received_quantity', rcv.qty,
            'used_quantity', case
              when prev.quantity_counted is not null then prev.quantity_counted + coalesce(rcv.qty, 0) - ic.quantity_counted
              else null
            end,
            'cost', case
              when prev.quantity_counted is not null and coalesce(ii.avg_cost, ii.unit_price) is not null
                then (prev.quantity_counted + coalesce(rcv.qty, 0) - ic.quantity_counted) * coalesce(ii.avg_cost, ii.unit_price)
              else null
            end
          ))
          from inventory_counts ic
          join inventory_items ii on ii.id = ic.inventory_item_id
          left join lateral (
            select ic2.quantity_counted, ic2.created_at
            from inventory_counts ic2
            where ic2.inventory_item_id = ic.inventory_item_id
              and ic2.created_at < ic.created_at
            order by ic2.created_at desc
            limit 1
          ) prev on true
      left join lateral (
        -- Goods received between the previous count and this one (recorded
        -- by receive_purchase_order_with_costs), so they don't look like
        -- negative use.
        select sum(r.received_quantity) as qty
        from inventory_cost_receipts r
        where r.inventory_item_id = ic.inventory_item_id
          and r.created_at > prev.created_at
          and r.created_at <= ic.created_at
      ) rcv on true
          where ic.shift_id = p_shift_id
        ), '[]'::jsonb)
      ),
      updated_at = now(),
      updated_by = auth.uid()
  where shift_id = p_shift_id
  returning * into v_report;

  return v_report;
end;
$$;

create or replace function correct_shift_inventory_count(
  p_shift_id uuid,
  p_inventory_item_id uuid,
  p_new_quantity numeric
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item_name text;
  v_unit_price numeric;
  v_ideal numeric;
  v_min numeric;
  v_unit_type inventory_unit_type;
  v_units_per_box integer;
  v_batch numeric;
  v_count_id uuid;
  v_newer_exists boolean;
  v_outstanding numeric;
  v_new_qty numeric;
  v_flagged jsonb := '[]'::jsonb;
  v_po record;
  v_result jsonb;
begin
  if (current_app_role() in ('shift_manager', 'bar_manager', 'administrator')) is not true then
    raise exception 'only managers can correct an inventory count';
  end if;

  if not exists (select 1 from shift_reports where shift_id = p_shift_id) then
    raise exception 'shift % has no closing report to correct', p_shift_id;
  end if;

  select id into v_count_id
  from inventory_counts
  where shift_id = p_shift_id and inventory_item_id = p_inventory_item_id;

  if v_count_id is null then
    raise exception 'no inventory count recorded for this item on this shift';
  end if;

  select exists (
    select 1 from inventory_counts
    where inventory_item_id = p_inventory_item_id
      and created_at > (select created_at from inventory_counts where id = v_count_id)
  ) into v_newer_exists;

  if v_newer_exists then
    raise exception 'a more recent count already exists for this item -- correct that one instead';
  end if;

  update inventory_counts
  set quantity_counted = p_new_quantity
  where id = v_count_id;

  select name, coalesce(avg_cost, unit_price), ideal_quantity, minimum_quantity, unit_type, units_per_box
  into v_item_name, v_unit_price, v_ideal, v_min, v_unit_type, v_units_per_box
  from inventory_items
  where id = p_inventory_item_id;

  v_batch := case when v_unit_type = 'box' then v_units_per_box else 1 end;

  update shift_reports
  set snapshot = jsonb_set(
        snapshot,
        '{inventory_counts}',
        (
          select jsonb_agg(
            case when elem->>'item_name' = v_item_name then
              jsonb_build_object(
                'item_name', v_item_name,
                'unit', elem->'unit',
                'quantity_counted', p_new_quantity,
                'previous_quantity', elem->'previous_quantity',
                'received_quantity', elem->'received_quantity',
                'unit_price', v_unit_price,
                'used_quantity', case
                  when jsonb_typeof(elem->'previous_quantity') = 'number'
                    then (elem->>'previous_quantity')::numeric + coalesce((elem->>'received_quantity')::numeric, 0) - p_new_quantity
                  else null
                end,
                'cost', case
                  when jsonb_typeof(elem->'previous_quantity') = 'number' and v_unit_price is not null
                    then ((elem->>'previous_quantity')::numeric + coalesce((elem->>'received_quantity')::numeric, 0) - p_new_quantity) * v_unit_price
                  else null
                end
              )
            else elem
            end
          )
          from jsonb_array_elements(snapshot->'inventory_counts') elem
        )
      ),
      updated_at = now(),
      updated_by = auth.uid()
  where shift_id = p_shift_id;

  for v_po in
    select poi.id as item_id, po.status, po.order_number, s.name as supplier_name
    from purchase_order_items poi
    join purchase_orders po on po.id = poi.purchase_order_id
    join suppliers s on s.id = po.supplier_id
    where poi.inventory_item_id = p_inventory_item_id
      and po.created_from_shift_id = p_shift_id
  loop
    if v_po.status = 'draft' then
      select coalesce(sum(poi2.quantity), 0) into v_outstanding
      from purchase_order_items poi2
      join purchase_orders po2 on po2.id = poi2.purchase_order_id
      where poi2.inventory_item_id = p_inventory_item_id and po2.status = 'ordered';

      if v_min is not null and v_ideal is not null and (p_new_quantity + v_outstanding) < v_min then
        v_new_qty := ceil((v_ideal - p_new_quantity - v_outstanding) / v_batch) * v_batch;
      else
        v_new_qty := 0;
      end if;

      if v_new_qty > 0 then
        update purchase_order_items set quantity = v_new_qty where id = v_po.item_id;
      else
        delete from purchase_order_items where id = v_po.item_id;
      end if;
    else
      v_flagged := v_flagged || jsonb_build_object(
        'order_number', v_po.order_number,
        'supplier_name', v_po.supplier_name,
        'status', v_po.status
      );
    end if;
  end loop;

  select jsonb_build_object(
    'item_name', v_item_name,
    'new_quantity', p_new_quantity,
    'flagged_orders', v_flagged
  ) into v_result;

  return v_result;
end;
$$;
