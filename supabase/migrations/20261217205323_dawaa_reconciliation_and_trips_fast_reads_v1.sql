-- Read-only compact snapshot. Same caller/RLS and operational-date boundaries as the list.
CREATE OR REPLACE FUNCTION public.admin_reconciliation_cycle_snapshot_v1(p_from date,p_to date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO 'pg_catalog','public' AS $function$
SELECT jsonb_build_object(
 'success',true,
 'orders',coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(o)) order by o.registered_at desc nulls last,o.id) from (select id,order_no,invoice_no,invoice_number,invoice_amount,invoice_value,customer_name,customer_phone,customer_code,customer_address,customer_name_snapshot,customer_phone_snapshot,customer_code_snapshot,customer_address_snapshot,rider_id,rider_name,driver_name,branch_id,branch_name,status,delivery_date,work_date,registered_at,created_at,updated_at,delivered_at,failed_reason,notes,bconnect_match_status,approval_status,review_status,final_count_status,count_exclusion_reason,is_countable,not_countable,excluded_from_incentive,is_deleted,deleted_at,deletion_reason,reassignment_reason,needs_review,review_reason,is_duplicate_invoice,original_order_id,duplicate_reason,duplicate_note,duplicate_review_status,order_multiplier,order_rate,order_earning,multiplier_reason,matched_amount,reconciliation_notes,preparing_doctor_name from public.delivery_orders where (work_date between p_from and p_to or (work_date is null and delivery_date between p_from and p_to))) o),'[]'::jsonb),
 'trips',coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(t)) order by t.registered_at desc nulls last,t.id) from (select id,rider_id,branch_id,branch_name,trip_date,work_date,registered_at,status,review_status,approved_at,needs_review,review_reason,proof_review_status,evidence_status,is_countable,duplicate_of,trip_rate,trip_multiplier,trip_earning,from_label,to_label,rejection_reason,notes from public.internal_trips where (work_date between p_from and p_to or (work_date is null and trip_date between p_from and p_to))) t),'[]'::jsonb),
 'attendance',coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(a))) from (select id,rider_id,work_date,check_in_at,check_out_at,total_minutes from public.attendance where work_date between p_from and p_to) a),'[]'::jsonb),
 'actions',coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(a))) from (select id,rider_id,shift_date,incident_at,action_type,final_action_type,review_status,final_amount,requested_amount,summary,general_manager_note from public.rider_shift_actions where shift_date between p_from and p_to) a),'[]'::jsonb)
);
$function$;

-- The function runs with the caller's existing SELECT privileges and RLS.
REVOKE EXECUTE ON FUNCTION public.admin_reconciliation_cycle_snapshot_v1(date,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_reconciliation_cycle_snapshot_v1(date,date) TO anon,authenticated,service_role;

-- Same effective trip decision as dawaa_trip_decision_state_v2; inline the exact
-- predicate in the read-only list to avoid one composite-row function invocation per trip.
CREATE OR REPLACE FUNCTION public.admin_trips_fast(p_period_start date, p_period_end date, p_status text DEFAULT NULL::text, p_proof text DEFAULT NULL::text, p_trip_type text DEFAULT NULL::text, p_rider_id uuid DEFAULT NULL::uuid, p_search text DEFAULT NULL::text, p_limit integer DEFAULT 100, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
with raw_base as (
  select
    t.id,t.rider_id,t.rider_name,t.branch_id,t.branch_name,t.trip_date,t.work_date,t.trip_type,
    t.from_label,t.to_label,t.reason,t.related_invoice_number,t.has_invoice_reference,
    t.proof_required,t.proof_image_url,t.proof_note,t.proof_captured_at,t.proof_uploaded_at,t.proof_source,
    t.proof_review_status,t.proof_exception_reason,t.proof_exception_status,t.status,t.review_status,
    t.needs_review,t.rejection_reason,t.approved_at,t.registered_at,t.created_at,t.trip_rate,t.trip_earning,
    t.is_countable,t.duplicate_of,t.trip_multiplier,t.notes,t.requester_name,t.requested_by_name,t.review_reason,t.updated_at,t.approved_by_name,t.proof_archive_status,t.proof_image_deleted_at,CASE
 WHEN lower(coalesce(t.status,t.review_status,'')) IN ('rejected','declined','cancelled','canceled')
   OR t.duplicate_of IS NOT NULL OR lower(coalesce(t.review_status,''))='rejected' THEN 'excluded'
 WHEN lower(coalesce(t.status,t.review_status,'')) LIKE 'pending%'
   OR coalesce(t.needs_review,false) OR coalesce(t.proof_review_status,'')='pending_upload'
   OR coalesce(t.evidence_status,'')='pending_upload' THEN 'pending'
 WHEN lower(coalesce(t.status,t.review_status,'')) IN ('approved','completed','countable')
   AND coalesce(t.is_countable,true)
   AND (t.review_status='approved' OR t.approved_at IS NOT NULL OR t.status IN ('completed','countable'))
 THEN 'counted'
 WHEN t.is_countable IS FALSE THEN 'excluded'
 ELSE 'pending'
END as decision_state_v2,
    lag(t.registered_at) over (partition by t.rider_id order by t.registered_at) as prev_trip_at,
    lead(t.registered_at) over (partition by t.rider_id order by t.registered_at) as next_trip_at
  from public.internal_trips t
  where (t.work_date between p_period_start and p_period_end or (t.work_date is null and t.trip_date between p_period_start and p_period_end))
),
calc as (
  select *,
    case when prev_trip_at is null then null else floor(extract(epoch from (registered_at-prev_trip_at))/60)::int end as prev_gap_minutes,
    case when next_trip_at is null then null else floor(extract(epoch from (next_trip_at-registered_at))/60)::int end as next_gap_minutes
  from raw_base
),
base as (
  select
    id,rider_id,rider_name,branch_id,branch_name,
    to_char((coalesce(registered_at,created_at) at time zone 'Africa/Cairo'),'DD-MM-YYYY · HH24:MI') as trip_date,
    work_date,trip_type,from_label,to_label,reason,related_invoice_number,has_invoice_reference,
    proof_required,proof_image_url,proof_note,proof_captured_at,proof_uploaded_at,proof_source,
    proof_review_status,proof_exception_reason,proof_exception_status,status,review_status,
    needs_review,rejection_reason,approved_at,registered_at,created_at,trip_rate,trip_earning,
    is_countable,duplicate_of,trip_multiplier,notes,requester_name,requested_by_name,review_reason,updated_at,approved_by_name,proof_archive_status,proof_image_deleted_at,decision_state_v2,
    prev_trip_at,next_trip_at,prev_gap_minutes,next_gap_minutes,
    least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) as proximity_minutes,
    case
      when least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) <= 5 then 'critical'
      when least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) <= 10 then 'warning'
      else 'normal'
    end as proximity_level,
    case
      when least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) <= 5 then 'close_trip_critical'
      when least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) <= 10 then 'close_trip_warning'
      when coalesce(proof_required,true)=true and coalesce(nullif(trim(proof_image_url),''),null) is null then 'missing_required_photo'
      when coalesce(nullif(trim(proof_image_url),''),null) is not null and proof_captured_at is null then 'photo_without_capture_time'
      when proof_exception_status='pending' then 'exception_pending_review'
      when status='pending_approval' then 'pending_approval'
      else 'ok'
    end as audit_status,
    case
      when least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) <= 5 then
        '⚠️ مشوار آخر لنفس الدليفري خلال ' || least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) || ' د · ' || coalesce(reason,'بدون سبب')
      when least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) <= 10 then
        'تنبيه: مشوار قريب لنفس الدليفري خلال ' || least(coalesce(prev_gap_minutes,2147483647),coalesce(next_gap_minutes,2147483647)) || ' د · ' || coalesce(reason,'بدون سبب')
      else coalesce(reason,'بدون سبب')
    end as display_reason
  from calc
),
summary as (
  select jsonb_build_object(
    'all',count(*),
    'with_photo',count(*) filter(where coalesce(nullif(trim(proof_image_url),''),null) is not null),
    'without_photo',count(*) filter(where coalesce(nullif(trim(proof_image_url),''),null) is null),
    'pending',count(*) filter(where decision_state_v2='pending'),
    'approved',count(*) filter(where decision_state_v2='counted'),
    'rejected',count(*) filter(where decision_state_v2='excluded'),
    'proof_exceptions',count(*) filter(where proof_exception_status='pending'),
    'close_critical',count(*) filter(where proximity_level='critical'),
    'close_warning',count(*) filter(where proximity_level='warning')
  ) value from base
),
filtered as (
  select * from base
  where (p_status is null or p_status='' or p_status='all'
      or (p_status='pending_approval' and decision_state_v2='pending')
      or (p_status='approved' and decision_state_v2='counted')
      or (p_status='rejected' and decision_state_v2='excluded')
      or (p_status not in ('pending_approval','approved','rejected') and status=p_status))
    and (p_proof is null or p_proof='' or p_proof='all'
      or (p_proof='with_photo' and coalesce(nullif(trim(proof_image_url),''),null) is not null)
      or (p_proof='without_photo' and coalesce(nullif(trim(proof_image_url),''),null) is null))
    and (p_trip_type is null or p_trip_type='' or p_trip_type='all' or trip_type=p_trip_type)
    and (p_rider_id is null or rider_id=p_rider_id)
    and (coalesce(trim(p_search),'')=''
      or coalesce(rider_name,'') ilike '%'||trim(p_search)||'%'
      or coalesce(branch_name,'') ilike '%'||trim(p_search)||'%'
      or coalesce(reason,'') ilike '%'||trim(p_search)||'%'
      or coalesce(from_label,'') ilike '%'||trim(p_search)||'%'
      or coalesce(to_label,'') ilike '%'||trim(p_search)||'%'
      or coalesce(related_invoice_number,'') ilike '%'||trim(p_search)||'%')
),
page as (
  select * from filtered order by registered_at desc nulls last, id desc limit least(greatest(p_limit,1),200) offset greatest(p_offset,0)
)
select jsonb_build_object(
  'success',true,
  'summary',(select value from summary),
  'total_filtered',(select count(*) from filtered),
  'rows',coalesce((select jsonb_agg((to_jsonb(page) - 'reason') || jsonb_build_object('reason',display_reason) order by registered_at desc nulls last, id desc) from page),'[]'::jsonb),
  'limit',least(greatest(p_limit,1),200),
  'offset',greatest(p_offset,0)
);
$function$;
