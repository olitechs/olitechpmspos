-- Prevent POS room charges from crossing between guests when a room has
-- overlapping/stale checked-in reservations.
--
-- The selected reservation is the folio owner. A room number is display-only:
-- the database verifies that it is the sole checked-in reservation assigned
-- to that room before accepting any POS folio charge.
begin;

create or replace function public.list_room_charge_stays(p_property_id uuid)
returns table(id uuid, guest_name text, room_number text)
language sql
security definer
set search_path = public, pg_temp
as $$
  select r.id, r.guest_name, rm.number::text
  from public.reservations r
  join public.rooms rm
    on rm.id = r.room_id
   and rm.property_id = r.property_id
  where r.property_id = p_property_id
    and r.status = 'checked-in'
    and auth.uid() is not null
    and (public.is_platform_owner() or public.is_member_of_property(p_property_id))
    -- Fail closed: do not offer a room if more than one in-house stay is
    -- assigned to it. Staff must resolve the occupancy conflict in Front Office.
    and (
      select count(*)
      from public.reservations occupant
      where occupant.property_id = r.property_id
        and occupant.room_id = r.room_id
        and occupant.status = 'checked-in'
    ) = 1
  order by rm.number, r.guest_name, r.id;
$$;

revoke all on function public.list_room_charge_stays(uuid) from public, anon;
grant execute on function public.list_room_charge_stays(uuid) to authenticated;

create or replace function public.fn_guard_pos_folio_charge()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_property_id uuid;
  v_room_id uuid;
  v_room_property_id uuid;
  v_occupant_count integer;
  v_occupant_id uuid;
begin
  if new.source <> 'pos' then
    return new;
  end if;

  if new.reservation_id is null then
    raise exception 'Select the current checked-in guest before charging a room.';
  end if;

  -- Resolve the room first, then lock it. Charges for the same room serialize
  -- so two POS terminals cannot concurrently validate different occupants.
  select r.room_id, r.property_id
    into v_room_id, v_property_id
  from public.reservations r
  where r.id = new.reservation_id;

  if v_property_id is null or v_property_id is distinct from new.property_id then
    raise exception 'POS room charge reservation does not belong to this property.';
  end if;

  if v_room_id is null then
    raise exception 'The selected guest has no room assigned. Room charge is unavailable.';
  end if;

  select rm.property_id
    into v_room_property_id
  from public.rooms rm
  where rm.id = v_room_id
  for update;

  if v_room_property_id is null or v_room_property_id is distinct from new.property_id then
    raise exception 'The selected guest room is no longer valid for this property.';
  end if;

  -- Re-read and lock the exact stay after taking the room lock. This serializes
  -- against checkout/status changes on the selected reservation.
  select r.status::text, r.property_id, r.room_id
    into v_status, v_property_id, v_room_id
  from public.reservations r
  where r.id = new.reservation_id
  for update;

  if v_status is distinct from 'checked-in' then
    raise exception 'Room charge rejected: the selected guest is no longer checked in.';
  end if;

  if v_property_id is distinct from new.property_id then
    raise exception 'POS room charge reservation does not belong to this property.';
  end if;

  select count(*), (array_agg(r.id order by r.id))[1]
    into v_occupant_count, v_occupant_id
  from public.reservations r
  where r.property_id = new.property_id
    and r.room_id = v_room_id
    and r.status = 'checked-in';

  if v_occupant_count <> 1 or v_occupant_id is distinct from new.reservation_id then
    raise exception
      'Room charge blocked: Room has % checked-in reservations. Resolve the room occupancy in Front Office before posting a charge.',
      v_occupant_count;
  end if;

  return new;
end;
$$;

revoke all on function public.fn_guard_pos_folio_charge() from public, anon;
grant execute on function public.fn_guard_pos_folio_charge() to authenticated, service_role;

notify pgrst, 'reload schema';
commit;
