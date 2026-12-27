-- Run in a rollback-only transaction after installing rider_account_lifecycle.sql.
-- Uses unique synthetic accounts, never a team member's PIN or session.
begin;
do $test$
declare
  label text := 'qa-delivery-' || gen_random_uuid()::text;
  mgr text := label || '-manager';
  device text := gen_random_uuid()::text;
  branch uuid := (select id from public.branches where name='فرع الشامي' limit 1);
  second_branch uuid := (select id from public.branches where name='فرع شكري' limit 1);
  edited text := label || '-edited';
  original_hash text;
  mid uuid; aid uuid; rid uuid; rid2 uuid;
  proof text; ticket text; response jsonb; dashboard jsonb;
  manager_pin text := (1000+floor(random()*9000))::integer::text;
begin
  if branch is null then raise exception 'missing test branch'; end if;
  insert into public.rider_accounts(username,display_name,role,pin_hash,pin_enabled,must_change_pin,status)
    values(mgr,mgr,'operations_manager',extensions.crypt(manager_pin,extensions.gen_salt('bf')),true,true,'active') returning id into mid;
  response:=public.rider_pin_login(mgr,manager_pin)::jsonb;
  proof:=response->>'session_token';
  if proof is null or response->>'must_change_pin' is distinct from 'true' then raise exception 'manager policy changed'; end if;
  response:=public.admin_save_staff_account(null,null,label,label,'rider',branch,'0371','active',true,null,null,'create');
  if response->>'error' is distinct from 'admin_required' then raise exception 'missing authorization'; end if;
  response:=public.admin_save_staff_account(null,null,label,label,'rider',branch,null,'active',true,null,proof,'create');
  if response->>'success' is distinct from 'false' then raise exception 'accepted missing PIN'; end if;
  response:=public.admin_save_staff_account(null,null,label,label,'rider',branch,'0371','active',true,null,proof,'create');
  aid:=(response->>'account_id')::uuid;
  rid:=(response->>'rider_id')::uuid;
  if aid is null or rid is null then raise exception 'creation failed %',response->>'message'; end if;
  if not exists(select 1 from public.rider_accounts a join public.riders r on r.id=a.rider_id where a.id=aid and r.id=rid
    and a.username=label and a.branch_id=branch and r.branch_id=branch and a.pin_enabled and r.pin_enabled
    and not a.must_change_pin and not r.must_change_pin and a.pin_plain is null and r.pin is null) then raise exception 'account linkage'; end if;
  if not exists(select 1 from public.rider_pin_reset_audit where account_id=aid and not force_change) then raise exception 'wrong audit'; end if;
  response:=public.admin_save_staff_account(null,null,label||' dup',upper(label),'rider',branch,'0000','active',false,null,proof,'create');
  if response->>'success' is distinct from 'false' or exists(select 1 from public.riders where name=label||' dup') then raise exception 'duplicate'; end if;
  response:=public.rider_pin_login(label,'0371',null,'Test',device,'Test')::jsonb;
  ticket:=response->>'session_token';
  if ticket is null or response->>'must_change_pin' is distinct from 'false' then raise exception 'first login %',response->>'error'; end if;
  response:=public.rider_validate_session(ticket);
  if response->>'valid' is distinct from 'true' or response->>'must_change_pin' is distinct from 'false' then raise exception 'restore'; end if;
  dashboard:=public.rider_get_operating_dashboard_fast(ticket);
  if dashboard->>'success' is distinct from 'true' or dashboard#>>'{rider,id}' is distinct from rid::text then raise exception 'dashboard'; end if;
  -- A details-only edit preserves the login session, PIN and approved phone.
  select pin_hash into original_hash from public.rider_accounts where id=aid;
  response:=public.admin_save_staff_account(aid,rid,edited,edited,'rider',second_branch,'3344','active',true,null,proof,'edit_details');
  if response->>'success' is distinct from 'false' then raise exception 'unexpected PIN accepted on edit'; end if;
  response:=public.admin_save_staff_account(aid,rid,edited,edited,'admin',second_branch,null,'inactive',true,null,proof,'edit_details');
  if response->>'success' is distinct from 'true' or response->>'pin_changed' is distinct from 'false'
    or not exists(select 1 from public.rider_accounts a join public.riders r on r.id=a.rider_id where a.id=aid
      and a.pin_hash=original_hash and a.role='rider' and a.pin_enabled and a.status='active' and r.active
      and a.username=edited and r.username=edited and a.display_name=edited and r.name=edited
      and a.branch_id=second_branch and r.branch_id=second_branch and not a.must_change_pin and not r.must_change_pin)
    then raise exception 'details edit altered credentials, role or status'; end if;
  response:=public.rider_validate_session(ticket);
  if response->>'valid' is distinct from 'true' or response->>'must_change_pin' is distinct from 'false'
    or response->>'branch_id' is distinct from second_branch::text then raise exception 'session after edit'; end if;
  perform public.rider_logout(ticket);
  response:=public.rider_pin_login(edited,'0371',null,'Test',device,'Test')::jsonb;
  ticket:=response->>'session_token';
  if ticket is null or response->>'must_change_pin' is distinct from 'false'
    or public.rider_get_operating_dashboard_fast(ticket)#>>'{rider,name}' is distinct from edited then
    raise exception 'login with same PIN and edited username'; end if;
  response:=public.admin_save_staff_account(aid,rid,label,label,'rider',branch,null,'active',false,null,proof,'edit_details');
  if response->>'success' is distinct from 'true' then raise exception 'restore details'; end if;
  if (select count(*) from public.rider_pin_reset_audit where account_id=aid)<>1 then raise exception 'edit wrote PIN audit'; end if;
  response:=public.rider_pin_login(label,'0371',null,'Test',device||'-other','Other')::jsonb;
  if response->>'error' is distinct from 'device_not_approved' then raise exception 'device restriction'; end if;
  response:=public.rider_change_pin(rid,'0987',null)::jsonb;
  if response->>'success' is distinct from 'false' then raise exception 'unauthorized change'; end if;
  response:=public.rider_change_pin(rid,'098765',ticket)::jsonb;
  if response->>'success' is distinct from 'true' then raise exception 'voluntary PIN change'; end if;
  response:=public.rider_pin_login(label,'098765',null,'Test',device,'Test')::jsonb;
  ticket:=response->>'session_token';
  if ticket is null then raise exception 'login after voluntary change'; end if;
  response:=public.admin_save_staff_account(aid,rid,'stale','stale','admin',null,'1000','active',true,null,ticket,'deactivate');
  if response->>'error' is distinct from 'admin_required' then raise exception 'rider allowed to administer'; end if;
  response:=public.admin_save_staff_account(aid,rid,'stale','stale','admin',null,'1000','active',true,null,proof,'deactivate');
  if response->>'success' is distinct from 'true' or (public.rider_validate_session(ticket)->>'valid')::boolean then raise exception 'deactivation'; end if;
  if public.rider_pin_login(label,'098765',null,'Test',device,'Test')->>'error' is distinct from 'account_inactive' then raise exception 'inactive login'; end if;
  response:=public.admin_save_staff_account(aid,rid,label,label,'rider',branch,null,'active',false,null,proof,'edit_details');
  if response->>'success' is distinct from 'true' or not exists(select 1 from public.rider_accounts where id=aid
      and status='inactive' and not pin_enabled and not must_change_pin) then raise exception 'edited inactive account'; end if;
  update public.riders set status='inactive',active=false,branch_id=null,username=label||'-profile' where id=rid;
  response:=public.admin_save_staff_account(aid,rid,'stale','stale','admin',null,'1000','inactive',true,null,proof,'activate');
  if response->>'success' is distinct from 'true' or response->>'pin_changed' is distinct from 'false' then raise exception 'activation %',response->>'message'; end if;
  response:=public.rider_pin_login(label,'098765',null,'Test',device,'Test')::jsonb;
  ticket:=response->>'session_token';
  if ticket is null or response->>'role' is distinct from 'rider' or response->>'branch_id' is distinct from branch::text
    or public.rider_get_operating_dashboard_fast(ticket)->>'success' is distinct from 'true' then raise exception 'reactivation login'; end if;
  response:=public.admin_save_staff_account(aid,rid,'stale','stale','admin',null,'0109','inactive',true,null,proof,'reset');
  if response->>'success' is distinct from 'true' or (public.rider_validate_session(ticket)->>'valid')::boolean then raise exception 'PIN reset'; end if;
  if not exists(select 1 from public.riders where id=rid and branch_id is null and username=label||'-profile') then
    raise exception 'activation or reset changed the independent profile';
  end if;
  if public.rider_pin_login(label,'098765',null,'Test',device,'Test')->>'error' is distinct from 'wrong_pin' then raise exception 'old PIN still accepted'; end if;
  response:=public.rider_pin_login(label,'0109',null,'Test',device,'Test')::jsonb;
  if response->>'success' is distinct from 'true' or response->>'must_change_pin' is distinct from 'false' then raise exception 'reset login'; end if;
  insert into public.riders(name,branch_id) values(label||'2',branch) returning id into rid2;
  response:=public.admin_save_staff_account(null,rid2,label||'2',label||'2','rider',branch,'0012','active',true,null,proof,'create');
  if response->>'success' is distinct from 'true' or public.rider_pin_login(label||'2','0012',null,'Test',device,'Test')->>'must_change_pin' is distinct from 'false' then raise exception 'existing profile'; end if;
  -- Emulate an old client attempting to reinstate forced rotation.
  update public.rider_accounts set must_change_pin=true where id=aid;
  update public.riders set must_change_pin=true where id=rid;
  if exists(select 1 from public.rider_accounts a join public.riders r on r.id=a.rider_id
      where a.id=aid and (a.must_change_pin or r.must_change_pin)) then raise exception 'stale client flag'; end if;
  response:=public.rider_pin_login(label,'0109',null,'Test',device,'Test')::jsonb;
  if response->>'must_change_pin' is distinct from 'false' or public.rider_validate_session(response->>'session_token')->>'must_change_pin' is distinct from 'false'
    then raise exception 'second login or restored session'; end if;
  response:=public.admin_save_staff_account(null,null,label||'-staff',label||'-staff','shift_manager',branch,'0281','active',true,null,proof,'create');
  if response->>'success' is distinct from 'true' then raise exception 'staff create'; end if;
  response:=public.admin_save_staff_account((response->>'account_id')::uuid,null,edited||'-staff',edited||'-staff','shift_manager',
    second_branch,null,'active',false,null,proof,'edit_details');
  if response->>'success' is distinct from 'true' or response->>'pin_changed' is distinct from 'false'
    or public.rider_pin_login(edited||'-staff','0281')->>'role' is distinct from 'shift_manager' then raise exception 'staff edit'; end if;
  perform public.rider_logout(proof);
  response:=public.admin_save_staff_account(aid,rid,null,null,'rider',null,'7777','active',true,null,proof,'reset');
  if response->>'error' is distinct from 'admin_required' then raise exception 'manager logout'; end if;
end $test$;
select 'passed' as rider_lifecycle;
rollback;
