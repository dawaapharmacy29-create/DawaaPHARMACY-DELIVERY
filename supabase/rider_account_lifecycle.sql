-- Run once via Supabase migrations. Existing device and PIN verification stay in place.
set local lock_timeout = '3s';
create schema if not exists delivery_private;
revoke all on schema delivery_private from public, anon, authenticated;

-- PIN managers have no rider_id, so their existing random session token isn't
-- recorded in rider_sessions. Keep only a digest for account administration.
create table delivery_private.account_edit_sessions (
  token_digest bytea primary key,
  account_id uuid not null references public.rider_accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 days')
);
alter table delivery_private.account_edit_sessions enable row level security;
revoke all on delivery_private.account_edit_sessions from public, anon, authenticated;

-- Preserve the deployed login function including site-specific device rules.
-- Only patch known points, and fail the transaction on unexpected definition drift.
do $patch$
declare
  src text := replace(pg_get_functiondef('public.rider_pin_login(text,text,text,text,text,text)'::regprocedure), chr(13), '');
  check_at text := '  IF v_role = ''rider'' THEN' || chr(10) || chr(10) || '    --';
  token_at text := '  v_session_token := encode(gen_random_bytes(32), ''hex'');';
begin
  if strpos(src, check_at)=0 or strpos(src,token_at)=0 or strpos(src,'account_edit_sessions')>0 then
    raise exception 'Review the current rider_pin_login before applying this change';
  end if;
  src := replace(src, check_at, $code$
  IF v_role = 'rider' AND NOT EXISTS (
    SELECT 1 FROM public.riders WHERE id = v_account.real_rider_id AND status = 'active' AND active
  ) THEN
    RETURN json_build_object('success', false, 'error', 'rider_inactive',
      'message', 'ملف الدليفري غير نشط أو غير مربوط بالحساب. تواصل مع الإدارة.');
  END IF;

$code$ || check_at);
  src := replace(src, token_at, token_at || $code$
  IF v_role IN ('admin','general_manager','branches_manager','operations_manager') THEN
    DELETE FROM delivery_private.account_edit_sessions WHERE expires_at <= now();
    INSERT INTO delivery_private.account_edit_sessions(token_digest,account_id)
    VALUES (extensions.digest(v_session_token,'sha256'),v_account.id);
  END IF;
$code$);
  execute src;
end
$patch$;

create or replace function public.rider_logout(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare n int; m int;
begin
  delete from delivery_private.account_edit_sessions where token_digest=extensions.digest(p_token,'sha256');
  get diagnostics m=row_count;
  update public.rider_sessions set revoked=true,revoked_at=now(),revoked_reason='logout_this_device'
    where session_token=p_token and coalesce(revoked,false)=false;
  get diagnostics n=row_count;
  return jsonb_build_object('success',true,'revoked',n+m>0);
end $$;

-- Keep old clients from forcing a PIN change, including through older reset paths.
create function delivery_private.optional_rider_pin() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_table_name = 'riders' then
    new.must_change_pin := false;
  elsif coalesce(new.role,'rider') = 'rider' then
    new.must_change_pin := false;
  end if;
  return new;
end $$;
create trigger rider_account_pin_policy before insert or update of must_change_pin,role on public.rider_accounts
for each row execute function delivery_private.optional_rider_pin();
create trigger rider_profile_pin_policy before insert or update of must_change_pin on public.riders
for each row execute function delivery_private.optional_rider_pin();
update public.rider_accounts set must_change_pin=false where role='rider' and must_change_pin is true;
update public.riders set must_change_pin=false where must_change_pin is true;

-- Older installed clients can still submit a voluntary change. Require the
-- matching live session and update the same credential used by rider_pin_login.
create or replace function public.rider_change_pin(p_rider_id uuid, p_new_pin text, p_token text default null)
returns json language plpgsql security definer set search_path = '' as $$
declare s jsonb;
begin
  if p_new_pin is null or p_new_pin !~ '^[0-9]{4,8}$' then
    return json_build_object('success',false,'error','invalid_pin_format');
  end if;
  s := public.rider_validate_session(p_token);
  if not coalesce((s->>'valid')::boolean,false) or p_rider_id is null
    or (s->>'rider_id')::uuid is distinct from p_rider_id or s->>'role' is distinct from 'rider' then
    return json_build_object('success',false,'error','session_invalid');
  end if;
  update public.rider_accounts set pin_hash=extensions.crypt(p_new_pin,extensions.gen_salt('bf')),
    pin_plain=null, must_change_pin=false, pin_changed_at=now(), failed_attempts=0, last_failed_at=null
    where id=(s->>'account_id')::uuid and rider_id=p_rider_id and status='active' and pin_enabled and role='rider';
  if not found then return json_build_object('success',false,'error','account_inactive'); end if;
  update public.riders set pin=null,pin_enabled=true,must_change_pin=false,pin_changed_at=now() where id=p_rider_id;
  return json_build_object('success',true,'message','تم تغيير الرقم السري');
end $$;

-- Reuse existing audited account writes inside one transaction. The internal
-- routine must no longer be callable directly from the Data API.
alter function public.admin_save_staff_account(uuid,uuid,text,text,text,uuid,text,text,boolean,text)
  set schema delivery_private;
revoke all on function delivery_private.admin_save_staff_account(uuid,uuid,text,text,text,uuid,text,text,boolean,text)
  from public,anon,authenticated;

create function public.admin_save_staff_account(
  p_account_id uuid default null, p_rider_id uuid default null, p_display_name text default null,
  p_username text default null, p_role text default 'rider', p_branch_id uuid default null,
  p_new_pin text default null, p_status text default 'active', p_force_change boolean default true,
  p_reason text default null, p_admin_token text default null, p_action text default 'save'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.rider_accounts%rowtype;
  r public.riders%rowtype;
  manager_roles constant text[] := array['admin','general_manager','branches_manager','operations_manager'];
  actor text;
  result jsonb;
  is_new boolean := false;
  do_activate boolean := false;
  branch_label text;
  saved_id uuid;
begin
  if p_admin_token is null and auth.uid() is not null and public.current_user_delivery_role() = any(manager_roles) then
    actor := auth.uid()::text;
  elsif p_admin_token is not null then
    select coalesce(m.display_name,m.username) into actor
    from delivery_private.account_edit_sessions s join public.rider_accounts m on m.id=s.account_id
    where s.token_digest=extensions.digest(p_admin_token,'sha256') and s.expires_at>now()
      and m.status='active' and m.pin_enabled and m.role=any(manager_roles)
      and (m.pin_changed_at is null or s.created_at>=m.pin_changed_at);
  end if;
  if actor is null then
    return jsonb_build_object('success',false,'error','admin_required','message','سجّل دخول الإدارة من جديد بحساب له صلاحية إدارة الحسابات.');
  end if;
  if p_action is null or p_action not in ('save','create','edit','activate','deactivate','reset') then
    return jsonb_build_object('success',false,'message','عملية غير صالحة');
  end if;
  p_new_pin := nullif(trim(p_new_pin),'');
  if p_account_id is not null then
    select * into a from public.rider_accounts where id=p_account_id for update;
    if not found or a.rider_id is distinct from p_rider_id or p_action='create' then
      return jsonb_build_object('success',false,'message','بيانات الحساب اتغيرت. حدّث الصفحة.');
    end if;
    if p_action in ('reset','activate','deactivate') then
      p_role:=a.role; p_branch_id:=a.branch_id; p_username:=a.username; p_display_name:=a.display_name;
      p_status:=case p_action when 'activate' then 'active' when 'deactivate' then 'inactive' else a.status end;
      if p_action<>'reset' then p_new_pin:=null; end if;
    end if;
  elsif p_action not in ('create','save') then
    return jsonb_build_object('success',false,'message','الحساب غير موجود');
  end if;
  p_role:=coalesce(nullif(trim(p_role),''),'rider');
  p_username:=trim(coalesce(p_username,''));
  p_display_name:=trim(coalesce(p_display_name,''));
  if p_status is null or p_status not in ('active','inactive') or p_username='' then
    return jsonb_build_object('success',false,'message','راجع اسم الدخول وحالة الحساب.');
  end if;
  if ((p_account_id is null or p_action='reset') and p_new_pin is null)
     or (p_new_pin is not null and p_new_pin !~ '^[0-9]{4}$') then
    return jsonb_build_object('success',false,'message','اكتب رقمًا سريًا من ٤ أرقام.');
  end if;
  if p_role='rider' then
    p_force_change:=false;
    if p_rider_id is null then
      if p_account_id is not null or p_display_name='' or p_branch_id is null then
        return jsonb_build_object('success',false,'message','حدد اسم الدليفري والفرع لإنشاء ملفه.');
      end if;
      select coalesce(display_name,name) into branch_label from public.branches where id=p_branch_id;
      if not found then return jsonb_build_object('success',false,'message','اختر الفرع.'); end if;
      perform pg_advisory_xact_lock(hashtextextended(lower(p_display_name),12));
      if exists(select 1 from public.riders where lower(trim(name))=lower(p_display_name)) then
        return jsonb_build_object('success',false,'message','الاسم موجود بالفعل. استخدم حسابه الحالي أو اكتب الاسم بالكامل للتمييز.');
      end if;
      is_new:=true;
    else
      select * into r from public.riders where id=p_rider_id for update;
      if not found or (p_account_id is null and exists(select 1 from public.rider_accounts where rider_id=p_rider_id)) then
        return jsonb_build_object('success',false,'message','راجع ملف الدليفري وحسابه الحالي وحدّث الصفحة.');
      end if;
      p_branch_id:=coalesce(p_branch_id,r.branch_id);
      if p_status='active' and (r.status<>'active' or not r.active) and p_action<>'activate'
        and p_action<>'reset' then
        return jsonb_build_object('success',false,'message','فعّل ملف الدليفري أولًا من بيانات الفريق أو استخدم زر التفعيل.');
      end if;
      if p_status='active' and p_action <> 'reset'
        and (r.status='suspended' or r.end_date <= (now() at time zone 'Africa/Cairo')::date) then
        return jsonb_build_object('success',false,'message','راجع إيقاف الملف أو تاريخ انتهاء العمل قبل التفعيل.');
      end if;
      if p_status='active' and p_new_pin is null and a.pin_hash is null then
        return jsonb_build_object('success',false,'message','عيّن رقمًا سريًا للحساب قبل التفعيل.');
      end if;
      do_activate:=p_action='activate';
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(lower(p_username),13));
  if exists(select 1 from public.rider_accounts where lower(trim(username))=lower(p_username) and id is distinct from p_account_id)
    or (p_role='rider' and exists(select 1 from public.riders where lower(trim(username))=lower(p_username) and id is distinct from p_rider_id)) then
    return jsonb_build_object('success',false,'message','اسم الدخول مستخدم مع حساب آخر.');
  end if;

  if is_new then
    insert into public.riders(name,username,branch_id,branch_name,status,active,pin_enabled,must_change_pin)
    values(p_display_name,p_username,p_branch_id,branch_label,p_status,p_status='active',p_status='active',false)
    returning id into p_rider_id;
  end if;
  -- A status or PIN action is never a profile edit. In particular, do not
  -- copy an account's branch/alias onto an independently maintained profile.
  if p_action in ('activate','deactivate','reset') then
    saved_id:=a.id;
    if p_action='reset' then
      update public.rider_accounts set
        pin_hash=extensions.crypt(p_new_pin,extensions.gen_salt('bf')),pin_plain=null,
        pin_changed_at=now(),pin_enabled=(a.status='active'),must_change_pin=coalesce(p_force_change,true),
        failed_attempts=0,last_failed_at=null
      where id=saved_id;
      if p_role='rider' then
        update public.riders set pin_changed_at=now() where id=p_rider_id;
      end if;
      insert into public.rider_pin_reset_audit(rider_id,account_id,rider_name,username,reset_by,reset_by_name,reason,force_change)
      values(p_rider_id,saved_id,a.display_name,a.username,auth.uid(),
        coalesce((select email from auth.users where id=auth.uid()),actor),p_reason,coalesce(p_force_change,true));
    else
      update public.rider_accounts set status=p_status, pin_enabled=(p_status='active') where id=saved_id;
    end if;
    result:=jsonb_build_object('success',true,'account_id',saved_id,'rider_id',p_rider_id,
      'username',a.username,'role',p_role,'branch_id',a.branch_id,'pin_changed',p_action='reset');
  else
    result:=delivery_private.admin_save_staff_account(p_account_id,p_rider_id,p_display_name,p_username,
      p_role,p_branch_id,p_new_pin,p_status,p_force_change,p_reason)::jsonb;
    if (result->>'success')::boolean is distinct from true or result->>'account_id' is null then
      raise exception using message=coalesce(result->>'message','لم يتم حفظ الحساب');
    end if;
    saved_id:=(result->>'account_id')::uuid;
  end if;
  if p_role='rider' then
    update public.rider_accounts set pin_enabled=p_status='active',must_change_pin=false
      where id=saved_id and rider_id=p_rider_id and role='rider';
    if not found then raise exception 'تعذر ربط الحساب بملف الدليفري'; end if;
    update public.riders set pin=null,pin_enabled=p_status='active',must_change_pin=false,
      status=case when do_activate then 'active' else status end,
      active=case when do_activate then true else active end
      where id=p_rider_id;
    if p_status='inactive' or p_new_pin is not null then
      update public.rider_sessions set revoked=true,revoked_at=now(),
        revoked_reason=case when p_status='inactive' then 'account_disabled' else 'admin_pin_reset' end
        where account_id=saved_id and revoked_at is null and not coalesce(revoked,false);
    end if;
  end if;
  if p_status='inactive' or p_new_pin is not null or p_role is distinct from a.role then
    delete from delivery_private.account_edit_sessions where account_id=saved_id;
  end if;
  if p_new_pin is not null and p_action<>'reset' then
    update public.rider_pin_reset_audit set force_change=coalesce(p_force_change,true),
      reset_by_name=case when auth.uid() is null then actor else reset_by_name end
      where account_id=saved_id and created_at=now();
  end if;
  return result;
end $$;
revoke all on function public.admin_save_staff_account(uuid,uuid,text,text,text,uuid,text,text,boolean,text,text,text) from public;
grant execute on function public.admin_save_staff_account(uuid,uuid,text,text,text,uuid,text,text,boolean,text,text,text) to anon,authenticated;
-- The legacy credential writers have no manager-session argument. Allow
-- verified Supabase administrators and trusted backend jobs only. PIN managers
-- use the audited route above, including on the reset and activation screens.
do $guard$
declare
  target regprocedure;
  src text;
begin
  foreach target in array array[
    'public.admin_reset_rider_pin(uuid,text,text)'::regprocedure,
    'public.admin_reset_rider_pin(boolean,text,text,uuid)'::regprocedure,
    'public.admin_upsert_rider_account(uuid,text,text,uuid,text,boolean,text)'::regprocedure,
    'public.upsert_manager_account(text,text,text,text,text)'::regprocedure
  ] loop
    src:=replace(pg_get_functiondef(target),chr(13),'');
    if strpos(src, E'\nBEGIN\n')=0 then raise exception 'Unexpected credential writer %',target; end if;
    execute regexp_replace(src,E'\nBEGIN\n',$body$
BEGIN
  IF coalesce(current_setting('role', true),'none') IN ('anon','authenticated')
     AND (auth.uid() IS NULL OR coalesce(public.current_user_delivery_role(),'') NOT IN
       ('admin','general_manager','branches_manager','operations_manager')) THEN
    RETURN json_build_object('success',false,'error','admin_required','message','استخدم صفحة الحسابات والأجهزة بحساب الإدارة.');
  END IF;
$body$);
  end loop;
end
$guard$;
notify pgrst,'reload schema';
