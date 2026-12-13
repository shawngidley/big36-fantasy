CREATE OR REPLACE FUNCTION public.b36_submit_serpentine_pick(p_owner_open_id text, p_position b36_position, p_school_name text)
 RETURNS b36_draft_slots
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_owner public.b36_owners;
  v_turn public.b36_draft_turns;
  v_slot public.b36_draft_slots;
  normalized_school text := regexp_replace(trim(p_school_name), '\s+', ' ', 'g');
begin
  if (select status from public.b36_draft_state where id = true) <> 'OPEN' then raise exception 'The 36 Football draft is not open.'; end if;
  select * into v_owner from public.b36_owners where manus_open_id = p_owner_open_id;
  if v_owner.id is null then raise exception 'Your account is not linked to a 36 Football program.'; end if;
  select * into v_turn from public.b36_draft_turns where status = 'ACTIVE' for update;
  if v_turn.id is null then raise exception 'There is no active 36 Football draft turn.'; end if;
  if v_turn.owner_id <> v_owner.id then
    select * into v_turn from public.b36_draft_turns where owner_id = v_owner.id and status = 'SKIPPED' and draft_slot_id is null order by global_pick asc limit 1 for update;
    if v_turn.id is null then raise exception 'It is not your turn, and you have no skipped pick available.'; end if;
  end if;
  select * into v_slot from public.b36_draft_slots where owner_id = v_owner.id and position = p_position for update;
  if v_slot.id is null then raise exception 'This program has no approved draft slot for %.', p_position; end if;
  if v_slot.school_name is not null then raise exception 'This program has already filled its % roster group.', p_position; end if;
  if exists (select 1 from public.b36_draft_slots where lower(school_name) = lower(normalized_school) and position = p_position) then raise exception 'That school-position group is no longer available.'; end if;
  update public.b36_draft_slots set school_name = normalized_school, selected_at = now(), selected_by_open_id = p_owner_open_id where id = v_slot.id returning * into v_slot;
  update public.b36_draft_turns set status = 'PICKED', picked_at = now(), draft_slot_id = v_slot.id where id = v_turn.id;
  if v_turn.id = (select active_turn_id from public.b36_draft_state where id = true) then
    update public.b36_draft_turns set status = 'ACTIVE', opened_at = now(), expires_at = now() + make_interval(secs => coalesce((select clock_seconds from public.b36_draft_state where id = true), 600)) where id = (select id from public.b36_draft_turns where status = 'PENDING' order by global_pick asc limit 1);
    update public.b36_draft_state set active_turn_id = (select id from public.b36_draft_turns where status = 'ACTIVE' order by global_pick asc limit 1), updated_at = now() where id = true;
  end if;
  insert into public.b36_audit_events(actor_open_id, action, entity_type, entity_id, detail) values (p_owner_open_id, 'DRAFT_PICK', 'b36_draft_turns', v_turn.id, jsonb_build_object('school_name', normalized_school, 'position', p_position, 'global_pick', v_turn.global_pick, 'round', v_turn.round_number));
  return v_slot;
end;
$function$
;

