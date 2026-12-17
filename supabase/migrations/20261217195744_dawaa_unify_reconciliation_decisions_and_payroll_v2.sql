-- Shared read-only accounting decisions; no stored human approval is overwritten.
CREATE OR REPLACE FUNCTION public.dawaa_order_decision_state_v2(p_order public.delivery_orders)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, public
AS $decision$ SELECT CASE
 WHEN (p_order).deleted_at IS NOT NULL OR coalesce((p_order).is_deleted,false) THEN 'deleted'
 WHEN lower(coalesce((p_order).status,''))='failed' THEN 'failed'
 WHEN lower(coalesce((p_order).status,'')) IN ('cancelled','canceled')
   OR (lower(coalesce((p_order).status,''))='returned' AND NOT (coalesce((p_order).duplicate_review_status,'')='approved' AND coalesce((p_order).duplicate_reason,'')='return'))
   OR coalesce((p_order).not_countable,false) OR coalesce((p_order).excluded_from_incentive,false)
   OR lower(coalesce((p_order).final_count_status,'')) LIKE 'excluded%'
   OR lower(coalesce((p_order).final_count_status,'')) IN ('rejected','deleted_not_counted')
   OR lower(coalesce((p_order).approval_status,''))='rejected'
   OR lower(coalesce((p_order).duplicate_review_status,''))='rejected' THEN 'excluded'
 WHEN coalesce((p_order).is_countable,false)
   AND lower(coalesce((p_order).final_count_status,'')) LIKE 'counted%'
   AND NOT coalesce((p_order).needs_review,false)
   AND (lower(coalesce((p_order).status,''))='delivered'
      OR (lower(coalesce((p_order).status,''))='returned' AND (p_order).duplicate_review_status='approved' AND (p_order).duplicate_reason='return')
      OR (lower(coalesce((p_order).status,''))='registered' AND ((p_order).bconnect_match_status='manually_approved' OR (p_order).final_count_status IN ('counted_manual_approval','counted_multiplier_manual_approval'))))
   AND (lower(coalesce((p_order).bconnect_match_status,'')) IN ('matched','cross_branch_matched','manually_approved','matched_customer_name_mismatch')
      OR (p_order).final_count_status IN ('counted_manual_approval','counted_multiplier_manual_approval')
      OR ((p_order).final_count_status='counted_duplicate_visit_approved' AND (p_order).duplicate_review_status='approved'))
   AND lower(coalesce((p_order).duplicate_review_status,'')) <> 'pending'
   AND (NOT coalesce((p_order).is_duplicate_invoice,false) AND (p_order).original_order_id IS NULL OR (p_order).duplicate_review_status='approved')
   AND (coalesce((p_order).order_multiplier,1)<1.5 OR (p_order).approval_status='approved'
      OR (p_order).final_count_status IN ('counted_multiplier_manual_approval','counted_multiplier_invoice_approved')
      OR ((p_order).final_count_status='counted_manual_approval' AND (p_order).bconnect_match_status='manually_approved'))
 THEN 'counted'
 ELSE 'pending'
END $decision$;
CREATE OR REPLACE FUNCTION public.dawaa_trip_decision_state_v2(p_trip public.internal_trips)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, public
AS $decision$ SELECT CASE
 WHEN lower(coalesce((p_trip).status,(p_trip).review_status,'')) IN ('rejected','declined','cancelled','canceled')
   OR (p_trip).duplicate_of IS NOT NULL OR lower(coalesce((p_trip).review_status,''))='rejected' THEN 'excluded'
 WHEN lower(coalesce((p_trip).status,(p_trip).review_status,'')) LIKE 'pending%'
   OR coalesce((p_trip).needs_review,false) OR coalesce((p_trip).proof_review_status,'')='pending_upload'
   OR coalesce((p_trip).evidence_status,'')='pending_upload' THEN 'pending'
 WHEN lower(coalesce((p_trip).status,(p_trip).review_status,'')) IN ('approved','completed','countable')
   AND coalesce((p_trip).is_countable,true)
   AND ((p_trip).review_status='approved' OR (p_trip).approved_at IS NOT NULL OR (p_trip).status IN ('completed','countable'))
 THEN 'counted'
 WHEN (p_trip).is_countable IS FALSE THEN 'excluded'
 ELSE 'pending'
END $decision$;

CREATE OR REPLACE FUNCTION public.delivery_payroll_activity_export_v1(p_cycle_start date, p_cycle_end date)
 RETURNS TABLE(rider_id uuid, rider_name text, branch_name text, rider_active boolean, orders_total integer, orders_counted integer, orders_x1 integer, orders_x1_5 integer, orders_pending integer, orders_failed integer, orders_excluded integer, orders_duplicates integer, trips_total integer, trips_approved integer, trip_weighted_units numeric, trips_pending integer, trips_rejected integer, trips_duplicates integer, ready_for_final boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
with r as (
  select id,name,branch_name,coalesce(active,true) active from public.riders
), os as (
  select o.*, public.dawaa_order_decision_state_v2(o) as decision_state_v2 from public.delivery_orders o
  where o.rider_id is not null
    and coalesce(o.work_date,o.delivery_date,(coalesce(o.registered_at,o.created_at,now()) at time zone 'Africa/Cairo')::date)
        between p_cycle_start and p_cycle_end
    and o.deleted_at is null and NOT coalesce(o.is_deleted,false)
), oa as (
  select
    o.rider_id,
    count(*)::int total_orders,
    count(*) filter(where
      o.decision_state_v2='counted'
    )::int counted_orders,
    count(*) filter(where
      o.decision_state_v2='counted'
      and coalesce(o.order_multiplier,1)<1.5
    )::int orders_x1,
    count(*) filter(where
      o.decision_state_v2='counted'
      and coalesce(o.order_multiplier,1)>=1.5
    )::int orders_x1_5,
    count(*) filter(where o.decision_state_v2='pending')::int pending_orders,
    count(*) filter(where o.decision_state_v2='failed')::int failed_orders,
    count(*) filter(where o.decision_state_v2='excluded')::int excluded_orders,
    count(*) filter(where coalesce(o.is_duplicate_invoice,false) or coalesce(o.duplicate_warning,false) or o.original_order_id is not null)::int duplicate_orders
  from os o group by o.rider_id
), ts as (
  select t.*, public.dawaa_trip_decision_state_v2(t) as decision_state_v2 from public.internal_trips t
  where t.rider_id is not null
    and coalesce(t.work_date,t.trip_date,(coalesce(t.registered_at,t.created_at,now()) at time zone 'Africa/Cairo')::date)
        between p_cycle_start and p_cycle_end
), ta as (
  select
    t.rider_id,
    count(*)::int total_trips,
    count(*) filter(where t.decision_state_v2='counted')::int approved_trips,
    coalesce(sum(case when t.decision_state_v2='counted' then coalesce(t.trip_multiplier,1) else 0 end),0)::numeric weighted_trip_units,
    count(*) filter(where t.decision_state_v2='pending')::int pending_trips,
    count(*) filter(where t.decision_state_v2='excluded')::int rejected_trips,
    count(*) filter(where t.duplicate_of is not null)::int duplicate_trips
  from ts t group by t.rider_id
)
select
  r.id,r.name,r.branch_name,r.active,
  coalesce(oa.total_orders,0),coalesce(oa.counted_orders,0),coalesce(oa.orders_x1,0),coalesce(oa.orders_x1_5,0),coalesce(oa.pending_orders,0),coalesce(oa.failed_orders,0),coalesce(oa.excluded_orders,0),coalesce(oa.duplicate_orders,0),
  coalesce(ta.total_trips,0),coalesce(ta.approved_trips,0),coalesce(ta.weighted_trip_units,0),coalesce(ta.pending_trips,0),coalesce(ta.rejected_trips,0),coalesce(ta.duplicate_trips,0),
  (coalesce(oa.pending_orders,0)=0 and coalesce(ta.pending_trips,0)=0) as ready_for_final
from r
left join oa on oa.rider_id=r.id
left join ta on ta.rider_id=r.id
where coalesce(oa.total_orders,0)>0 or coalesce(ta.total_trips,0)>0 or r.active=true
order by r.branch_name,r.name;
$function$;

CREATE OR REPLACE FUNCTION public.delivery_payroll_activity_export_v2(p_cycle_start date, p_cycle_end date)
 RETURNS TABLE(rider_id uuid, rider_name text, branch_name text, rider_active boolean, orders_total integer, orders_counted integer, orders_x1 integer, orders_x1_5 integer, orders_pending integer, orders_failed integer, orders_excluded integer, orders_duplicates integer, trips_total integer, trips_approved integer, trip_weighted_units numeric, trips_pending integer, trips_rejected integer, trips_duplicates integer, app_attendance_days integer, app_attendance_minutes integer, app_attendance_open_shifts integer, app_attendance_review_shifts integer, ready_for_final boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
with r as (
  select id,name,branch_name,coalesce(active,true) active from public.riders
), os as (
  select o.*, public.dawaa_order_decision_state_v2(o) as decision_state_v2 from public.delivery_orders o
  where o.rider_id is not null
    and coalesce(o.work_date,o.delivery_date,(coalesce(o.registered_at,o.created_at,now()) at time zone 'Africa/Cairo')::date) between p_cycle_start and p_cycle_end
    and o.deleted_at is null and NOT coalesce(o.is_deleted,false)
), oa as (
  select o.rider_id,
    count(*)::int total_orders,
    count(*) filter(where o.decision_state_v2='counted')::int counted_orders,
    count(*) filter(where o.decision_state_v2='counted' and coalesce(o.order_multiplier,1)<1.5)::int orders_x1,
    count(*) filter(where o.decision_state_v2='counted' and coalesce(o.order_multiplier,1)>=1.5)::int orders_x1_5,
    count(*) filter(where o.decision_state_v2='pending')::int pending_orders,
    count(*) filter(where o.decision_state_v2='failed')::int failed_orders,
    count(*) filter(where o.decision_state_v2='excluded')::int excluded_orders,
    count(*) filter(where coalesce(o.is_duplicate_invoice,false) or coalesce(o.duplicate_warning,false) or o.original_order_id is not null)::int duplicate_orders
  from os o group by o.rider_id
), ts as (
  select t.*, public.dawaa_trip_decision_state_v2(t) as decision_state_v2 from public.internal_trips t
  where t.rider_id is not null
    and coalesce(t.work_date,t.trip_date,(coalesce(t.registered_at,t.created_at,now()) at time zone 'Africa/Cairo')::date) between p_cycle_start and p_cycle_end
), ta as (
  select t.rider_id,
    count(*)::int total_trips,
    count(*) filter(where t.decision_state_v2='counted')::int approved_trips,
    coalesce(sum(case when t.decision_state_v2='counted' then coalesce(t.trip_multiplier,1) else 0 end),0)::numeric weighted_trip_units,
    count(*) filter(where t.decision_state_v2='pending')::int pending_trips,
    count(*) filter(where t.decision_state_v2='excluded')::int rejected_trips,
    count(*) filter(where t.duplicate_of is not null)::int duplicate_trips
  from ts t group by t.rider_id
), da as (
  select a.rider_id,
    count(distinct a.shift_date) filter(where a.check_in_time is not null)::int attendance_days,
    coalesce(sum(coalesce(a.total_minutes,0)),0)::int attendance_minutes,
    count(*) filter(where a.check_in_time is not null and a.check_out_time is null)::int open_shifts,
    count(*) filter(where coalesce(a.needs_review,false))::int review_shifts
  from public.delivery_attendance a
  where a.rider_id is not null and a.shift_date between p_cycle_start and p_cycle_end
  group by a.rider_id
)
select r.id,r.name,r.branch_name,r.active,
  coalesce(oa.total_orders,0),coalesce(oa.counted_orders,0),coalesce(oa.orders_x1,0),coalesce(oa.orders_x1_5,0),coalesce(oa.pending_orders,0),coalesce(oa.failed_orders,0),coalesce(oa.excluded_orders,0),coalesce(oa.duplicate_orders,0),
  coalesce(ta.total_trips,0),coalesce(ta.approved_trips,0),coalesce(ta.weighted_trip_units,0),coalesce(ta.pending_trips,0),coalesce(ta.rejected_trips,0),coalesce(ta.duplicate_trips,0),
  coalesce(da.attendance_days,0),coalesce(da.attendance_minutes,0),coalesce(da.open_shifts,0),coalesce(da.review_shifts,0),
  (coalesce(oa.pending_orders,0)=0 and coalesce(ta.pending_trips,0)=0) as ready_for_final
from r
left join oa on oa.rider_id=r.id
left join ta on ta.rider_id=r.id
left join da on da.rider_id=r.id
where coalesce(oa.total_orders,0)>0 or coalesce(ta.total_trips,0)>0 or coalesce(da.attendance_days,0)>0 or r.active=true
order by r.branch_name,r.name;
$function$;

CREATE OR REPLACE FUNCTION public.delivery_rider_financial_summary_v1(p_rider_id uuid, p_period_start date, p_period_end date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
with rider as (
  select r.* from public.riders r where r.id=p_rider_id
),
profile as (
  select
    coalesce(p.hourly_rate,r.hourly_rate,0)::numeric hourly_rate,
    coalesce(p.base_salary,case when coalesce(r.salary_type,'hourly')='monthly' then r.monthly_salary else 0 end,0)::numeric base_salary,
    coalesce(p.monthly_bonus,r.monthly_incentive_base,r.monthly_bonus_base,0)::numeric monthly_bonus_base,
    coalesce(p.quarterly_bonus,r.quarterly_incentive_base,0)::numeric quarterly_bonus_base,
    coalesce(p.order_1x_rate,r.order_rate,0)::numeric order_1x_rate,
    coalesce(nullif(p.order_1_5x_rate,0),coalesce(p.order_1x_rate,r.order_rate,0)*1.5,0)::numeric order_1_5x_rate,
    coalesce(p.internal_trip_rate,r.trip_rate,0)::numeric trip_rate,
    case when p.id is null then 'riders_fallback' else 'cycle_snapshot' end rate_source,
    p.id compensation_snapshot_id
  from rider r
  left join lateral (
    select q.*
    from public.rider_compensation_profiles q
    where q.rider_id=r.id
      and q.cycle_start=p_period_start
      and q.cycle_end=p_period_end
    order by q.updated_at desc nulls last,q.created_at desc
    limit 1
  ) p on true
),
attendance as (
  select
    coalesce(sum(
      case
        when a.check_out_time is null then 0
        when coalesce(a.total_minutes,0) between 1 and 1080 then a.total_minutes
        when a.check_in_time is not null
          and extract(epoch from(a.check_out_time-a.check_in_time))/60 between 1 and 1080
          then extract(epoch from(a.check_out_time-a.check_in_time))/60
        else 0
      end
    ),0)::numeric work_minutes,
    count(*) filter(where a.check_out_time is not null)::int closed_shifts,
    count(*) filter(where a.check_out_time is null)::int open_shifts,
    count(*) filter(where coalesce(a.needs_review,false))::int review_shifts
  from public.delivery_attendance a
  where a.rider_id=p_rider_id and a.shift_date between p_period_start and p_period_end
),
orders_scope as (
  select o.*, public.dawaa_order_decision_state_v2(o) as decision_state_v2 from public.delivery_orders o
  where o.rider_id=p_rider_id
    and coalesce(o.work_date,o.delivery_date,(coalesce(o.registered_at,o.created_at,now()) at time zone 'Africa/Cairo')::date)
      between p_period_start and p_period_end
    and o.deleted_at is null and NOT coalesce(o.is_deleted,false)
),
orders as (
  select
    count(*)::int total_orders,
    count(*) filter(where
      decision_state_v2='counted'
    )::int counted_orders,
    count(*) filter(where
      decision_state_v2='counted'
      and coalesce(order_multiplier,1)<1.5
    )::int orders_1x,
    count(*) filter(where
      decision_state_v2='counted'
      and coalesce(order_multiplier,1)>=1.5
    )::int orders_1_5x,
    count(*) filter(where decision_state_v2='pending')::int pending_review_orders,
    count(*) filter(where decision_state_v2='failed')::int failed_orders,
    count(*) filter(where decision_state_v2='excluded')::int excluded_orders,
    count(*) filter(where coalesce(is_duplicate_invoice,false) or coalesce(duplicate_warning,false) or original_order_id is not null)::int duplicate_orders,
    count(*) filter(where (coalesce(is_duplicate_invoice,false) or coalesce(duplicate_warning,false) or original_order_id is not null) and lower(coalesce(duplicate_review_status,''))='approved')::int duplicate_approved_orders,
    count(*) filter(where (coalesce(is_duplicate_invoice,false) or coalesce(duplicate_warning,false) or original_order_id is not null) and lower(coalesce(duplicate_review_status,''))='pending')::int duplicate_pending_orders,
    count(*) filter(where (coalesce(is_duplicate_invoice,false) or coalesce(duplicate_warning,false) or original_order_id is not null) and lower(coalesce(duplicate_review_status,''))='rejected')::int duplicate_rejected_orders
  from orders_scope
),
trips_scope as (
  select t.*, public.dawaa_trip_decision_state_v2(t) as decision_state_v2 from public.internal_trips t
  where t.rider_id=p_rider_id
    and coalesce(t.work_date,t.trip_date,(coalesce(t.registered_at,t.created_at,now()) at time zone 'Africa/Cairo')::date)
      between p_period_start and p_period_end
),
trips as (
  select
    count(*)::int total_trips,
    count(*) filter(where
      decision_state_v2='counted'
    )::int approved_trips,
    coalesce(sum(case when
      decision_state_v2='counted'
      then coalesce(trip_multiplier,1) else 0 end),0)::numeric weighted_trip_units,
    count(*) filter(where decision_state_v2='pending')::int pending_trips,
    count(*) filter(where decision_state_v2='excluded')::int rejected_trips,
    count(*) filter(where duplicate_of is not null)::int duplicate_trips
  from trips_scope
),
adjustments as (
  select
    coalesce(sum(case when status='approved' and adjustment_type='reward' then abs(coalesce(final_amount,amount,0)) else 0 end),0)::numeric rewards,
    coalesce(sum(case when status='approved' and adjustment_type='penalty' then abs(coalesce(final_amount,amount,0)) else 0 end),0)::numeric penalties
  from public.rider_adjustments
  where rider_id=p_rider_id and cycle_start<=p_period_end and cycle_end>=p_period_start
),
bonuses as (
  select
    max(earned_amount) filter(where bonus_type='monthly' and status='approved')::numeric monthly_assessed,
    max(earned_amount) filter(where bonus_type='quarterly' and status='approved')::numeric quarterly_assessed
  from public.rider_bonus_assessments
  where rider_id=p_rider_id and cycle_start=p_period_start and cycle_end=p_period_end
),
calc as (
  select
    r.id rider_id_value,r.name rider_name_value,
    p.hourly_rate,p.base_salary,p.monthly_bonus_base,p.quarterly_bonus_base,p.order_1x_rate,p.order_1_5x_rate,p.trip_rate,p.rate_source,p.compensation_snapshot_id,
    a.work_minutes,a.closed_shifts,a.open_shifts,a.review_shifts,
    o.total_orders,o.counted_orders,o.orders_1x,o.orders_1_5x,o.pending_review_orders,o.failed_orders,o.excluded_orders,o.duplicate_orders,o.duplicate_approved_orders,o.duplicate_pending_orders,o.duplicate_rejected_orders,
    t.total_trips,t.approved_trips,t.weighted_trip_units,t.pending_trips,t.rejected_trips,t.duplicate_trips,
    adj.rewards,adj.penalties,b.monthly_assessed,b.quarterly_assessed,
    round(a.work_minutes/60.0,2) work_hours,
    round((a.work_minutes/60.0)*p.hourly_rate,2) hourly_pay,
    round(o.orders_1x*p.order_1x_rate + o.orders_1_5x*p.order_1_5x_rate,2) order_pay,
    round(t.weighted_trip_units*p.trip_rate,2) trip_pay,
    case
      when b.monthly_assessed is not null then b.monthly_assessed
      when (a.work_minutes>0 or o.counted_orders>0 or t.approved_trips>0) then p.monthly_bonus_base
      else 0
    end::numeric monthly_bonus_earned,
    coalesce(b.quarterly_assessed,0)::numeric quarterly_bonus_earned
  from rider r cross join profile p cross join attendance a cross join orders o cross join trips t cross join adjustments adj cross join bonuses b
)
select jsonb_build_object(
  'schema','delivery_rider_financial_summary_v1',
  'rider_id',rider_id_value,
  'rider_name',rider_name_value,
  'period_start',p_period_start,
  'period_end',p_period_end,
  'rate_source',rate_source,
  'compensation_snapshot_id',compensation_snapshot_id,
  'rates',jsonb_build_object(
    'hourly_rate',hourly_rate,'order_1x_rate',order_1x_rate,'order_1_5x_rate',order_1_5x_rate,
    'trip_rate',trip_rate,'monthly_bonus_base',monthly_bonus_base,'quarterly_bonus_base',quarterly_bonus_base,'base_salary',base_salary
  ),
  'attendance',jsonb_build_object(
    'work_hours',work_hours,'closed_shifts',closed_shifts,'open_shifts',open_shifts,'review_shifts',review_shifts,'hourly_pay',hourly_pay
  ),
  'orders',jsonb_build_object(
    'total',total_orders,'counted',counted_orders,'uncounted',greatest(total_orders-counted_orders,0),'x1',orders_1x,'x1_5',orders_1_5x,
    'pending_review',pending_review_orders,'failed',failed_orders,'excluded',excluded_orders,
    'duplicates',duplicate_orders,'duplicate_approved',duplicate_approved_orders,'duplicate_pending',duplicate_pending_orders,'duplicate_rejected',duplicate_rejected_orders,'pay',order_pay
  ),
  'trips',jsonb_build_object(
    'total',total_trips,'approved',approved_trips,'weighted_units',weighted_trip_units,'pending',pending_trips,
    'rejected',rejected_trips,'duplicates',duplicate_trips,'pay',trip_pay
  ),
  'bonuses',jsonb_build_object(
    'monthly_earned',monthly_bonus_earned,
    'monthly_source',case when monthly_assessed is not null then 'approved_assessment' else 'base_if_active' end,
    'quarterly_earned',quarterly_bonus_earned,
    'quarterly_source',case when quarterly_assessed is not null then 'approved_assessment' else 'none' end,
    'rewards',rewards,'penalties',penalties
  ),
  'gross_pay',round(base_salary+hourly_pay+order_pay+trip_pay+monthly_bonus_earned+quarterly_bonus_earned+rewards,2),
  'net_pay',round(base_salary+hourly_pay+order_pay+trip_pay+monthly_bonus_earned+quarterly_bonus_earned+rewards-penalties,2),
  'readiness',jsonb_build_object(
    'financial_configured',(hourly_rate>0 or order_1x_rate>0 or trip_rate>0 or monthly_bonus_base>0 or base_salary>0),
    'pending_attendance_reviews',review_shifts,
    'open_shifts',open_shifts,
    'pending_order_reviews',pending_review_orders,
    'pending_trips',pending_trips,
    'ready_for_final',(
      (hourly_rate>0 or order_1x_rate>0 or trip_rate>0 or monthly_bonus_base>0 or base_salary>0)
      and review_shifts=0 and open_shifts=0 and pending_review_orders=0 and pending_trips=0
    )
  )
)
from calc;
$function$;

CREATE OR REPLACE FUNCTION public.rider_mark_order_delivered(p_token text, p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_session record;v_account record;v_order record;
begin
  select * into v_session from public.rider_sessions where session_token=p_token and coalesce(revoked,false)=false and revoked_at is null and(expires_at is null or expires_at>now()) limit 1;
  if not found then return jsonb_build_object('success',false,'message','انتهت الجلسة'); end if;
  select * into v_account from public.rider_accounts where id=v_session.account_id limit 1;
  update public.delivery_orders set status='delivered',delivered_at=now(),arrived_at=now(),dispatch_status='delivered',updated_at=now()
  where id::text=p_order_id and rider_id=coalesce(v_session.rider_id,v_account.rider_id) and deleted_at is null and NOT coalesce(is_deleted,false) and lower(coalesce(status,'')) not in('delivered','تم التسليم','failed','returned','cancelled','canceled') returning * into v_order;
  if not found then return jsonb_build_object('success',false,'message','الأوردر تم تسليمه بالفعل أو غير متاح'); end if;
  return jsonb_build_object('success',true,'message','تم تأكيد التسليم بنجاح','order',to_jsonb(v_order));
end $function$;

CREATE OR REPLACE FUNCTION public.get_rider_cycle_summary_v2(p_rider_id uuid, p_period_start date, p_period_end date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
with orders_scope as (
  select o.*, public.dawaa_order_decision_state_v2(o) as decision_state_v2
  from public.delivery_orders o
  where o.rider_id = p_rider_id
    and coalesce(o.work_date, o.delivery_date, o.registered_at::date, o.created_at::date) >= p_period_start
    and coalesce(o.work_date, o.delivery_date, o.registered_at::date, o.created_at::date) <= p_period_end
    and o.deleted_at is null and NOT coalesce(o.is_deleted,false)
),
trips_scope as (
  select t.*, public.dawaa_trip_decision_state_v2(t) as decision_state_v2
  from public.internal_trips t
  where t.rider_id = p_rider_id
    and coalesce(t.work_date, t.trip_date, t.registered_at::date, t.created_at::date) >= p_period_start
    and coalesce(t.work_date, t.trip_date, t.registered_at::date, t.created_at::date) <= p_period_end
),
order_counts as (
  select
    count(*)::integer as total_orders,
    count(*) filter (where status = 'delivered')::integer as delivered_orders,
    count(*) filter (where status = 'failed')::integer as failed_orders,
    count(*) filter (where coalesce(status, '') not in ('delivered', 'failed', 'cancelled', 'canceled'))::integer as pending_orders,
    count(*) filter (where decision_state_v2='counted')::integer as countable_orders,
    count(*) filter (where decision_state_v2='excluded')::integer as excluded_orders,
    count(*) filter (where coalesce(order_multiplier, 1) >= 1.5)::integer as multiplier_orders,
    count(*) filter (where coalesce(is_duplicate_invoice, false) = true)::integer as duplicate_orders
  from orders_scope
),
trip_counts as (
  select
    count(*)::integer as total_trips,
    count(*) filter (
      where decision_state_v2='counted'
    )::integer as approved_trips,
    count(*) filter (where decision_state_v2='pending')::integer as pending_trips,
    count(*) filter (
      where coalesce(proof_review_status, '') = 'pending_upload'
         or coalesce(evidence_status, '') = 'pending_upload'
         or (decision_state_v2='pending' AND coalesce(is_countable,true)=false)
    )::integer as pending_proof_trips
  from trips_scope
)
select to_jsonb(order_counts.*) || to_jsonb(trip_counts.*)
from order_counts, trip_counts;
$function$;

CREATE OR REPLACE FUNCTION public.delivery_performance_fast(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO 'public'
AS $function$
with order_stats as (
  select
    o.rider_id,
    count(*)::int total_orders,
    count(*) filter(where o.registered_at is not null or o.created_at is not null)::int registered_orders,
    count(*) filter(where lower(coalesce(o.status,''))='delivered' or o.delivered_at is not null)::int delivered_orders,
    count(*) filter(where lower(coalesce(o.status,'')) like '%fail%' or o.failed_at is not null or o.failed_reason is not null)::int failed_orders,
    count(*) filter(where coalesce(o.is_duplicate_invoice,false)=true)::int duplicate_orders,
    count(*) filter(where coalesce(o.is_multiplier_order,false)=true or coalesce(o.order_multiplier,1)>1)::int multiplier_orders,
    count(*) filter(where public.dawaa_order_decision_state_v2(o)<>'counted')::int uncounted_orders,
    count(*) filter(where lower(coalesce(o.bconnect_match_status,o.reconciliation_status,'')) in ('pending','unmatched','not_found'))::int pending_reconciliation_orders,
    count(*) filter(where coalesce(o.needs_review,false)=true or lower(coalesce(o.review_status,o.duplicate_review_status,'')) in ('technical_review','pending_review'))::int review_orders
  from public.delivery_orders o
  where o.deleted_at is null
    and coalesce(o.work_date,o.delivery_date,(coalesce(o.registered_at,o.created_at) at time zone 'Africa/Cairo')::date) between p_from and p_to
  group by o.rider_id
),
trip_stats as (
  select
    t.rider_id,
    count(*)::int trips,
    count(*) filter(where public.dawaa_trip_decision_state_v2(t)='counted')::int approved_trips
  from public.internal_trips t
  where coalesce(t.work_date,t.trip_date) between p_from and p_to
  group by t.rider_id
),
action_stats as (
  select
    a.rider_id,
    coalesce(sum(case when a.review_status='approved' and lower(coalesce(a.final_action_type,a.action_type,'')) in ('reward','reward_request','bonus_request') then coalesce(a.final_amount,a.requested_amount,0) else 0 end),0) rewards,
    coalesce(sum(case when a.review_status='approved' and lower(coalesce(a.final_action_type,a.action_type,'')) in ('deduction','deduction_request') then coalesce(a.final_amount,a.requested_amount,0) else 0 end),0) penalties
  from public.rider_shift_actions a
  where a.incident_at::date between p_from and p_to
  group by a.rider_id
),
rows as (
  select
    r.id rider_id,
    coalesce(r.name,r.username,'غير محدد') rider_name,
    coalesce(r.branch_name,b.name,b.display_name,'غير محدد') branch_name,
    coalesce(os.total_orders,0)::int total_orders,
    coalesce(os.registered_orders,0)::int registered_orders,
    coalesce(os.delivered_orders,0)::int delivered_orders,
    coalesce(os.failed_orders,0)::int failed_orders,
    coalesce(os.duplicate_orders,0)::int duplicate_orders,
    coalesce(os.multiplier_orders,0)::int multiplier_orders,
    coalesce(os.uncounted_orders,0)::int uncounted_orders,
    coalesce(os.pending_reconciliation_orders,0)::int pending_reconciliation_orders,
    coalesce(os.review_orders,0)::int review_orders,
    coalesce(ts.trips,0)::int trips,
    coalesce(ts.approved_trips,0)::int approved_trips,
    coalesce(a.rewards,0) rewards,
    coalesce(a.penalties,0) penalties,
    coalesce(a.rewards,0)-coalesce(a.penalties,0) net_earnings,
    case when coalesce(os.total_orders,0)=0 then 0 else round(coalesce(os.delivered_orders,0)::numeric*100/os.total_orders,1) end delivery_rate,
    case when coalesce(os.total_orders,0)=0 then 0 else round((coalesce(os.failed_orders,0)+coalesce(os.duplicate_orders,0)+coalesce(os.review_orders,0))::numeric*100/os.total_orders,1) end risk_rate
  from public.riders r
  left join public.branches b on b.id=r.branch_id
  left join order_stats os on os.rider_id=r.id
  left join trip_stats ts on ts.rider_id=r.id
  left join action_stats a on a.rider_id=r.id
  where r.status='active'
),
active_rows as (
  select * from rows
  where total_orders>0 or trips>0 or rewards<>0 or penalties<>0
),
totals as (
  select jsonb_build_object(
    'orders',coalesce(sum(total_orders),0),
    'delivered',coalesce(sum(delivered_orders),0),
    'failed',coalesce(sum(failed_orders),0),
    'trips',coalesce(sum(trips),0),
    'rewards',coalesce(sum(rewards),0),
    'penalties',coalesce(sum(penalties),0)
  ) value from active_rows
)
select jsonb_build_object(
  'success',true,
  'from',p_from,
  'to',p_to,
  'totals',(select value from totals),
  'rows',coalesce((select jsonb_agg(to_jsonb(active_rows) order by total_orders desc,delivered_orders desc) from active_rows),'[]'::jsonb),
  'generated_at',now()
);
$function$;

CREATE OR REPLACE FUNCTION public.rider_performance_detail_fast(p_rider_id uuid, p_from date, p_to date, p_filter text DEFAULT 'all'::text, p_limit integer DEFAULT 100, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO 'public'
AS $function$
with rider_row as (
  select r.id,r.name,r.username,r.branch_id,coalesce(r.branch_name,b.name,b.display_name) branch_name,r.status,r.order_rate,r.trip_rate
  from public.riders r left join public.branches b on b.id=r.branch_id
  where r.id=p_rider_id
),
orders_scope as (
  select o.*, public.dawaa_order_decision_state_v2(o) as decision_state_v2,
    (lower(coalesce(o.status,''))='delivered' or o.delivered_at is not null) is_delivered,
    (lower(coalesce(o.status,'')) like '%fail%' or o.failed_at is not null or o.failed_reason is not null) is_failed,
    (coalesce(o.order_multiplier,case when o.is_multiplier_order then 1.5 else 1 end,1)>=1.5) is_multi,
    (coalesce(o.is_duplicate_invoice,false)) is_duplicate,
    (coalesce(o.needs_review,false) or lower(coalesce(o.review_status,'')) in ('pending','needs_review','registered')) is_review,
    (public.dawaa_order_decision_state_v2(o)<>'counted') is_uncounted,
    (coalesce(o.bconnect_match_status,'')='invoice_not_found' or lower(coalesce(o.final_count_status,'')) like '%not_found%' or lower(coalesce(o.reconciliation_status,'')) like '%not_found%') is_not_found
  from public.delivery_orders o
  where o.rider_id=p_rider_id and o.deleted_at is null
    and coalesce(o.work_date,o.delivery_date,(coalesce(o.registered_at,o.created_at) at time zone 'Africa/Cairo')::date) between p_from and p_to
),
trip_scope as (
  select t.*, public.dawaa_trip_decision_state_v2(t) as decision_state_v2 from public.internal_trips t
  where t.rider_id=p_rider_id and coalesce(t.work_date,t.trip_date) between p_from and p_to
),
attendance_summary as (
  select count(distinct work_date) filter(where check_in_at is not null or work_date is not null)::int attendance_days,
    round(coalesce(sum(case when total_minutes>0 then total_minutes when check_in_at is not null and check_out_at is not null then greatest(0,extract(epoch from (check_out_at-check_in_at))/60) else 0 end),0)/60.0,2) attendance_hours,
    coalesce(sum(coalesce(late_minutes,0)),0)::int late_minutes,
    coalesce(sum(coalesce(early_leave_minutes,0)),0)::int early_leave_minutes
  from public.attendance where rider_id=p_rider_id and work_date between p_from and p_to
),
action_summary as (
  select
    coalesce(sum(case when review_status='approved' and lower(coalesce(final_action_type,action_type,'')) in ('deduction','deduction_request') then coalesce(final_amount,requested_amount,0) else 0 end),0) deductions,
    coalesce(sum(case when review_status='approved' and lower(coalesce(final_action_type,action_type,'')) in ('reward','reward_request','bonus_request') then coalesce(final_amount,requested_amount,0) else 0 end),0) rewards,
    count(*) filter(where review_status='pending')::int pending_actions,
    count(*) filter(where review_status='approved')::int approved_actions
  from public.rider_shift_actions where rider_id=p_rider_id and incident_at::date between p_from and p_to
),
order_summary as (
  select
    count(*)::int total,
    count(*) filter(where not is_multi and not is_failed)::int one_orders,
    count(*) filter(where is_multi)::int multi_orders,
    count(*) filter(where is_review)::int review_orders,
    count(*) filter(where is_delivered)::int delivered,
    count(*) filter(where is_failed)::int failed,
    count(*) filter(where is_duplicate)::int duplicate,
    count(*) filter(where is_uncounted)::int uncounted,
    count(*) filter(where is_not_found)::int not_found,
    count(*) filter(where decision_state_v2='counted')::int counted,
    coalesce(sum(coalesce(invoice_amount,invoice_value,0)),0) revenue
  from orders_scope
),
trip_summary as (
  select count(*)::int total_trips,
    count(*) filter(where decision_state_v2='counted')::int approved_trips,
    count(*) filter(where decision_state_v2='pending')::int pending_trips
  from trip_scope
),
summary_json as (
  select to_jsonb(os)||to_jsonb(ts)||to_jsonb(a)||to_jsonb(ac)||jsonb_build_object(
    'net',coalesce(os.revenue,0)-coalesce(ac.deductions,0)+coalesce(ac.rewards,0),
    'risk_score',coalesce(os.failed,0)+coalesce(os.duplicate,0)+coalesce(os.not_found,0)+coalesce(os.uncounted,0)+coalesce(os.review_orders,0)
  ) value
  from order_summary os,trip_summary ts,attendance_summary a,action_summary ac
),
filtered_orders as (
  select * from orders_scope
  where coalesce(p_filter,'all')='all'
    or (p_filter='one' and not is_multi and not is_failed)
    or (p_filter in ('multi','multiplier') and is_multi)
    or (p_filter='review' and is_review)
    or (p_filter='delivered' and is_delivered)
    or (p_filter='failed' and is_failed)
    or (p_filter='duplicate' and is_duplicate)
    or (p_filter='uncounted' and is_uncounted)
),
page_orders as (
  select * from filtered_orders order by coalesce(delivery_date,work_date) desc,registered_at desc nulls last limit least(greatest(p_limit,1),200) offset greatest(p_offset,0)
),
page_trips as (
  select * from trip_scope order by coalesce(work_date,trip_date) desc,registered_at desc nulls last limit least(greatest(p_limit,1),200) offset greatest(p_offset,0)
)
select jsonb_build_object(
  'success',true,
  'rider',(select to_jsonb(rider_row) from rider_row),
  'summary',(select value from summary_json),
  'filter',p_filter,
  'total_filtered',case when p_filter='trips' then (select count(*) from trip_scope) else (select count(*) from filtered_orders) end,
  'rows',case when p_filter='trips' then coalesce((select jsonb_agg(to_jsonb(page_trips)) from page_trips),'[]'::jsonb) else coalesce((select jsonb_agg(to_jsonb(page_orders)) from page_orders),'[]'::jsonb) end,
  'limit',least(greatest(p_limit,1),200),
  'offset',greatest(p_offset,0)
);
$function$;

CREATE OR REPLACE FUNCTION public.admin_trips_fast(p_period_start date, p_period_end date, p_status text DEFAULT NULL::text, p_proof text DEFAULT NULL::text, p_trip_type text DEFAULT NULL::text, p_rider_id uuid DEFAULT NULL::uuid, p_search text DEFAULT NULL::text, p_limit integer DEFAULT 100, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO 'public'
AS $function$
with raw_base as (
  select
    t.id,t.rider_id,t.rider_name,t.branch_id,t.branch_name,t.trip_date,t.work_date,t.trip_type,
    t.from_label,t.to_label,t.reason,t.related_invoice_number,t.has_invoice_reference,
    t.proof_required,t.proof_image_url,t.proof_note,t.proof_captured_at,t.proof_uploaded_at,t.proof_source,
    t.proof_review_status,t.proof_exception_reason,t.proof_exception_status,t.status,t.review_status,
    t.needs_review,t.rejection_reason,t.approved_at,t.registered_at,t.created_at,t.trip_rate,t.trip_earning,
    t.is_countable,t.duplicate_of,t.trip_multiplier,t.notes,t.requester_name,t.requested_by_name,t.review_reason,t.updated_at,t.approved_by_name,t.proof_archive_status,t.proof_image_deleted_at,public.dawaa_trip_decision_state_v2(t) as decision_state_v2,
    lag(t.registered_at) over (partition by t.rider_id order by t.registered_at) as prev_trip_at,
    lead(t.registered_at) over (partition by t.rider_id order by t.registered_at) as next_trip_at
  from public.internal_trips t
  where coalesce(t.work_date,t.trip_date) between p_period_start and p_period_end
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
