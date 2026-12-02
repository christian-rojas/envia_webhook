-- Dedup de mensajes "de una sola vez" del bot de Instagram (saludo, pedir
-- numero) para que dos webhooks casi simultaneos del mismo cliente -que caen
-- en instancias serverless distintas, sin memoria compartida- no manden dos
-- respuestas a la vez.
--
-- Correr una vez en el SQL Editor de Supabase.

create table if not exists public.bot_envios (
  envio_id   text primary key,
  created_at timestamptz not null default now()
);

-- claim_envio: intenta "tomar" un envio_id de forma ATOMICA.
--   - Devuelve true  si este proceso lo gana (debe enviar).
--   - Devuelve false si otro ya lo tomo hace menos de p_ttl_seconds.
-- El INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING resuelve la
-- carrera en una sola sentencia: si el lock sigue fresco, el WHERE es falso,
-- no se actualiza nada y no se devuelve fila -> false. Si esta vencido (o no
-- existe), se toma -> true.
create or replace function public.claim_envio(p_envio_id text, p_ttl_seconds int)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claimed boolean;
begin
  insert into public.bot_envios (envio_id, created_at)
  values (p_envio_id, now())
  on conflict (envio_id) do update
    set created_at = now()
    where public.bot_envios.created_at < now() - make_interval(secs => p_ttl_seconds)
  returning true into v_claimed;

  return coalesce(v_claimed, false);
end;
$$;

grant execute on function public.claim_envio(text, int) to anon, authenticated, service_role;

-- Limpieza opcional de locks viejos (no es necesaria para la correctitud; el
-- claim ya reusa los vencidos). Se puede correr a mano o con un cron.
-- delete from public.bot_envios where created_at < now() - interval '1 day';
