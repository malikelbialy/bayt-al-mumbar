-- =====================================================================
-- بيت الممبار — إعداد قاعدة البيانات والأمان والشات (Supabase)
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
      and tablename in ('products','coupons','customers','orders','order_items','order_messages','categories',
                        'chats','chat_messages','shop_presence','rate_hits','pickup_point','order_photos',
                        'sms_quota','phone_codes')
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

-- 5) حد استخدام لكل شبكة (ضد الطلبات والرسايل الوهمية). عنوان الشبكة بيتخزن بصمة بس، ويتمسح بعد يوم
create table if not exists public.rate_hits (
  bucket text        not null,
  hit_at timestamptz not null default now()
);
create index if not exists rate_hits_bucket_idx on public.rate_hits (bucket, hit_at);
alter table public.rate_hits enable row level security;
revoke all on public.rate_hits from anon, authenticated;

create or replace function public.client_network()
returns text
language plpgsql stable
set search_path = public
as $$
declare
  v_headers json := nullif(current_setting('request.headers', true), '')::json;
  v_ip      inet;
begin
  v_ip := coalesce(v_headers ->> 'cf-connecting-ip',
                   nullif(btrim(split_part(v_headers ->> 'x-forwarded-for', ',', 1)), ''))::inet;
  -- الجهاز الواحد في IPv6 بياخد عناوين كتير جوّه نفس الـ /64
  if family(v_ip) = 6 then
    return host(network(set_masklen(v_ip, 64)));
  end if;
  return host(v_ip);
exception when others then
  return null;
end $$;

create or replace function public.rate_limit(p_action text, p_max int, p_window interval)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_network text := public.client_network();
  v_bucket  text;
begin
  if v_network is null then return; end if;
  v_bucket := p_action || ':' || encode(sha256(convert_to(v_network, 'UTF8')), 'hex');
  perform pg_advisory_xact_lock(hashtextextended(v_bucket, 0));
  if (select count(*) from public.rate_hits
       where bucket = v_bucket and hit_at > now() - p_window) >= p_max then
    raise exception 'rate_limited';
  end if;
  insert into public.rate_hits (bucket) values (v_bucket);
  delete from public.rate_hits where hit_at < now() - interval '1 day';
end $$;

-- 6) الشات: محادثة واحدة لكل عميل مع المحل، مستقلة عن الطلبات
create table if not exists public.chats (
  id               uuid primary key default gen_random_uuid(),
  token_hash       text        not null unique,   -- بصمة سر الجهاز؛ السر نفسه مش بيتخزن هنا
  customer_name    text        not null check (char_length(customer_name) between 2 and 60),
  customer_phone   text        check (customer_phone ~ '^05[0-9]{8}$'),
  blocked          boolean     not null default false,
  last_message     text,
  last_sender      text,
  last_message_at  timestamptz,
  admin_unread     int         not null default 0,
  admin_read_at    timestamptz,
  customer_unread  int         not null default 0,
  customer_read_at timestamptz,
  created_at       timestamptz not null default now()
);
create index if not exists chats_last_message_idx on public.chats (last_message_at desc nulls last);

create table if not exists public.chat_messages (
  id         bigint generated always as identity primary key,
  chat_id    uuid        not null references public.chats (id) on delete cascade,
  sender     text        not null check (sender in ('customer', 'admin')),
  body       text        not null check (char_length(body) between 1 and 1000),
  order_id   uuid        references public.orders (id) on delete set null,
  client_id  uuid,       -- رقم من جهاز المرسل، يمنع تكرار الرسالة لو النت قطع
  created_at timestamptz not null default now(),
  unique (chat_id, client_id)
);
create index if not exists chat_messages_chat_idx on public.chat_messages (chat_id, id);
create index if not exists chat_messages_order_idx on public.chat_messages (order_id) where order_id is not null;

-- آخر نشاط للأدمن في اللوحة (عشان العميل يعرف لو حد موجود دلوقتي)
create table if not exists public.shop_presence (
  id             boolean primary key default true check (id),
  last_active_at timestamptz not null default to_timestamp(0)
);
insert into public.shop_presence default values on conflict do nothing;

-- الطلب بيشاور على محادثة نفس الجهاز، عشان المحل يقدر يكلّم صاحبه
alter table public.orders add column if not exists chat_id uuid references public.chats (id) on delete set null;
create index if not exists orders_chat_idx       on public.orders (chat_id) where chat_id is not null;
create index if not exists orders_created_idx    on public.orders (created_at desc);
create index if not exists order_items_order_idx on public.order_items (order_id);

alter table public.chats         enable row level security;
alter table public.chat_messages enable row level security;
alter table public.shop_presence enable row level security;
revoke all on public.chats, public.chat_messages, public.shop_presence from anon, authenticated;

-- الأدمن بس، وعلى الأعمدة اللي اللوحة محتاجاها (بصمة السر مش بتتقري حتى من اللوحة)
grant select (id, customer_name, customer_phone, blocked, last_message, last_sender, last_message_at,
              admin_unread, admin_read_at, customer_unread, customer_read_at, created_at),
      update (blocked),
      delete
  on public.chats to authenticated;
grant select, insert (chat_id, sender, body, client_id) on public.chat_messages to authenticated;

drop policy if exists chats_admin_all on public.chats;
create policy chats_admin_all on public.chats
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists chat_messages_admin_read on public.chat_messages;
create policy chat_messages_admin_read on public.chat_messages
  for select to authenticated using (public.is_admin());
drop policy if exists chat_messages_admin_send on public.chat_messages;
create policy chat_messages_admin_send on public.chat_messages
  for insert to authenticated with check (public.is_admin() and sender = 'admin');

-- ملخص المحادثة وعدّاد غير المقروء بيتحدّثوا مع كل رسالة
create or replace function public.chat_on_message()
returns trigger
language plpgsql security definer
set search_path = public
as $$
begin
  update public.chats set
    last_message    = left(new.body, 140),
    last_sender     = new.sender,
    last_message_at = new.created_at,
    admin_unread    = admin_unread    + (new.sender = 'customer')::int,
    customer_unread = customer_unread + (new.sender = 'admin')::int
  where id = new.chat_id;
  return null;
end $$;
drop trigger if exists chat_on_message on public.chat_messages;
create trigger chat_on_message after insert on public.chat_messages
  for each row execute function public.chat_on_message();

create or replace function public.chat_token_hash(p_token text)
returns text
language plpgsql stable
set search_path = public
as $$
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_token';
  end if;
  return encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
end $$;

-- 7) التحقق من الكوبون (من غير ما الجدول نفسه يتفتح للزوار، ومع حد ضد تخمين الأكواد)
create or replace function public.check_coupon(p_code text)
returns table (discount_type text, discount_value numeric)
language plpgsql volatile security definer
set search_path = public
as $$
begin
  perform public.rate_limit('coupon', 30, interval '10 minutes');
  return query
    select c.discount_type::text, c.discount_value::numeric
    from public.coupons c
    where upper(c.code) = upper(btrim(coalesce(p_code, '')))
      and c.active
      and (c.max_uses is null or c.used_count < c.max_uses)
    limit 1;
end $$;

-- 8) موقع الاستلام، ووصف وصور مكان التوصيل
-- موقع الاستلام بيت، فمفيش زائر يقدر يقراه: بيطلع بس من get_my_orders لصاحب طلب استلام
create table if not exists public.pickup_point (
  id            boolean      primary key default true check (id),
  lat           numeric(9,6) not null check (lat between -90 and 90),
  lng           numeric(9,6) not null check (lng between -180 and 180),
  details       text         not null default '' check (char_length(details) <= 300),
  before_accept boolean      not null default false,   -- يظهر للعميل قبل ما المحل يقبل الطلب
  updated_at    timestamptz  not null default now()
);

alter table public.orders add column if not exists address_details text;
alter table public.orders add column if not exists client_id uuid;   -- رقم من جهاز العميل، يمنع تكرار الطلب لو النت قطع
create unique index if not exists orders_client_id_key on public.orders (client_id) where client_id is not null;

create table if not exists public.order_photos (
  order_id   uuid        not null references public.orders (id) on delete cascade,
  slot       smallint    not null check (slot between 1 and 3),
  image      bytea       not null check (octet_length(image) <= 400000),
  created_at timestamptz not null default now(),
  primary key (order_id, slot)
);
alter table public.order_photos alter column image set storage external;   -- JPEG مضغوط أصلًا
create index if not exists order_photos_created_idx on public.order_photos (created_at);

alter table public.pickup_point enable row level security;
alter table public.order_photos enable row level security;
revoke all on public.pickup_point, public.order_photos from anon, authenticated;
grant select, insert, update on public.pickup_point to authenticated;
drop policy if exists pickup_point_admin on public.pickup_point;
create policy pickup_point_admin on public.pickup_point
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- الصور مالهاش أي صلاحية مباشرة: الأدمن بيشوفها من الدالة دي بس
create or replace function public.admin_order_photos(p_order uuid)
returns text[]
language plpgsql stable security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not_admin' using errcode = '42501';
  end if;
  return coalesce((select array_agg(translate(encode(image, 'base64'), E'\n', '') order by slot)
                     from public.order_photos where order_id = p_order), '{}');
end $$;

-- 9) كود SMS لأول طلب من كل رقم: 100 كود مجاني من Authentica، وأول ما يخلصوا التأكيد بيتشال لوحده
create extension if not exists pg_net with schema extensions;

-- true الرقم متأكد، false التأكيد شغال بس الطلب عدّى من غيره، فاضي = التأكيد مش شغال
alter table public.orders add column if not exists phone_verified boolean;

create table if not exists public.sms_quota (
  id              boolean primary key default true check (id),   -- صف واحد، وكل update عليه لازمه where id (Supabase بيرفض غير كده)
  codes_left      int     not null default 100 check (codes_left >= 0),
  key_ok          boolean not null default false,
  key_error       text,
  balance_request bigint                          -- سؤال الرصيد اللي مستنيين رده من pg_net
);
insert into public.sms_quota default values on conflict do nothing;

create table if not exists public.phone_codes (
  id          bigint generated always as identity primary key,
  token_hash  text        not null,               -- بصمة سر الجهاز، زي الشات
  phone       text        not null,
  code_hash   text        not null,
  tries       int         not null default 0,
  request_id  bigint      not null,
  created_at  timestamptz not null default now(),
  verified_at timestamptz
);
create index if not exists phone_codes_device_idx on public.phone_codes (token_hash, phone);

alter table public.sms_quota   enable row level security;
alter table public.phone_codes enable row level security;
revoke all on public.sms_quota, public.phone_codes from anon, authenticated;

-- كيبورد عربي أو أوردو: ٠٥٠ و۰۵۰ بيبقوا 050
create or replace function public.latin_digits(p_text text)
returns text
language sql immutable
set search_path = public
as $$
  select translate(coalesce(p_text, ''), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789');
$$;

create or replace function public.saudi_mobile(p_phone text)
returns text
language plpgsql immutable
set search_path = public
as $$
declare
  v_digits text := regexp_replace(public.latin_digits(p_phone), '[^0-9]', '', 'g');
begin
  if v_digits !~ '^(00966|966|0)?5[0-9]{8}$' then
    raise exception 'invalid_phone';
  end if;
  return '0' || right(v_digits, 9);
end $$;

-- المكان الوحيد اللي بيكلّم Authentica: العنوان ثابت، والمفتاح بيتقري من Vault ساعتها بس.
-- من غير p_body بيسأل عن الرصيد. الرد بيوصل بعدين في net._http_response
create or replace function public.authentica(p_body jsonb default null)
returns bigint
language plpgsql security definer
set search_path = public
as $$
declare
  v_headers jsonb := jsonb_build_object('Content-Type', 'application/json', 'Accept', 'application/json',
    'X-Authorization', (select decrypted_secret from vault.decrypted_secrets where name = 'authentica_key'));
begin
  if p_body is null then
    return net.http_get('https://api.authentica.sa/api/v2/balance',
      headers := v_headers, timeout_milliseconds := 10000);
  end if;
  return net.http_post('https://api.authentica.sa/api/v2/send-otp',
    body := p_body, headers := v_headers, timeout_milliseconds := 10000);
end $$;

create or replace function public.sms_on()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (select 1 from public.sms_quota where key_ok and codes_left > 0);
$$;

-- بيقفل صف الرصيد (الإرسال واحد واحد) ويقرا آخر رد عن الرصيد الحقيقي، ولو خلص بيمسح المفتاح
create or replace function public.sms_refresh()
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_quota   public.sms_quota%rowtype;
  v_status  int;
  v_balance int;
begin
  select * into v_quota from public.sms_quota for update;
  if v_quota.balance_request is not null then
    select coalesce(status_code, 0), substring(content from '"balance"\s*:\s*"?(-?[0-9]{1,9})')::int
      into v_status, v_balance
      from net._http_response where id = v_quota.balance_request;
    if found then
      update public.sms_quota set
        balance_request = null,
        key_ok    = case when v_status = 200 then coalesce(v_balance, 1) > 0
                         when v_status in (401, 403) then false
                         else key_ok end,
        key_error = case when v_status in (401, 403) then 'bad_key'
                         when v_status <> 200 and not key_ok then 'unreachable'
                         when v_balance <= 0 then 'no_credit' end,
        -- الرصيد صفر من أول مرة = الحساب لسه ما اتفعّلش. صفر بعد ما اشتغلنا = المجاني خلص
        codes_left = case when v_status = 200 and v_balance > 0 then least(codes_left, v_balance)
                          when v_status = 200 and v_balance <= 0 and key_ok then 0
                          else codes_left end
      where id
      returning * into v_quota;
    end if;
  end if;
  if v_quota.codes_left = 0 then
    delete from vault.secrets where name = 'authentica_key';
  end if;
end $$;

create or replace function public.phone_is_verified(p_phone text, p_token text)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select p_token ~ '^[0-9a-f]{64}$' and exists (
    select 1 from public.phone_codes
     where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
       and phone = public.saudi_mobile(p_phone) and verified_at is not null);
$$;

-- لازم كود قبل الطلب ده؟ القرار هنا بس، مش في المتصفح. الطلب بيعدّي من غير كود لو:
-- الرقم متأكد، أو المجاني خلص، أو اتبعت 20 كود في اليوم (عشان محدش يخلّص الـ 100 مرة واحدة)،
-- أو Authentica نفسها فشلت مع العميل ده
create or replace function public.phone_code_needed(p_phone text, p_token text)
returns boolean
language plpgsql stable security definer
set search_path = public
as $$
declare
  v_phone text := public.saudi_mobile(p_phone);
begin
  if not public.sms_on() or public.phone_is_verified(v_phone, p_token) then
    return false;
  end if;
  if (select count(*) from public.phone_codes where created_at > now() - interval '1 day') >= 20 then
    return false;
  end if;
  return not exists (
    select 1
      from public.phone_codes c
      join net._http_response r on r.id = c.request_id
     where c.token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
       and c.phone = v_phone
       and c.created_at > now() - interval '30 minutes'
       and not coalesce(r.status_code between 200 and 299 and r.content ~ '"success"\s*:\s*true', false));
end $$;

-- wait = كام ثانية قبل ما ينفع كود جديد. لو في كود شغال مش بنبعت غيره إلا لو العميل طلب (p_again)
create or replace function public.phone_code_send(p_phone text, p_token text, p_again boolean default false)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_phone text := public.saudi_mobile(p_phone);
  v_hash  text := public.chat_token_hash(p_token);
  v_code  text := lpad((('x' || left(replace(gen_random_uuid()::text, '-', ''), 8))::bit(32)::bigint % 1000000)::text, 6, '0');
  v_last  public.phone_codes%rowtype;
  v_wait  int;
begin
  perform public.sms_refresh();
  if not public.phone_code_needed(v_phone, p_token) then
    return jsonb_build_object('needed', false);
  end if;

  select * into v_last from public.phone_codes
   where token_hash = v_hash and phone = v_phone order by id desc limit 1;
  v_wait := greatest(0, ceil(extract(epoch from v_last.created_at + interval '1 minute' - now())));
  if v_wait > 0 or (not p_again and v_last.tries < 5 and v_last.created_at > now() - interval '10 minutes') then
    return jsonb_build_object('needed', true, 'wait', v_wait);
  end if;

  if (select count(*) from public.phone_codes
       where phone = v_phone and created_at > now() - interval '1 day') >= 3 then
    raise exception 'too_many_codes';
  end if;
  perform public.rate_limit('sms', 6, interval '1 hour');

  insert into public.phone_codes (token_hash, phone, code_hash, request_id)
  values (v_hash, v_phone, encode(sha256(convert_to(v_code || v_hash, 'UTF8')), 'hex'),
    public.authentica(jsonb_build_object('method', 'sms', 'phone', '+966' || right(v_phone, 9), 'otp', v_code)));
  update public.sms_quota set codes_left = codes_left - 1, balance_request = public.authentica() where id;
  perform public.sms_refresh();                   -- لو ده كان آخر كود، المفتاح بيتمسح دلوقتي
  return jsonb_build_object('needed', true, 'wait', 60);
end $$;

create or replace function public.phone_code_check(p_phone text, p_token text, p_code text)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_phone text := public.saudi_mobile(p_phone);
  v_hash  text := public.chat_token_hash(p_token);
  v_code  text := regexp_replace(public.latin_digits(p_code), '[^0-9]', '', 'g');
  v_last  public.phone_codes%rowtype;
begin
  if public.phone_is_verified(v_phone, p_token) then
    return jsonb_build_object('verified', true);
  end if;
  select * into v_last from public.phone_codes
   where token_hash = v_hash and phone = v_phone
   order by id desc limit 1 for update;
  if v_last.id is null or v_last.created_at < now() - interval '10 minutes' then
    return jsonb_build_object('verified', false, 'expired', true);
  end if;
  if v_last.tries >= 5 then
    return jsonb_build_object('verified', false, 'left', 0);
  end if;

  -- الرسالة الأولى ممكن توصل بعد ما العميل طلب كود تاني، فأي كود لسه شغال بيتقبل
  update public.phone_codes set verified_at = now()
   where token_hash = v_hash and phone = v_phone and created_at > now() - interval '10 minutes'
     and code_hash = encode(sha256(convert_to(v_code || v_hash, 'UTF8')), 'hex');
  if found then
    return jsonb_build_object('verified', true);
  end if;
  update public.phone_codes set tries = tries + 1 where id = v_last.id;
  return jsonb_build_object('verified', false, 'left', 4 - v_last.tries);
end $$;

-- الأدمن بيلصق مفتاح Authentica من اللوحة: بيتخزن متشفّر في Vault، ومفيش دالة بترجّعه. فاضي = امسحه
create or replace function public.admin_set_sms_key(p_key text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_key text := btrim(coalesce(p_key, ''), E' "''\n\r\t');
begin
  if not public.is_admin() then
    raise exception 'not_admin' using errcode = '42501';
  end if;
  if v_key <> '' and (v_key !~ '^[!-~]+$' or length(v_key) not between 10 and 500) then
    raise exception 'invalid_key';
  end if;
  delete from vault.secrets where name = 'authentica_key';
  if v_key = '' then
    update public.sms_quota set key_ok = false, key_error = null, balance_request = null where id;
  else
    perform vault.create_secret(v_key, 'authentica_key');
    update public.sms_quota set key_ok = false, key_error = null, balance_request = public.authentica() where id;
  end if;
end $$;

create or replace function public.admin_sms_status()
returns jsonb
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not_admin' using errcode = '42501';
  end if;
  perform public.sms_refresh();
  return (select jsonb_build_object('left', codes_left, 'state',
    case when codes_left = 0 then 'finished'
         when key_ok then 'active'
         when balance_request is not null then 'checking'
         else coalesce(key_error, 'no_key') end)
    from public.sms_quota);
end $$;

-- 10) إنشاء الطلب: كل الحسابات على السيرفر (الأسعار من الجدول مش من المتصفح)
drop function if exists public.create_order(text, text, text, text, text, text, jsonb);
drop function if exists public.create_order(text, text, text, text, text, text, jsonb, text);
create or replace function public.create_order(
  p_name      text,
  p_phone     text,
  p_type      text,
  p_address   text,
  p_notes     text,
  p_coupon    text,
  p_items     jsonb,
  p_chat      text   default null,   -- سر الشات بتاع الجهاز، عشان المحل يقدر يكلّم صاحب الطلب
  p_details   text   default null,   -- وصف مكان التوصيل
  p_photos    text[] default null,   -- صور المكان (JPEG بصيغة base64)
  p_client_id uuid   default null    -- نفس الرقم مع إعادة المحاولة = نفس الطلب
) returns text
language plpgsql security definer
set search_path = public
as $$
declare
  v_name     text := btrim(coalesce(p_name, ''));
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
  v_chat     uuid;
  v_details  text;
  v_image    bytea;
begin
  -- الطلب وصل قبل كده والرد ضاع في السكة: نرجّع نفس الطلب بدل ما يتكرر
  if p_client_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
    select id into v_order from public.orders where client_id = p_client_id;
    if found then return v_order::text; end if;
  end if;

  if char_length(v_name) < 2 or char_length(v_name) > 60 then
    raise exception 'invalid_name';
  end if;

  v_phone := public.saudi_mobile(p_phone);

  if p_type not in ('delivery', 'pickup') then
    raise exception 'invalid_type';
  end if;

  if p_type = 'pickup' then
    v_address := 'استلام من البيت';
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

    v_details := btrim(coalesce(p_details, ''), E' \n\r\t');
    if char_length(v_details) not between 10 and 400 then
      raise exception 'invalid_details';
    end if;
    if coalesce(cardinality(p_photos), 0) not between 1 and 3 then
      raise exception 'missing_photos';
    end if;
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
  -- وحد لكل شبكة (رقم أكبر، عشان شبكات الجوال بيشترك فيها ناس كتير)
  perform public.rate_limit('order', 20, interval '1 hour');
  if public.phone_code_needed(v_phone, p_chat) then
    raise exception 'phone_not_verified';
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

  if p_chat ~ '^[0-9a-f]{64}$' then
    insert into public.chats (token_hash, customer_name, customer_phone)
    values (public.chat_token_hash(p_chat), v_name, v_phone)
    on conflict (token_hash) do update
      set customer_phone = coalesce(chats.customer_phone, excluded.customer_phone)
    returning id into v_chat;
  end if;

  insert into public.orders
    (customer_name, customer_phone, customer_address, order_type, notes,
     coupon_code, discount, subtotal, total, status, chat_id, address_details, client_id,
     phone_verified)
  values
    (v_name, v_phone, v_address, p_type, nullif(v_notes, ''),
     case when v_cp.id is not null then v_cp.code else null end,
     v_discount, v_subtotal, v_subtotal - v_discount, 'pending', v_chat, v_details, p_client_id,
     case when public.phone_is_verified(v_phone, p_chat) then true when public.sms_on() then false end)
  returning id into v_order;

  for v_item in select * from jsonb_array_elements(p_items) loop
    select * into v_prod from public.products where id::text = (v_item ->> 'id');
    v_qty := (v_item ->> 'qty')::numeric;
    insert into public.order_items
      (order_id, product_id, product_name, unit, price, quantity, subtotal)
    values
      (v_order, v_prod.id, v_prod.name, v_prod.unit, v_prod.price, v_qty, v_prod.price * v_qty);
  end loop;

  if p_type = 'delivery' then
    for v_slot in 1 .. cardinality(p_photos) loop
      v_image := null;
      if octet_length(p_photos[v_slot]) <= 540000 then
        begin
          v_image := decode(p_photos[v_slot], 'base64');
        exception when others then
          v_image := null;
        end;
      end if;
      if v_image is null or octet_length(v_image) not between 1000 and 400000
         or substring(v_image from 1 for 3) <> '\xffd8ff'::bytea then
        raise exception 'bad_photo';
      end if;
      insert into public.order_photos (order_id, slot, image) values (v_order, v_slot, v_image);
    end loop;
  end if;

  return v_order::text;
end $$;

-- 11) متابعة العميل لطلباته (رقم الطلب نفسه هو السر — UUID مش بيتخمّن)
drop function if exists public.get_my_orders(text[]);
create function public.get_my_orders(p_ids text[])
returns table (id text, status text, total numeric, discount numeric, order_type text,
               created_at timestamptz, items jsonb, pickup jsonb)
language sql stable security definer
set search_path = public
as $$
  select o.id::text, o.status::text, o.total::numeric, coalesce(o.discount, 0)::numeric,
         o.order_type::text, o.created_at,
         coalesce((select jsonb_agg(jsonb_build_object(
                            'name', i.product_name, 'unit', i.unit,
                            'qty', i.quantity, 'subtotal', i.subtotal) order by i.product_name)
                     from public.order_items i where i.order_id = o.id), '[]'::jsonb),
         -- موقع الاستلام لصاحب طلب استلام شغال بس، وبيختفي أول ما الطلب يخلص أو يترفض
         case when p.id and o.order_type = 'pickup'
                   and (o.status = 'accepted' or (o.status = 'pending' and p.before_accept))
              then jsonb_build_object('lat', p.lat, 'lng', p.lng, 'details', p.details) end
  from public.orders o
  left join public.pickup_point p on true
  where o.id = any (array(
    select x::uuid from unnest(p_ids[1:30]) as x
    where x ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))
  order by o.created_at desc;
$$;

-- 12) الشات من ناحية العميل. السر (64 حرف عشوائي) محفوظ على جهازه، وهو اللي بيفتح محادثته بس
create or replace function public.chat_send(
  p_token     text,
  p_body      text,
  p_client_id uuid,
  p_name      text default null,
  p_phone     text default null,
  p_order     uuid default null
) returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_hash   text := public.chat_token_hash(p_token);
  v_body   text := btrim(coalesce(p_body, ''), E' \n\r\t');
  v_name   text := btrim(coalesce(p_name, ''));
  v_phone  text;
  v_order  uuid;
  v_chat   public.chats%rowtype;
  v_msg    public.chat_messages%rowtype;
begin
  if p_client_id is null or v_body = '' then raise exception 'empty_message'; end if;
  if char_length(v_body) > 1000 then raise exception 'message_too_long'; end if;
  if btrim(coalesce(p_phone, '')) <> '' then
    v_phone := public.saudi_mobile(p_phone);
  end if;

  select * into v_chat from public.chats where token_hash = v_hash for update;
  if not found then
    if char_length(v_name) not between 2 and 60 then raise exception 'invalid_name'; end if;
    perform public.rate_limit('chat', 10, interval '1 hour');
    insert into public.chats (token_hash, customer_name, customer_phone)
    values (v_hash, v_name, v_phone)
    on conflict (token_hash) do update set customer_name = excluded.customer_name
    returning * into v_chat;
  end if;
  if v_chat.blocked then raise exception 'chat_blocked'; end if;

  -- نفس الرسالة وصلت قبل كده (إعادة إرسال بعد قطع النت)
  select * into v_msg from public.chat_messages where chat_id = v_chat.id and client_id = p_client_id;
  if found then
    return jsonb_build_object('id', v_msg.id, 'created_at', v_msg.created_at);
  end if;

  if (select count(*) from public.chat_messages
       where chat_id = v_chat.id and sender = 'customer'
         and created_at > now() - interval '1 minute') >= 15 then
    raise exception 'too_fast';
  end if;
  if (select count(*) from public.chat_messages
       where chat_id = v_chat.id and sender = 'customer'
         and created_at > now() - interval '1 day') >= 300 then
    raise exception 'too_many_messages';
  end if;

  update public.chats
     set customer_name  = case when char_length(v_name) between 2 and 60 then v_name else customer_name end,
         customer_phone = coalesce(v_phone, customer_phone)
   where id = v_chat.id;

  select id into v_order from public.orders where id = p_order;
  insert into public.chat_messages (chat_id, sender, body, order_id, client_id)
  values (v_chat.id, 'customer', v_body, v_order, p_client_id)
  returning * into v_msg;
  return jsonb_build_object('id', v_msg.id, 'created_at', v_msg.created_at);
end $$;

create or replace function public.chat_sync(p_token text, p_after bigint default 0, p_seen boolean default false)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_chat     public.chats%rowtype;
  v_messages jsonb;
  v_last     bigint;
  v_online   boolean := coalesce((select last_active_at > now() - interval '2 minutes' from public.shop_presence), false);
begin
  select * into v_chat from public.chats where token_hash = public.chat_token_hash(p_token);
  if not found then
    return jsonb_build_object('found', false, 'online', v_online, 'messages', '[]'::jsonb);
  end if;

  -- الجديد بعد آخر رسالة عند العميل + آخر دقيقتين (عشان رسالتين في نفس اللحظة ما يضيعوش)
  select coalesce(jsonb_agg(to_jsonb(m) order by m.id), '[]'::jsonb), max(m.id)
    into v_messages, v_last
    from (select c.id, c.sender, c.body, c.client_id, c.order_id, c.created_at
            from public.chat_messages c
           where c.chat_id = v_chat.id
             and (c.id > coalesce(p_after, 0) or c.created_at > now() - interval '2 minutes')
           order by c.id desc
           limit 200) m;

  if p_seen and v_chat.customer_unread > 0 then
    update public.chats
       set customer_read_at = now(),
           customer_unread  = (select count(*) from public.chat_messages c
                                where c.chat_id = v_chat.id and c.sender = 'admin'
                                  and c.id > greatest(coalesce(v_last, 0), coalesce(p_after, 0)))
     where id = v_chat.id
     returning customer_unread into v_chat.customer_unread;
  end if;

  return jsonb_build_object(
    'found', true, 'online', v_online, 'blocked', v_chat.blocked,
    'unread', v_chat.customer_unread, 'read_at', v_chat.admin_read_at,
    'messages', v_messages);
end $$;

create or replace function public.chat_unread(p_token text)
returns int
language sql stable security definer
set search_path = public
as $$
  select coalesce((select customer_unread from public.chats
                    where token_hash = public.chat_token_hash(p_token) and not blocked), 0);
$$;

-- 13) نبض اللوحة: طلب صغير واحد كل كام ثانية يقول "في جديد ولا لأ" بدل تحميل كل الجداول
create or replace function public.admin_pulse(p_active boolean default false)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not_admin' using errcode = '42501';
  end if;
  if p_active then
    update public.shop_presence set last_active_at = now()
     where last_active_at < now() - interval '30 seconds';
    if found then   -- صور بيوت العملاء مش بتفضل أكتر من 30 يوم
      delete from public.order_photos where created_at < now() - interval '30 days';
    end if;
  end if;
  return jsonb_build_object(
    'orders', (select md5(count(*)::text || coalesce(string_agg(o.id::text || o.status, ',' order by o.created_at desc, o.id), ''))
                 from (select id, status::text as status, created_at from public.orders
                        order by created_at desc, id limit 200) o),
    'chats',  (select md5(count(*)::text || coalesce(string_agg(
                        c.id::text || c.last_message_at::text || c.admin_unread || c.blocked || coalesce(c.customer_read_at::text, ''),
                        ',' order by c.last_message_at desc, c.id), ''))
                 from (select * from public.chats where last_message_at is not null
                        order by last_message_at desc, id limit 100) c),
    'unread', (select coalesce(sum(admin_unread), 0) from public.chats where not blocked));
end $$;

-- الأدمن شاف المحادثة لحد رسالة معينة
create or replace function public.admin_read_chat(p_chat uuid, p_last bigint)
returns void
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not_admin' using errcode = '42501';
  end if;
  update public.chats
     set admin_read_at = now(),
         admin_unread  = (select count(*) from public.chat_messages
                           where chat_id = p_chat and sender = 'customer' and id > p_last)
   where id = p_chat;
end $$;

-- 14) صلاحيات الدوال: المسموح للزوار بس هو اللي مكتوب هنا
revoke all on function
  public.client_network(), public.rate_limit(text, int, interval),
  public.chat_token_hash(text), public.chat_on_message(),
  public.check_coupon(text), public.create_order(text, text, text, text, text, text, jsonb, text, text, text[], uuid),
  public.get_my_orders(text[]), public.chat_send(text, text, uuid, text, text, uuid),
  public.chat_sync(text, bigint, boolean), public.chat_unread(text), public.admin_pulse(boolean),
  public.admin_read_chat(uuid, bigint), public.admin_order_photos(uuid),
  public.latin_digits(text), public.saudi_mobile(text), public.authentica(jsonb), public.sms_on(), public.sms_refresh(),
  public.phone_is_verified(text, text), public.phone_code_needed(text, text),
  public.phone_code_send(text, text, boolean), public.phone_code_check(text, text, text),
  public.admin_set_sms_key(text), public.admin_sms_status()
  from public, anon, authenticated;
grant execute on function
  public.check_coupon(text), public.create_order(text, text, text, text, text, text, jsonb, text, text, text[], uuid),
  public.get_my_orders(text[]), public.chat_send(text, text, uuid, text, text, uuid),
  public.chat_sync(text, bigint, boolean), public.chat_unread(text),
  public.phone_code_needed(text, text), public.phone_code_send(text, text, boolean), public.phone_code_check(text, text, text)
  to anon, authenticated;
grant execute on function
  public.admin_pulse(boolean), public.admin_read_chat(uuid, bigint), public.admin_order_photos(uuid),
  public.admin_set_sms_key(text), public.admin_sms_status()
  to authenticated;

-- 15) الشات القديم كان مربوط بكل طلب لوحده — اتلغى
drop function if exists public.get_order_messages(text);
drop function if exists public.send_customer_message(text, text);

-- 16) خلّي حسابك أدمن (بعد ما تعمل المستخدم من Authentication → Users → Add user)
--    غيّر الإيميل لو لزم، وشغّل السطر ده:
update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
 where email = 'mr.malikelbialy@gmail.com';
