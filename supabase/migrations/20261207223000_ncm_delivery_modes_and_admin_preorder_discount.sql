-- Persist the customer's/admin's NCM delivery mode and allow admin-created preorder discounts per line.
-- NCM delivery mode values stored on orders: Door2Door or Branch2Branch.
-- The NCM rate cache stores the provider's matching values: Pickup/Collect or B2B.

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS preorder_discount_percent numeric(5,2) NOT NULL DEFAULT 0;

ALTER TABLE public.order_items
  DROP CONSTRAINT IF EXISTS order_items_preorder_discount_percent_check;
ALTER TABLE public.order_items
  ADD CONSTRAINT order_items_preorder_discount_percent_check
  CHECK (preorder_discount_percent >= 0 AND preorder_discount_percent <= 100);

UPDATE public.order_items
SET preorder_discount_percent = CASE
  WHEN is_preorder AND total_price + coalesce(preorder_discount,0) > 0
    THEN round(coalesce(preorder_discount,0) / (total_price + coalesce(preorder_discount,0)) * 100, 2)
  ELSE 0
END
WHERE preorder_discount_percent = 0;

DO $migration$
DECLARE
  v_def text;
  v_old text;
BEGIN
  -- Customer checkout: save the selection and use the matching NCM rate cache entry.
  v_def := pg_get_functiondef('public.place_order(jsonb,jsonb,text,text,text,text)'::regprocedure);

  v_old := 'v_total numeric(12,2); v_ncm_destination_branch text; v_coupon public.discount_coupons%rowtype;';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'place_order declaration pattern not found'; END IF;
  v_def := replace(v_def, v_old,
    'v_total numeric(12,2); v_ncm_destination_branch text; v_ncm_delivery_type text := ''Door2Door''; v_rate_delivery_type text; v_coupon public.discount_coupons%rowtype;');

  v_old := 'v_ncm_destination_branch:=nullif(trim(p_customer->>''ncm_destination_branch''),'''');';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'place_order branch assignment pattern not found'; END IF;
  v_def := replace(v_def, v_old, v_old || E'\n v_ncm_delivery_type:=coalesce(nullif(trim(p_customer->>''ncm_delivery_type''),''''),''Door2Door'');\n v_rate_delivery_type:=case v_ncm_delivery_type when ''Door2Door'' then ''Pickup/Collect'' when ''Branch2Branch'' then ''B2B'' else null end;\n if v_rate_delivery_type is null then raise exception ''Invalid NCM delivery option''; end if;');

  v_old := 'postal_code,ncm_destination_branch,payment_method,customer_note';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'place_order insert columns pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'postal_code,ncm_destination_branch,ncm_delivery_type,payment_method,customer_note');

  v_old := 'nullif(trim(p_customer->>''postal_code''),''''),v_ncm_destination_branch,p_payment_method,p_customer_note';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'place_order insert values pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'nullif(trim(p_customer->>''postal_code''),''''),v_ncm_destination_branch,v_ncm_delivery_type,p_payment_method,p_customer_note');

  v_old := 'r.delivery_type=''Pickup/Collect''';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'place_order rate type pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'r.delivery_type=v_rate_delivery_type');
  EXECUTE v_def;

  -- Admin-created preorders: only the admin-guarded RPC accepts the custom percentage.
  v_def := pg_get_functiondef('public.admin_create_order(uuid,jsonb,jsonb,text,text,text,text,boolean,text,boolean,numeric,text,text)'::regprocedure);

  v_old := 'v_preorder_discount numeric(12,2);';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin preorder discount declaration pattern not found'; END IF;
  v_def := replace(v_def, v_old, v_old || E'\n  v_preorder_discount_percent numeric(5,2);');

  v_old := 'v_ncm_destination_branch text;';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin NCM declaration pattern not found'; END IF;
  v_def := replace(v_def, v_old, v_old || E'\n  v_ncm_delivery_type text := ''Door2Door'';\n  v_rate_delivery_type text;');

  v_old := 'v_ncm_destination_branch := nullif(trim(p_customer->>''ncm_destination_branch''),'''');';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin branch assignment pattern not found'; END IF;
  v_def := replace(v_def, v_old, v_old || E'\n  v_ncm_delivery_type := coalesce(nullif(trim(p_customer->>''ncm_delivery_type''),''''),''Door2Door'');\n  v_rate_delivery_type := case v_ncm_delivery_type when ''Door2Door'' then ''Pickup/Collect'' when ''Branch2Branch'' then ''B2B'' else null end;\n  if v_rate_delivery_type is null then raise exception ''Invalid NCM delivery option''; end if;');

  v_old := 'ncm_destination_branch,payment_method,customer_note,';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin order insert columns pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'ncm_destination_branch,ncm_delivery_type,payment_method,customer_note,');

  v_old := 'v_ncm_destination_branch,lower(trim(p_payment_method)),';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin order insert values pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'v_ncm_destination_branch,v_ncm_delivery_type,lower(trim(p_payment_method)),');

  v_old := 'v_preorder_discount := round(v_regular_line*0.05);';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin preorder calculation pattern not found'; END IF;
  v_def := replace(v_def, v_old,
    E'v_preorder_discount_percent := coalesce(nullif(v_item->>''preorder_discount_percent'','''')::numeric,5);\n      if v_preorder_discount_percent < 0 or v_preorder_discount_percent > 100 then\n        raise exception ''Preorder discount must be between 0 and 100 percent'';\n      end if;\n      v_preorder_discount := round(v_regular_line*v_preorder_discount_percent/100);');

  v_old := 'unit_price,total_price,is_preorder,preorder_discount,advance_amount,';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin preorder insert columns pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'unit_price,total_price,is_preorder,preorder_discount,preorder_discount_percent,advance_amount,');

  v_old := 'true,v_preorder_discount,';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin preorder insert values pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'true,v_preorder_discount,v_preorder_discount_percent,');

  v_old := 'r.delivery_type=''Pickup/Collect''';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin rate type pattern not found'; END IF;
  v_def := replace(v_def, v_old, 'r.delivery_type=v_rate_delivery_type');

  -- Preload the NCM rate for prepaid orders and for NCM orders with preorder lines.
  v_old := 'v_total := v_product_total;' || chr(10) || chr(10) || '  if v_has_preorder';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin shipping insertion point not found'; END IF;
  v_def := replace(v_def, v_old,
    E'v_total := v_product_total;\n\n  if coalesce(lower(trim(p_customer->>''fulfillment_type'')),''ncm'')=''ncm'' then\n    if v_ncm_destination_branch is null then raise exception ''Please select an NCM delivery branch''; end if;\n    select round(coalesce(r.ncm_charge,0)) into v_shipping_fee\n      from public.ncm_delivery_rate_cache r\n     where upper(trim(r.origin_branch))=''GAUR''\n       and upper(trim(r.destination_branch))=upper(trim(v_ncm_destination_branch))\n       and r.delivery_type=v_rate_delivery_type\n       and r.expires_at>now()\n     order by r.fetched_at desc limit 1;\n    if not found then raise exception ''NCM delivery rate is unavailable for the selected branch and delivery option''; end if;\n  end if;\n\n  if v_has_preorder');

  -- The delivery quote is the NCM rate itself; no extra local NPR 15 charge is added.
  v_old := 'coalesce(r.ncm_charge,0)+coalesce(r.door_pickup_charge,15)';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin legacy delivery fee expression not found'; END IF;
  v_def := replace(v_def, v_old, 'coalesce(r.ncm_charge,0)');

  v_old := 'if v_amount_paid > v_total then';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'admin total normalization point not found'; END IF;
  v_def := replace(v_def, v_old,
    E'if coalesce(lower(trim(p_customer->>''fulfillment_type'')),''ncm'')=''ncm'' then\n    if coalesce(v_coupon.free_shipping,false) then\n      v_shipping_fee := 0;\n      v_advance_required := 0;\n    end if;\n    v_total := v_product_total + v_shipping_fee;\n  end if;\n\n  ' || v_old);
  EXECUTE v_def;

  -- Align customer checkout's shipping calculation with the quote returned by NCM.
  v_def := pg_get_functiondef('public.place_order(jsonb,jsonb,text,text,text,text)'::regprocedure);
  v_old := 'coalesce(r.ncm_charge,0)+coalesce(r.door_pickup_charge,15)';
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'place_order legacy delivery fee expression not found'; END IF;
  v_def := replace(v_def, v_old, 'coalesce(r.ncm_charge,0)');
  EXECUTE v_def;
END
$migration$;
