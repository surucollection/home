-- Preserve the existing customer preorder discount snapshot (fixed at 5%).
-- Only admin_create_order accepts a caller-provided preorder_discount_percent.

DO $patch$
DECLARE v_def text; v_old text;
BEGIN
  v_def := pg_get_functiondef('public.place_preorder_order(jsonb,jsonb,text,text,text)'::regprocedure);
  v_old := 'unit_price,total_price,is_preorder,preorder_discount,advance_amount,balance_amount,preorder_status,preorder_balance_method';
  IF position(v_old in v_def)=0 THEN RAISE EXCEPTION 'place_preorder_order item columns not found'; END IF;
  v_def := replace(v_def,v_old,'unit_price,total_price,is_preorder,preorder_discount,preorder_discount_percent,advance_amount,balance_amount,preorder_status,preorder_balance_method');
  v_old := 'v_qty,v_product.price,v_final_line,true,v_discount,v_advance,v_balance,''awaiting_advance'',p_balance_method';
  IF position(v_old in v_def)=0 THEN RAISE EXCEPTION 'place_preorder_order item values not found'; END IF;
  v_def := replace(v_def,v_old,'v_qty,v_product.price,v_final_line,true,v_discount,5,v_advance,v_balance,''awaiting_advance'',p_balance_method');
  EXECUTE v_def;

  v_def := pg_get_functiondef('public.finalize_preorder_payment_intent(uuid,uuid)'::regprocedure);
  v_old := 'unit_price,total_price,is_preorder,preorder_discount,advance_amount,';
  IF position(v_old in v_def)=0 THEN RAISE EXCEPTION 'finalize preorder item columns not found'; END IF;
  v_def := replace(v_def,v_old,'unit_price,total_price,is_preorder,preorder_discount,preorder_discount_percent,advance_amount,');
  v_old := '(v_intent.total_amount-coalesce(v_intent.shipping_fee,0)),true,v_discount,v_intent.advance_amount,';
  IF position(v_old in v_def)=0 THEN RAISE EXCEPTION 'finalize preorder item values not found'; END IF;
  v_def := replace(v_def,v_old,'(v_intent.total_amount-coalesce(v_intent.shipping_fee,0)),true,v_discount,5,v_intent.advance_amount,');
  EXECUTE v_def;
END
$patch$;
