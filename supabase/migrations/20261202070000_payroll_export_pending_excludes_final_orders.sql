-- The payroll export (delivery_payroll_activity_export_v2) counted an order as «pending» whenever it still carried
-- needs_review or a pending duplicate review, even after it had been closed: a failed order excluded for good
-- (final_count_status 'excluded_failed') or a duplicate invoice excluded as not found. 35 such orders in the
-- 26/10–25/11 cycle kept 10 riders' payroll «waiting for review» although nothing was left to decide.
--
-- An order whose final status is already an exclusion, or that failed / was cancelled / returned, is decided: it is no
-- longer pending. Counted and excluded totals are unchanged (those orders were never counted).

do $migration$
declare
  v_def text;
  v_old constant text := $o$count(*) filter(where coalesce(o.needs_review,false)=true or coalesce(o.final_count_status,'') like 'pending%' or lower(coalesce(o.duplicate_review_status,''))='pending')::int pending_orders,$o$;
  v_new constant text := $n$count(*) filter(where (coalesce(o.needs_review,false)=true or coalesce(o.final_count_status,'') like 'pending%' or lower(coalesce(o.duplicate_review_status,''))='pending')
      and coalesce(o.final_count_status,'') not like 'excluded%'
      and lower(coalesce(o.status,'')) not in ('failed','cancelled','canceled','returned'))::int pending_orders,$n$;
begin
  v_def := pg_get_functiondef('public.delivery_payroll_activity_export_v2(date,date)'::regprocedure);
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'payroll export migration: pending anchor not found exactly once';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$migration$;
