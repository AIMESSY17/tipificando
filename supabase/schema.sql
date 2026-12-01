-- =========================================================
-- tipificado… | Base de datos
-- Pegar entero en Supabase → SQL Editor → Run.
-- Se puede correr en un proyecto nuevo Y también sobre uno que ya tenía una versión
-- anterior: no borra nada, solo agrega lo que falta.
-- =========================================================

create extension if not exists pgcrypto;

-- ---------- Quién puede entrar al panel /admin ----------
create table if not exists admins (
  email text primary key
);
alter table admins add column if not exists created_at timestamptz not null default now();

-- ---------- Piezas ----------
create table if not exists products (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  name text not null,
  category text not null default '',
  price integer not null default 0,
  description text not null default '',
  image_url text not null default '',
  bg text not null default '#c46a4c',          -- color de la pared
  table_color text not null default '#e6ded2', -- color de la mesa
  word text not null default '',               -- palabra gigante (vacía = se elige sola)
  pedestal text not null default '',           -- '' = el general | travertino | torno
  -- colores: [{ name, hex, agotado?, image_url?, bg?, table_color? }]
  --   agotado = true → en la tienda se ve tachado y no se puede elegir
  --   image_url (+ bg/table_color) = foto propia de ese color, opcional
  colors jsonb not null default '[]',
  glow boolean not null default false,
  active boolean not null default true,
  sort integer not null default 0,
  created_at timestamptz not null default now()
);
alter table products add column if not exists table_color text not null default '#e6ded2';
alter table products add column if not exists word text not null default '';
alter table products add column if not exists pedestal text not null default '';
alter table products add column if not exists sale_price integer;                       -- precio de oferta (vacío = sin oferta)
alter table products add column if not exists badge text not null default '';          -- '' | nuevo | ultimas
alter table products add column if not exists production_time text not null default ''; -- vacío = usa el general
-- Envío: peso YA EMBALADA (gramos) y medidas de la caja (cm). Con esto se cotiza el envío en Envía.
alter table products add column if not exists weight_g integer;
alter table products add column if not exists height_cm numeric;
alter table products add column if not exists width_cm numeric;
alter table products add column if not exists length_cm numeric;
alter table products add column if not exists ship_estimado boolean not null default false; -- true = valores estimados, falta revisarlos

-- ---------- Pedidos ----------
create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  customer_name text not null,
  note text default '',
  items jsonb not null,
  total integer not null,
  status text not null default 'pendiente', -- pendiente | pagado | en produccion | enviado | entregado | rechazado | cancelado | devuelto
  channel text default 'mercadopago',
  mp_preference_id text,
  payment_id text,
  mp_status text
);
alter table orders add column if not exists contact text not null default '';          -- WhatsApp o Instagram del cliente
alter table orders add column if not exists subtotal integer;
alter table orders add column if not exists discount integer not null default 0;
alter table orders add column if not exists coupon_code text;
alter table orders add column if not exists shipping jsonb;                            -- la opción de entrega elegida (copia)
alter table orders add column if not exists shipping_cost integer not null default 0;
alter table orders add column if not exists internal_notes text not null default '';   -- notas del dueño (el cliente no las ve)
-- "seen": los pedidos que ya existían quedan como vistos; los nuevos entran sin ver
alter table orders add column if not exists seen boolean not null default true;
alter table orders alter column seen set default false;
-- Envío (datos de entrega y seguimiento; las columnas de la etiqueta de Envía están en envios.sql)
alter table orders add column if not exists email text;                    -- mail del comprador (para avisarle el seguimiento)
alter table orders add column if not exists shipping_detail jsonb;         -- modalidad, destino completo, peso, medidas, transporte y precio de referencia, precio cobrado
alter table orders add column if not exists tracking_number text;          -- número de seguimiento de Andreani
alter table orders add column if not exists tracking_sent_at timestamptz;  -- cuándo se le mandó el mail de seguimiento al comprador

-- Número de pedido corto y correlativo (#0001, #0002…)
do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'number') then
    alter table orders add column number bigint generated by default as identity;
  end if;
end $$;
create unique index if not exists orders_number_idx on orders (number);
create index if not exists orders_created_idx on orders (created_at desc);

-- El cupón se cuenta recién cuando Mercado Pago aprueba el pago (coupon_counted = ya se sumó).
-- Al agregar la columna, los pedidos viejos con cupón quedan como contados (antes se contaba al crear el pedido).
do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'coupon_counted') then
    alter table orders add column coupon_counted boolean not null default false;
    update orders set coupon_counted = true where coupon_code is not null;
  end if;
end $$;
-- paid_at: cuándo Mercado Pago aprobó el pago (sirve para mandar el mail al dueño una sola vez)
do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'paid_at') then
    alter table orders add column paid_at timestamptz;
    update orders set paid_at = created_at where status in ('pagado', 'en produccion', 'enviado', 'entregado');
  end if;
end $$;
create index if not exists orders_cupon_pend_idx on orders (coupon_code, created_at) where status = 'pendiente';

-- reserva_vence_at: hasta cuándo vale la reserva del cupón y el link de pago (lo calcula api/checkout con
-- MINUTOS_RESERVA y lo usa igual para Mercado Pago). Los pedidos viejos (null) se calculan como creado + 30 min.
alter table orders add column if not exists reserva_vence_at timestamptz;
-- alerta: aviso para el dueño, visible en el panel (por ahora solo 'revisar cupón'). Vacío = sin alerta.
alter table orders add column if not exists alerta text;
create index if not exists orders_alerta_idx on orders (created_at desc) where alerta is not null;

-- Historia de cambios de estado (la llena sola la base, también cuando avisa Mercado Pago)
create table if not exists order_status_history (
  id bigint generated by default as identity primary key,
  order_id uuid not null references orders (id) on delete cascade,
  status text not null,
  by_email text,
  created_at timestamptz not null default now()
);
create index if not exists order_status_history_order_idx on order_status_history (order_id, created_at);

create or replace function registrar_estado() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    insert into order_status_history (order_id, status, by_email)
    values (new.id, new.status, coalesce(auth.jwt() ->> 'email', 'automático'));
  end if;
  return new;
end $$;
drop trigger if exists orders_historial on orders;
create trigger orders_historial after insert or update of status on orders
  for each row execute function registrar_estado();

-- ---------- Cupones ----------
create table if not exists coupons (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,                    -- en mayúsculas, sin espacios
  kind text not null default 'porcentaje' check (kind in ('porcentaje', 'monto')),
  value integer not null check (value > 0),     -- % o $ según kind
  expires_at date,                              -- vacío = no vence
  max_uses integer,                             -- vacío = sin límite
  uses integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- (versión anterior: el cupón se gastaba al crear el pedido; ya no se usa)
drop function if exists usar_cupon(text);

-- Crea el pedido de forma atómica. Si tiene cupón, bloquea el cupón y respeta el límite contando:
--   usos confirmados (pagos aprobados) + pedidos pendientes cuya reserva todavía no venció.
-- p_vence = cuándo vence la reserva (lo manda api/checkout, el mismo instante que expiration_date_to de MP).
-- Solo la llama el servidor (api/checkout).
-- (versión anterior, sin p_vence: se borra para que no queden dos funciones)
drop function if exists crear_pedido(text, text, text, jsonb, integer, integer, text, jsonb, integer, integer);
-- (versión anterior, sin mail ni detalle de envío)
drop function if exists crear_pedido(text, text, text, jsonb, integer, integer, text, jsonb, integer, integer, timestamptz);
create or replace function crear_pedido(
  p_customer_name text, p_contact text, p_note text, p_items jsonb,
  p_subtotal integer, p_discount integer, p_coupon_code text,
  p_shipping jsonb, p_shipping_cost integer, p_total integer,
  p_vence timestamptz default null,
  p_email text default null,
  p_shipping_detail jsonb default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c coupons%rowtype;
  reservados integer;
  r jsonb;
begin
  if p_coupon_code is not null then
    select * into c from coupons where code = upper(p_coupon_code) for update;
    if not found or not c.active
       or (c.expires_at is not null and c.expires_at < (now() at time zone 'America/Argentina/Buenos_Aires')::date) then
      raise exception 'cupon_no_disponible';
    end if;
    if c.max_uses is not null then
      select count(*) into reservados from orders o
       where o.coupon_code = c.code and o.status = 'pendiente' and not o.coupon_counted
         and coalesce(o.reserva_vence_at, o.created_at + interval '30 minutes') > now();
      if c.uses + reservados >= c.max_uses then
        raise exception 'cupon_no_disponible';
      end if;
    end if;
  end if;

  insert into orders (customer_name, contact, note, items, subtotal, discount, coupon_code,
                      shipping, shipping_cost, total, status, channel, reserva_vence_at, email, shipping_detail)
  values (p_customer_name, coalesce(p_contact, ''), coalesce(p_note, ''), p_items, p_subtotal, p_discount,
          case when p_coupon_code is null then null else c.code end,
          p_shipping, p_shipping_cost, p_total, 'pendiente', 'mercadopago',
          coalesce(p_vence, now() + interval '30 minutes'), p_email, p_shipping_detail)
  returning jsonb_build_object('id', orders.id, 'number', orders.number) into r;
  return r;
end $$;
revoke execute on function crear_pedido(text, text, text, jsonb, integer, integer, text, jsonb, integer, integer, timestamptz, text, jsonb) from public, anon, authenticated;
grant execute on function crear_pedido(text, text, text, jsonb, integer, integer, text, jsonb, integer, integer, timestamptz, text, jsonb) to service_role;

-- Aplica el estado de un pago de Mercado Pago a su pedido. Idempotente: si llega dos veces el mismo
-- aviso, no cambia nada ni cuenta el cupón dos veces.
--   aprobado            → pedido "pagado", suma 1 uso al cupón, marca paid_at (avisar = true la primera vez)
--   rechazado/cancelado → si el cupón estaba contado, lo libera
--   devuelto/contracargo→ pedido "devuelto" y libera el cupón
-- No pisa los estados que el dueño ya avanzó a mano (en producción, enviado, entregado), salvo una devolución.
create or replace function aplicar_pago(p_order uuid, p_payment_id text, p_mp_status text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  o orders%rowtype;
  nuevo text;
  contado boolean;
  alerta_nueva text;
  aprobado boolean := p_mp_status = 'approved';
  devuelto boolean := p_mp_status in ('refunded', 'charged_back');
  liberar boolean := p_mp_status in ('rejected', 'cancelled', 'refunded', 'charged_back');
begin
  select * into o from orders where id = p_order for update;
  if not found then
    return jsonb_build_object('ok', false, 'motivo', 'pedido_inexistente');
  end if;

  -- un aviso de OTRO intento de pago (por ejemplo, uno rechazado antes) no pisa un pago ya aprobado
  if o.mp_status = 'approved' and o.payment_id is distinct from p_payment_id and not aprobado then
    return jsonb_build_object('ok', true, 'cambio', false, 'motivo', 'otro_pago_ya_aprobado', 'estado', o.status, 'numero', o.number);
  end if;

  nuevo := case p_mp_status
    when 'approved' then 'pagado'
    when 'pending' then 'pendiente'
    when 'in_process' then 'pendiente'
    when 'authorized' then 'pendiente'
    when 'rejected' then 'rechazado'
    when 'cancelled' then 'cancelado'
    when 'refunded' then 'devuelto'
    when 'charged_back' then 'devuelto'
    else o.status
  end;
  if o.status in ('en produccion', 'enviado', 'entregado') and not devuelto then
    nuevo := o.status;
  end if;

  contado := o.coupon_counted;
  -- Pago aprobado con cupón cuya reserva ya venció: la plata entró, así que se acepta igual,
  -- pero queda la alerta «revisar cupón» (el cupón pudo haberse agotado mientras tanto).
  alerta_nueva := o.alerta;
  if aprobado and o.coupon_code is not null and not o.coupon_counted
     and now() > coalesce(o.reserva_vence_at, o.created_at + interval '30 minutes') then
    alerta_nueva := 'revisar cupón';
  end if;
  if o.coupon_code is not null then
    if aprobado and not contado then
      update coupons set uses = uses + 1 where code = o.coupon_code;
      contado := true;
    elsif liberar and contado then
      update coupons set uses = greatest(uses - 1, 0) where code = o.coupon_code;
      contado := false;
    end if;
  end if;

  update orders set
    payment_id = p_payment_id,
    mp_status = p_mp_status,
    status = nuevo,
    coupon_counted = contado,
    alerta = alerta_nueva,
    paid_at = case when aprobado then coalesce(o.paid_at, now()) else o.paid_at end
  where id = p_order;

  return jsonb_build_object(
    'ok', true,
    'cambio', (nuevo is distinct from o.status) or (p_mp_status is distinct from o.mp_status),
    'anterior', o.status,
    'estado', nuevo,
    'avisar', aprobado and o.paid_at is null,
    'numero', o.number
  );
end $$;
revoke execute on function aplicar_pago(uuid, text, text) from public, anon, authenticated;
grant execute on function aplicar_pago(uuid, text, text) to service_role;

-- ---------- Avisos de Mercado Pago (registro para revisar problemas) ----------
create table if not exists mp_webhooks (
  id bigint generated by default as identity primary key,
  created_at timestamptz not null default now(),
  request_id text,
  topic text,
  data_id text,
  firma_ok boolean not null default false,
  resultado text not null default 'recibido',  -- recibido | procesado | sin cambios | ignorado | firma inválida | error
  order_id uuid,
  mp_status text,
  detalle jsonb
);
create index if not exists mp_webhooks_created_idx on mp_webhooks (created_at desc);
create index if not exists mp_webhooks_data_idx on mp_webhooks (data_id);
-- Los avisos con firma inválida guardan solo fecha, IP y motivo (sin el cuerpo del pedido).
alter table mp_webhooks add column if not exists ip text;

-- Limpieza automática: se borra todo lo de más de 30 días.
-- Si pg_cron está disponible, corre una vez al día. Si no, se borra al insertar un aviso nuevo (trigger).
create or replace function limpiar_mp_webhooks() returns void
language sql security definer set search_path = public as $$
  delete from mp_webhooks where created_at < now() - interval '30 days';
$$;
revoke execute on function limpiar_mp_webhooks() from public, anon, authenticated;

create or replace function limpiar_mp_webhooks_trg() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from mp_webhooks where created_at < now() - interval '30 days';
  return null;
end $$;

do $$
declare con_cron boolean := false;
begin
  begin
    if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
      create extension if not exists pg_cron;
      if exists (select 1 from cron.job where jobname = 'limpiar-mp-webhooks') then
        perform cron.unschedule('limpiar-mp-webhooks');
      end if;
      perform cron.schedule('limpiar-mp-webhooks', '17 6 * * *', 'select public.limpiar_mp_webhooks()');
      con_cron := true;
    end if;
  exception when others then
    con_cron := false;  -- sin permisos o sin pg_cron: se usa el trigger
  end;

  drop trigger if exists mp_webhooks_limpieza on mp_webhooks;
  if not con_cron then
    create trigger mp_webhooks_limpieza after insert on mp_webhooks
      for each statement execute function limpiar_mp_webhooks_trg();
  end if;
end $$;

-- ---------- Límite anti-abuso del checkout (intentos por IP) ----------
create table if not exists checkout_intentos (
  id bigint generated by default as identity primary key,
  ip text not null,          -- huella (hash) de la IP, no la IP en sí
  created_at timestamptz not null default now()
);
create index if not exists checkout_intentos_ip_idx on checkout_intentos (ip, created_at desc);

-- true si la IP todavía puede intentar (y registra el intento); false si pasó el límite
create or replace function permitir_intento(p_ip text, p_max integer, p_minutos integer) returns boolean
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  perform pg_advisory_xact_lock(hashtext('checkout:' || p_ip));
  -- limpieza de lo viejo (de paso)
  delete from checkout_intentos where created_at < now() - interval '1 day';
  select count(*) into n from checkout_intentos
   where ip = p_ip and created_at > now() - make_interval(mins => p_minutos);
  if n >= p_max then
    return false;
  end if;
  insert into checkout_intentos (ip) values (p_ip);
  return true;
end $$;
revoke execute on function permitir_intento(text, integer, integer) from public, anon, authenticated;
grant execute on function permitir_intento(text, integer, integer) to service_role;

-- ---------- Opciones de entrega ----------
create table if not exists shipping_options (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('retiro', 'coordinar', 'zona', 'andreani')),
  name text not null default '',
  price integer not null default 0,   -- solo para 'zona'
  address text not null default '',  -- solo para 'retiro'
  hours text not null default '',    -- solo para 'retiro'
  active boolean not null default true,
  sort integer not null default 0,
  created_at timestamptz not null default now()
);

-- 'andreani' = envío cotizado en vivo con Envía (en bases anteriores, se amplía el check)
alter table shipping_options drop constraint if exists shipping_options_kind_check;
alter table shipping_options add constraint shipping_options_kind_check check (kind in ('retiro', 'coordinar', 'zona', 'andreani'));

-- ---------- Ajustes y arrepentimientos ----------
create table if not exists settings (
  key text primary key,
  value jsonb not null
);

create table if not exists arrepentimientos (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  code text unique not null,
  nombre text, contacto text, pedido text, mensaje text,
  resuelto boolean not null default false
);

-- ---------- Seguridad (RLS) ----------
-- Lectura pública solo de lo que la tienda necesita; todo lo demás, solo admins.
create or replace function is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from admins where email = lower(auth.jwt() ->> 'email'));
$$;

alter table admins enable row level security;
alter table products enable row level security;
alter table orders enable row level security;
alter table order_status_history enable row level security;
alter table coupons enable row level security;
alter table shipping_options enable row level security;
alter table settings enable row level security;
alter table arrepentimientos enable row level security;
alter table mp_webhooks enable row level security;
alter table checkout_intentos enable row level security;

-- admins: se ven desde el panel; se agregan y quitan solo desde el servidor (api/admin/admins)
drop policy if exists "admins se ven" on admins;
create policy "admins se ven" on admins for select using (is_admin());

drop policy if exists "productos publicos" on products;
create policy "productos publicos" on products for select using (active or is_admin());
drop policy if exists "productos admin" on products;
create policy "productos admin" on products for all using (is_admin()) with check (is_admin());

drop policy if exists "pedidos admin" on orders;
create policy "pedidos admin" on orders for all using (is_admin()) with check (is_admin());

drop policy if exists "historial admin" on order_status_history;
create policy "historial admin" on order_status_history for all using (is_admin()) with check (is_admin());

-- los cupones NO son públicos: la tienda los valida a través del servidor
drop policy if exists "cupones admin" on coupons;
create policy "cupones admin" on coupons for all using (is_admin()) with check (is_admin());

drop policy if exists "envios publicos" on shipping_options;
create policy "envios publicos" on shipping_options for select using (active or is_admin());
drop policy if exists "envios admin" on shipping_options;
create policy "envios admin" on shipping_options for all using (is_admin()) with check (is_admin());

drop policy if exists "ajustes publicos" on settings;
-- envio_cfg (factor y margen) y envio_respaldo (tabla de respaldo) son PRIVADOS: solo los ve el panel y el servidor
create policy "ajustes publicos" on settings for select using (key not in ('envio_cfg', 'envio_respaldo') or is_admin());
drop policy if exists "ajustes admin" on settings;
create policy "ajustes admin" on settings for all using (is_admin()) with check (is_admin());

drop policy if exists "arrep admin" on arrepentimientos;
create policy "arrep admin" on arrepentimientos for all using (is_admin()) with check (is_admin());

-- el registro de avisos de MP lo escribe solo el servidor; los admins lo pueden leer
drop policy if exists "webhooks admin" on mp_webhooks;
create policy "webhooks admin" on mp_webhooks for select using (is_admin());

-- checkout_intentos: RLS activado y SIN políticas → solo el servidor (service role) la toca

-- ---------- Aviso en tiempo real de pedidos nuevos (Realtime) ----------
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'orders') then
    alter publication supabase_realtime add table orders;
  end if;
end $$;

-- ---------- Fotos de productos (Storage) ----------
insert into storage.buckets (id, name, public) values ('productos', 'productos', true)
on conflict (id) do nothing;

drop policy if exists "fotos publicas" on storage.objects;
create policy "fotos publicas" on storage.objects for select using (bucket_id = 'productos');
drop policy if exists "fotos admin" on storage.objects;
create policy "fotos admin" on storage.objects for all
  using (bucket_id = 'productos' and is_admin()) with check (bucket_id = 'productos' and is_admin());

-- ---------- IMPORTANTE: cargá el mail del dueño ----------
-- insert into admins (email) values ('mail-del-cliente@gmail.com');
