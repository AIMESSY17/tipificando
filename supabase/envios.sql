-- =========================================================
-- tipificado… | Envíos con Envía.com
-- Pegar entero en Supabase → SQL Editor → Run. Requiere schema.sql ya corrido.
-- No borra nada: solo agrega lo que falta. Se puede correr más de una vez.
-- =========================================================

-- ---------- Columnas del pedido ----------
alter table orders add column if not exists tracking_number text;  -- número de seguimiento (ya existía en schema.sql)
alter table orders add column if not exists etiqueta_url text;     -- PDF de la etiqueta que devuelve Envía
alter table orders add column if not exists envio_carrier text;    -- andreani | correoArgentino | oca | dpd | urbano
-- creando | creado | error | revisar | omitido (los pone la tienda) y después el estado que manda el webhook de Envía
alter table orders add column if not exists envio_estado text;

-- el webhook busca el pedido por el número de seguimiento
create index if not exists orders_tracking_idx on orders (tracking_number) where tracking_number is not null;

-- ---------- Seguridad (RLS), igual que en schema.sql ----------
-- Pedidos: solo los admins desde el panel. El servidor (service role) crea las etiquetas y recibe el webhook.
-- La clave pública no puede leer ningún pedido (ni la etiqueta, que tiene los datos del comprador).
alter table orders enable row level security;
drop policy if exists "pedidos admin" on orders;
create policy "pedidos admin" on orders for all using (is_admin()) with check (is_admin());

-- Ajustes: envio_cfg ahora guarda también la dirección y el teléfono del remitente, así que tiene que
-- seguir siendo privado (igual que envio_respaldo).
alter table settings enable row level security;
drop policy if exists "ajustes publicos" on settings;
create policy "ajustes publicos" on settings for select using (key not in ('envio_cfg', 'envio_respaldo') or is_admin());

-- que la API de Supabase vea las columnas nuevas enseguida
notify pgrst, 'reload schema';
