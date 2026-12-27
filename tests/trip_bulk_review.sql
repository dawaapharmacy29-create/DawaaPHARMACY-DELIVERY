-- Test the list RPC with synthetic rows only, without running trip or payment triggers.
begin;
create temporary table sample_trips as select * from public.internal_trips with no data;
do $test$
declare
  src text := pg_get_functiondef('public.admin_trips_fast(date,date,text,text,text,uuid,text,integer,integer)'::regprocedure);
  d date := date '2026-12-01';
  result jsonb;
  first_id text;
begin
  src := replace(src,'FUNCTION public.admin_trips_fast(', 'FUNCTION pg_temp.sample_list(');
  src := replace(src,'from public.internal_trips t','from pg_temp.sample_trips t');
  if src not like '%FUNCTION pg_temp.sample_list(%' or src not like '%from pg_temp.sample_trips t%' then
    raise exception 'RPC signature changed. Update test fixture.';
  end if;
  execute src;
  insert into pg_temp.sample_trips (id,rider_id,status,review_status,work_date,trip_type,reason,notes,
      registered_at,updated_at,proof_image_url,proof_captured_at,proof_required,proof_review_status,
      upload_status,evidence_status,needs_review,review_reason,duplicate_of,proof_exception_status,trip_multiplier)
  select gen_random_uuid(), '00000000-0000-0000-0000-000000000001', 'pending_approval','pending',d,'warehouse',
    'case-'||n,'نوع المشوار مخزن',
    timestamptz '2026-12-01 00:00+00' + interval '1 hour' * n,now(),
    case when n<>3 then 'https://example.invalid/'||case when n=8 then 7 else n end end,
    case when n<>9 then now() end,true,'pending','uploaded',case when n=10 then 'pending_upload' else 'pending_admin_review' end,
    n=4,case when n=4 then 'missing_shift' end,case when n=5 then gen_random_uuid() end,
    case when n=6 then 'pending' else 'none' end,case when n=11 then 1.5 else 1 end
    from generate_series(1,13) n;
  update pg_temp.sample_trips set registered_at=timestamptz '2026-12-01 12:05+00' where reason='case-13';
  result:=pg_temp.sample_list(d,d,'pending_approval');
  if result->'pending_counts' is distinct from '{"ready":2,"review":10}'::jsonb
    or result#>>'{summary,rejected}' is distinct from '1' or result->>'total_filtered' is distinct from '12'
    then raise exception 'incorrect pending or duplicate accounting';end if;
  result:=pg_temp.sample_list(d,d,'bulk_ready','all','all',null,null,1,0);
  first_id:=result#>>'{rows,0,id}';
  if result->>'total_filtered' is distinct from '2' or result#>>'{rows,0,reason}' is distinct from 'case-2'
    then raise exception 'page filtering must precede pagination';end if;
  result:=pg_temp.sample_list(d,d,'bulk_ready','all','all',null,null,1,1);
  if first_id is null or result#>>'{rows,0,id}'=first_id or result#>>'{rows,0,reason}' is distinct from 'case-1'
    then raise exception 'incorrect next page';end if;
  result:=pg_temp.sample_list(d,d,'manual_review','with_photo','all',null,'case-12');
  if result->>'total_filtered' is distinct from '1' or result#>'{rows,0,bulk_review_reasons}' is distinct from '["close_trip"]'::jsonb
    then raise exception 'search concealed a nearby trip';end if;
  result:=pg_temp.sample_list(d,d,'manual_review','all','all',null,'case-7');
  if result#>'{rows,0,bulk_review_reasons}' is distinct from '["reused_photo"]'::jsonb
    then raise exception 'search concealed a reused proof';end if;
  result:=pg_temp.sample_list(d,d,'manual_review','without_photo');
  if result->>'total_filtered' is distinct from '1' or not (result#>'{rows,0,bulk_review_reasons}' ? 'missing_photo')
    then raise exception 'missing proof was not held';end if;
end $test$;
select 'passed' as trip_review;
rollback;
