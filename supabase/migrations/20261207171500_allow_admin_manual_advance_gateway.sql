-- Allow the admin-created preorder flow to mark manually recorded advances.
-- This is an internal marker, not a third-party payment gateway.
alter table public.order_items
  drop constraint if exists order_items_advance_payment_gateway_check;

alter table public.order_items
  add constraint order_items_advance_payment_gateway_check
  check (
    advance_payment_gateway is null
    or advance_payment_gateway = any (
      array['dynamic_qr','fonepay','esewa','khalti','other','admin_manual']::text[]
    )
  );
