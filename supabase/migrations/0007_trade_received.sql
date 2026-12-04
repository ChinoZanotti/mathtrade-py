-- Retención por ciclo en el evento presencial.
-- Si alguien no aparece y ya se entregaron juegos de su ciclo, alguien da su juego sin recibir
-- otro. Por eso un juego se entrega recién cuando todos los juegos de su ciclo están en la mesa.
--
-- En la fila (item_id, receives_item_id), todo se refiere al juego receives_item_id
-- (hay exactamente una fila por juego intercambiado):
--   received_at  el juego llegó a la mesa de la organización ("En mesa").
--   delivered_at el juego se le dio al dueño de item_id (ya existía, 0003).
--   cancelled_at el ciclo se canceló (hora de corte): se marca en todas las filas del ciclo.
--   returned_at  el juego (que estaba en mesa) se le devolvió a su dueño tras la cancelación.

alter table public.trades
  add column received_at timestamptz,
  add column received_by uuid references public.profiles (id) on delete set null,
  add column cancelled_at timestamptz,
  add column returned_at timestamptz,
  add column returned_by uuid references public.profiles (id) on delete set null;

grant update (received_at, cancelled_at, returned_at) on public.trades to authenticated;

-- Reglas del evento presencial y autoría de cada marca. Vive en la base, no en el frontend:
-- un admin con la pantalla desactualizada no puede entregar un juego de un ciclo incompleto.
create function public.trades_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  delivered_in_cycle boolean;
begin
  -- Quién marcó cada cosa lo pone el servidor (antes la política exigía delivered_by = auth.uid(),
  -- y con varias marcas por fila un admin no podría tocar una fila que otro ya marcó).
  if new.delivered_at is distinct from old.delivered_at then
    new.delivered_by := case when new.delivered_at is null then null else auth.uid() end;
  else
    new.delivered_by := old.delivered_by;
  end if;
  if new.received_at is distinct from old.received_at then
    new.received_by := case when new.received_at is null then null else auth.uid() end;
  else
    new.received_by := old.received_by;
  end if;
  if new.returned_at is distinct from old.returned_at then
    new.returned_by := case when new.returned_at is null then null else auth.uid() end;
  else
    new.returned_by := old.returned_by;
  end if;

  select bool_or(t.delivered_at is not null) into delivered_in_cycle
  from public.trades t
  where t.event_id = new.event_id and t.cycle_no = new.cycle_no and t.item_id <> new.item_id;
  delivered_in_cycle := coalesce(delivered_in_cycle, false) or new.delivered_at is not null;

  -- Entregar: el ciclo no está cancelado y todos sus juegos están en la mesa.
  if old.delivered_at is null and new.delivered_at is not null then
    if new.cancelled_at is not null then
      raise exception 'Este ciclo está cancelado: no se puede entregar.';
    end if;
    if new.received_at is null or exists (
      select 1 from public.trades t
      where t.event_id = new.event_id and t.cycle_no = new.cycle_no and t.item_id <> new.item_id
        and t.received_at is null
    ) then
      raise exception 'Todavía faltan juegos de este ciclo en la mesa: no se puede entregar.';
    end if;
  end if;

  -- Sacar un juego de la mesa: solo si nadie del ciclo recibió todavía.
  if old.received_at is not null and new.received_at is null and delivered_in_cycle then
    raise exception 'Ya se entregaron juegos de este ciclo: no se puede deshacer la llegada.';
  end if;

  -- Cancelar: solo si no se entregó nada del ciclo.
  if old.cancelled_at is null and new.cancelled_at is not null and delivered_in_cycle then
    raise exception 'Ya se entregaron juegos de este ciclo: no se puede cancelar.';
  end if;

  -- Reabrir: solo si no se devolvió ningún juego del ciclo.
  if old.cancelled_at is not null and new.cancelled_at is null and (
    new.returned_at is not null or exists (
      select 1 from public.trades t
      where t.event_id = new.event_id and t.cycle_no = new.cycle_no and t.returned_at is not null
    )
  ) then
    raise exception 'Ya se devolvieron juegos de este ciclo: no se puede reabrir.';
  end if;

  -- Devolver: solo juegos en mesa de ciclos cancelados.
  if old.returned_at is null and new.returned_at is not null
     and (new.cancelled_at is null or new.received_at is null) then
    raise exception 'Solo se devuelven juegos que están en la mesa y cuyo ciclo se canceló.';
  end if;

  return new;
end $$;

create trigger trades_guard before update on public.trades
  for each row execute function public.trades_guard();

drop policy trades_update on public.trades;
create policy trades_update on public.trades for update to authenticated
  using (public.is_admin() and public.event_status(event_id) = 'finished')
  with check (public.is_admin() and public.event_status(event_id) = 'finished');

-- Para la vista del participante: por cada juego que recibe, cuántos juegos de su ciclo faltan
-- en la mesa. Solo devuelve la cantidad, nunca quiénes son (los ciclos completos son de admins).
create function public.my_trade_cycles(p_event uuid)
returns table (item_id uuid, missing integer)
language sql stable security definer set search_path = public as $$
  select mine.item_id,
    (select count(*)::integer from public.trades t
     where t.event_id = mine.event_id and t.cycle_no = mine.cycle_no and t.received_at is null)
  from public.trades mine
  where mine.event_id = p_event
    and public.event_status(p_event) = 'finished'
    and public.item_owner(mine.item_id) = auth.uid();
$$;

revoke execute on function public.my_trade_cycles(uuid) from public, anon;
grant execute on function public.my_trade_cycles(uuid) to authenticated;
