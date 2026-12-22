-- =====================================================================
-- بيت الممبار — إعداد الأمان لقاعدة البيانات (Supabase)
-- شغّله مرة واحدة من: Supabase Dashboard → SQL Editor → New query → Run
-- آمن لو اتشغّل أكتر من مرة.
-- =====================================================================

-- 1) هل المستخدم الحالي أدمن؟ (الصلاحية بتتخزن في app_metadata، والعميل مقدرش يعدّلها)
create or replace function public.is_admin()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select coalesce((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin', false);
$$;
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated;

-- 2) تنضيف أي سياسات قديمة (كانت مفتوحة للكل) وتفعيل RLS
do $$
declare r record;
begin
  for r in
    select schemaname, tablename, policyname from pg_policies
    where schemaname = 'public'
      and tablename in ('products','coupons','customers','orders','order_items','order_messages','categories')
  loop
    execute format('drop policy %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;
end $$;

alter table public.products       enable row level security;
alter table public.coupons        enable row level security;
alter table public.customers      enable row level security;
alter table public.orders         enable row level security;
alter table public.order_items    enable row level security;
alter table public.order_messages enable row level security;
alter table public.categories     enable row level security;

revoke all on public.products, public.coupons, public.customers,
              public.orders, public.order_items, public.order_messages, public.categories
  from anon, authenticated;

-- 3) المنيو: القراءة للكل، والتعديل للأدمن بس
grant select on public.products to anon, authenticated;
create policy products_public_read on public.products
  for select to anon, authenticated using (true);

grant select on public.categories to anon, authenticated;
create policy categories_public_read on public.categories
  for select to anon, authenticated using (true);
create policy categories_admin_write on public.categories
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

grant select, insert, update, delete on
  public.products, public.coupons, public.customers,
  public.orders, public.order_items, public.order_messages, public.categories
  to authenticated;

create policy products_admin_write on public.products
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy coupons_admin_all on public.coupons
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy customers_admin_all on public.customers
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy orders_admin_all on public.orders
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy order_items_admin_all on public.order_items
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy order_messages_admin_all on public.order_messages
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- 4) حدود منطقية للسعر
do $$
begin
  alter table public.products
    add constraint products_price_sane check (price is null or (price >= 0 and price <= 100000));
exception when duplicate_object then null;
end $$;

-- 5) التحقق من الكوبون (من غير ما الجدول نفسه يتفتح للزوار)
create or replace function public.check_coupon(p_code text)
returns table (discount_type text, discount_value numeric)
language plpgsql stable security definer
set search_path = public
as $$
begin
  return query
    select c.discount_type::text, c.discount_value::numeric
    from public.coupons c
    where upper(c.code) = upper(btrim(coalesce(p_code, '')))
      and c.active
      and (c.max_uses is null or c.used_count < c.max_uses)
    limit 1;
end $$;

-- 6) إنشاء الطلب: كل الحسابات على السيرفر (الأسعار من الجدول مش من المتصفح)
create or replace function public.create_order(
  p_name    text,
  p_phone   text,
  p_type    text,
  p_address text,
  p_notes   text,
  p_coupon  text,
  p_items   jsonb
) returns text
language plpgsql security definer
set search_path = public
as $$
declare
  v_name     text := btrim(coalesce(p_name, ''));
  v_digits   text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_phone    text;
  v_notes    text := left(btrim(coalesce(p_notes, '')), 500);
  v_address  text;
  v_lat      numeric;
  v_lng      numeric;
  v_subtotal numeric := 0;
  v_discount numeric := 0;
  v_order    public.orders.id%type;
  v_item     jsonb;
  v_prod     public.products%rowtype;
  v_qty      numeric;
  v_cp       public.coupons%rowtype;
  v_recent   int;
begin
  if char_length(v_name) < 2 or char_length(v_name) > 60 then
    raise exception 'invalid_name';
  end if;

  if v_digits !~ '^(00966|966|0)?5[0-9]{8}$' then
    raise exception 'invalid_phone';
  end if;
  v_phone := '0' || right(v_digits, 9);

  if p_type not in ('delivery', 'pickup') then
    raise exception 'invalid_type';
  end if;

  if p_type = 'pickup' then
    v_address := 'استلام من المحل';
  else
    if coalesce(p_address, '') !~ '^https://www\.google\.com/maps\?q=-?[0-9]{1,3}(\.[0-9]+)?,-?[0-9]{1,3}(\.[0-9]+)?$' then
      raise exception 'invalid_location';
    end if;
    v_lat := split_part(split_part(p_address, 'q=', 2), ',', 1)::numeric;
    v_lng := split_part(split_part(p_address, 'q=', 2), ',', 2)::numeric;
    if v_lat not between 24.35 and 25.10 or v_lng not between 46.35 and 47.15 then
      raise exception 'outside_riyadh';
    end if;
    v_address := p_address;
  end if;

  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) not between 1 and 40 then
    raise exception 'invalid_items';
  end if;

  -- حد الطلبات: 5 طلبات في الساعة لكل رقم
  select count(*) into v_recent from public.orders
   where customer_phone = v_phone and created_at > now() - interval '1 hour';
  if v_recent >= 5 then
    raise exception 'too_many_orders';
  end if;

  -- حساب الأصناف بأسعار الجدول
  for v_item in select * from jsonb_array_elements(p_items) loop
    select * into v_prod from public.products where id::text = (v_item ->> 'id');
    if not found or v_prod.price is null or not v_prod.available then
      raise exception 'invalid_product';
    end if;

    begin
      v_qty := (v_item ->> 'qty')::numeric;
    exception when others then
      raise exception 'invalid_qty';
    end;
    if v_qty is null or v_qty <= 0 or v_qty > 50 then
      raise exception 'invalid_qty';
    end if;
    if v_prod.unit = 'كيلو' then
      if (v_qty * 4) <> trunc(v_qty * 4) then raise exception 'invalid_qty'; end if;
    else
      if v_qty <> trunc(v_qty) then raise exception 'invalid_qty'; end if;
    end if;

    v_subtotal := v_subtotal + v_prod.price * v_qty;
  end loop;

  -- الكوبون
  if btrim(coalesce(p_coupon, '')) <> '' then
    select * into v_cp from public.coupons
     where upper(code) = upper(btrim(p_coupon)) and active
     for update;
    if not found then raise exception 'invalid_coupon'; end if;
    if v_cp.max_uses is not null and v_cp.used_count >= v_cp.max_uses then
      raise exception 'coupon_exhausted';
    end if;
    v_discount := case when v_cp.discount_type = 'percent'
                       then v_subtotal * v_cp.discount_value / 100
                       else v_cp.discount_value end;
    v_discount := round(least(v_discount, v_subtotal), 2);
    update public.coupons set used_count = used_count + 1 where id = v_cp.id;
  end if;

  insert into public.orders
    (customer_name, customer_phone, customer_address, order_type, notes,
     coupon_code, discount, subtotal, total, status)
  values
    (v_name, v_phone, v_address, p_type, nullif(v_notes, ''),
     case when v_cp.id is not null then v_cp.code else null end,
     v_discount, v_subtotal, v_subtotal - v_discount, 'pending')
  returning id into v_order;

  for v_item in select * from jsonb_array_elements(p_items) loop
    select * into v_prod from public.products where id::text = (v_item ->> 'id');
    v_qty := (v_item ->> 'qty')::numeric;
    insert into public.order_items
      (order_id, product_id, product_name, unit, price, quantity, subtotal)
    values
      (v_order, v_prod.id, v_prod.name, v_prod.unit, v_prod.price, v_qty, v_prod.price * v_qty);
  end loop;

  return v_order::text;
end $$;

-- 7) متابعة العميل لطلباته (رقم الطلب نفسه هو السر — UUID مش بيتخمّن)
create or replace function public.get_my_orders(p_ids text[])
returns table (id text, status text, total numeric, order_type text, created_at timestamptz)
language sql stable security definer
set search_path = public
as $$
  select o.id::text, o.status::text, o.total::numeric, o.order_type::text, o.created_at
  from public.orders o
  where o.id::text = any (p_ids[1:30])
  order by o.created_at desc;
$$;

create or replace function public.get_order_messages(p_order text)
returns table (sender text, message text, created_at timestamptz)
language sql stable security definer
set search_path = public
as $$
  select m.sender::text, m.message::text, m.created_at
  from public.order_messages m
  where m.order_id::text = p_order
  order by m.created_at;
$$;

create or replace function public.send_customer_message(p_order text, p_message text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_id  public.orders.id%type;
  v_msg text := left(btrim(coalesce(p_message, '')), 500);
  v_cnt int;
begin
  if v_msg = '' then raise exception 'empty_message'; end if;
  select id into v_id from public.orders where id::text = p_order;
  if not found then raise exception 'invalid_order'; end if;
  select count(*) into v_cnt from public.order_messages
   where order_id = v_id and sender = 'customer';
  if v_cnt >= 30 then raise exception 'too_many_messages'; end if;
  insert into public.order_messages (order_id, sender, message) values (v_id, 'customer', v_msg);
end $$;

revoke all on function public.check_coupon(text), public.create_order(text,text,text,text,text,text,jsonb),
  public.get_my_orders(text[]), public.get_order_messages(text), public.send_customer_message(text,text)
  from public;
grant execute on function public.check_coupon(text), public.create_order(text,text,text,text,text,text,jsonb),
  public.get_my_orders(text[]), public.get_order_messages(text), public.send_customer_message(text,text)
  to anon, authenticated;

-- 8) خلّي حسابك أدمن (بعد ما تعمل المستخدم من Authentication → Users → Add user)
--    غيّر الإيميل لو لزم، وشغّل السطر ده:
update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
 where email = 'mr.malikelbialy@gmail.com';
