-- New registrations are not confirmed earnings; attendance is independent of matching.
CREATE OR REPLACE FUNCTION public.rider_create_order(p_token text, p_customer_id uuid DEFAULT NULL::uuid, p_customer_code text DEFAULT NULL::text, p_customer_name text DEFAULT NULL::text, p_customer_phone text DEFAULT NULL::text, p_customer_address text DEFAULT NULL::text, p_invoice_number text DEFAULT NULL::text, p_invoice_amount numeric DEFAULT 0, p_order_multiplier numeric DEFAULT 1, p_notes text DEFAULT NULL::text, p_is_duplicate_invoice boolean DEFAULT false, p_duplicate_reason text DEFAULT NULL::text, p_duplicate_note text DEFAULT NULL::text, p_preparing_doctor_name text DEFAULT NULL::text, p_original_order_id uuid DEFAULT NULL::uuid, p_gps_lat double precision DEFAULT NULL::double precision, p_gps_lng double precision DEFAULT NULL::double precision, p_gps_accuracy_m integer DEFAULT NULL::integer, p_receipt_image_path text DEFAULT NULL::text, p_receipt_image_url text DEFAULT NULL::text, p_receipt_ocr_json jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_session record;
  v_account record;
  v_rider record;
  v_att record;
  v_order_id uuid;
  v_duplicate_id uuid;
  v_today date := ((now() at time zone 'Africa/Cairo')::date);
  v_work_date date;
  v_missing_shift boolean := false;
  v_needs_review boolean := false;
  v_review_reason text := null;
  v_review_status text := 'pending';
begin
  if coalesce(trim(p_invoice_number),'') = '' then
    return jsonb_build_object('success', false, 'error', 'invoice_required', 'message', 'رقم الفاتورة مطلوب');
  end if;

  select * into v_session from public.rider_sessions
  where session_token = p_token
    and coalesce(revoked,false) = false
    and revoked_at is null
    and (expires_at is null or expires_at > now())
  limit 1;
  if not found then
    return jsonb_build_object('success', false, 'error', 'expired_session', 'message', 'انتهت الجلسة، سجل الدخول مرة أخرى');
  end if;

  update public.rider_sessions set last_seen = now() where id = v_session.id;

  select * into v_account from public.rider_accounts
  where id = v_session.account_id and status = 'active'
  limit 1;
  if not found then
    return jsonb_build_object('success', false, 'error', 'inactive_account', 'message', 'الحساب غير نشط');
  end if;

  select * into v_rider from public.riders
  where id = coalesce(v_session.rider_id, v_account.rider_id)
  limit 1;

  select * into v_att from public.delivery_attendance
  where rider_id = coalesce(v_session.rider_id, v_account.rider_id)
    and check_in_time is not null
    and check_out_time is null
  order by check_in_time desc nulls last, created_at desc
  limit 1;

  if found then
    v_work_date := coalesce(v_att.shift_date, v_today);
  else
    v_work_date := v_today;
    v_missing_shift := true;
  end if;

  select o.id into v_duplicate_id
  from public.delivery_orders o
  left join public.branches ob on ob.id=o.branch_id
  where public.normalize_delivery_reconciliation_invoice(coalesce(nullif(o.invoice_number,''),nullif(o.invoice_no,''))) =
        public.normalize_delivery_reconciliation_invoice(trim(p_invoice_number))
    and o.deleted_at is null
    and coalesce(o.delivery_date,o.work_date,(coalesce(o.registered_at,o.created_at,now()) at time zone 'Africa/Cairo')::date) between (v_today - 14) and v_today
    and (
      o.branch_id=coalesce(v_account.branch_id,v_rider.branch_id)
      or (
        o.branch_id is null
        and public.normalize_delivery_reconciliation_branch(coalesce(nullif(o.branch_name,''),nullif(o.branch,''),ob.name)) =
            public.normalize_delivery_reconciliation_branch(coalesce(nullif(v_rider.branch_name,''),
              (select b.name from public.branches b where b.id=coalesce(v_account.branch_id,v_rider.branch_id) limit 1)))
      )
    )
  order by o.registered_at asc
  limit 1;

  if v_duplicate_id is not null then
    if p_is_duplicate_invoice is not true
      or coalesce(trim(p_duplicate_reason),'') = ''
       then
      return jsonb_build_object(
        'success', false,
        'error', 'DUPLICATE_REASON_REQUIRED',
        'message', 'رقم الفاتورة مكرر. يجب كتابة سبب التكرار وملاحظة واضحة من 5 حروف على الأقل قبل الحفظ.'
      );
    end if;
    v_needs_review := true;
    v_review_reason := 'duplicate_invoice';
    v_review_status := 'pending';
  elsif v_missing_shift then
    v_needs_review := true;
    v_review_reason := 'missing_shift';
    v_review_status := 'missing_shift';
  elsif p_gps_accuracy_m is not null and p_gps_accuracy_m > 100 then
    v_needs_review := true;
    v_review_reason := 'gps_accuracy_weak';
  elsif coalesce(p_order_multiplier, 1) >= 1.5 then
    v_needs_review := true;
    v_review_reason := 'multiplier_order';
  end if;

  insert into public.delivery_orders(
    rider_id, rider_name, branch_id, customer_id,
    delivery_date, work_date, attendance_id,
    invoice_number, invoice_no, invoice_amount, invoice_value,
    customer_code, customer_name, customer_phone, customer_address,
    customer_code_snapshot, customer_name_snapshot, customer_phone_snapshot, customer_address_snapshot,
    status, registered_at, prepared_at, ready_at, dispatched_at, dispatch_status,
    dispatch_by, dispatch_by_name, picked_up_at, picked_up_by, picked_up_by_name,
    notes, source, created_source,
    is_duplicate_invoice, duplicate_reason, duplicate_note, preparing_doctor_name, original_order_id, duplicate_review_status,
    needs_review, review_reason, review_status, approval_status,
    order_multiplier, is_multiplier_order, order_rate, order_earning,
    bconnect_match_status, reconciliation_status, is_countable, final_count_status,
    gps_lat, gps_lng, gps_accuracy_m,
    receipt_image_path, receipt_image_url, receipt_ocr_json, receipt_review_status,
    security_flags, updated_at
  ) values (
    coalesce(v_session.rider_id, v_account.rider_id),
    coalesce(v_rider.name, v_account.display_name, v_account.username),
    coalesce(v_account.branch_id, v_rider.branch_id),
    p_customer_id,
    v_today, v_work_date, case when v_missing_shift then null else v_att.id end,
    trim(p_invoice_number), trim(p_invoice_number), coalesce(p_invoice_amount, 0), coalesce(p_invoice_amount, 0),
    p_customer_code, coalesce(nullif(p_customer_name, ''), 'عميل غير مسجل'), p_customer_phone, p_customer_address,
    p_customer_code, coalesce(nullif(p_customer_name, ''), 'عميل غير مسجل'), p_customer_phone, p_customer_address,
    'registered', now(), now(), now(), now(), 'dispatched',
    coalesce(v_session.rider_id, v_account.rider_id),
    coalesce(v_rider.name, v_account.display_name),
    now(),
    coalesce(v_session.rider_id, v_account.rider_id),
    coalesce(v_rider.name, v_account.display_name),
    p_notes, 'rider_app', 'secure_rpc_duplicate_invoice_v1',
    v_duplicate_id is not null,
    case when v_duplicate_id is not null then coalesce(nullif(trim(p_duplicate_reason),''), null) else null end,
    case when v_duplicate_id is not null then coalesce(nullif(trim(p_duplicate_note),''), null) else null end,
    case when v_duplicate_id is not null then coalesce(nullif(trim(p_preparing_doctor_name),''), null) else null end,
    case when v_duplicate_id is not null then coalesce(p_original_order_id, v_duplicate_id) else null end,
    case when v_duplicate_id is not null then 'pending' else 'not_required' end,
    v_needs_review,
    v_review_reason,
    v_review_status,
    'pending',
    coalesce(p_order_multiplier, 1),
    coalesce(p_order_multiplier, 1) >= 1.5,
    0, 0,
    'pending', 'pending_reconciliation', false, 'pending_reconciliation',
    p_gps_lat, p_gps_lng, p_gps_accuracy_m,
    p_receipt_image_path, p_receipt_image_url, p_receipt_ocr_json,
    case when coalesce(p_receipt_image_path, '') <> '' then 'pending_admin_review' else 'not_uploaded' end,
    jsonb_build_object(
      'created_via', 'secure_rpc_duplicate_invoice_v1',
      'missing_shift', v_missing_shift,
      'attendance_id', case when v_missing_shift then null else v_att.id end,
      'session_id', v_session.id
    ),
    now()
  ) returning id into v_order_id;

  return jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'attendance_id', case when v_missing_shift then null else v_att.id end,
    'work_date', v_work_date,
    'is_duplicate', v_duplicate_id is not null,
    'needs_review', v_needs_review,
    'review_reason', v_review_reason,
    'message', case when v_missing_shift then 'تم تسجيل الأوردر، وسيتم مراجعته إداريًا لأن الشيفت غير ظاهر.' else 'تم تسجيل الأوردر بنجاح' end
  );
end;
$function$;
CREATE OR REPLACE FUNCTION public.dawaa_guard_pending_order_count_v2()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, public AS $guard$
BEGIN
  IF lower(coalesce(NEW.final_count_status,'')) LIKE 'pending%'
     OR lower(coalesce(NEW.final_count_status,'')) LIKE 'excluded%'
     OR lower(coalesce(NEW.final_count_status,'')) IN ('rejected','deleted_not_counted') THEN
    NEW.is_countable := false;
  END IF;
  RETURN NEW;
END;
$guard$;
DROP TRIGGER IF EXISTS zz_dawaa_guard_pending_order_count_v2 ON public.delivery_orders;
CREATE TRIGGER zz_dawaa_guard_pending_order_count_v2
BEFORE INSERT OR UPDATE OF is_countable, final_count_status ON public.delivery_orders
FOR EACH ROW EXECUTE FUNCTION public.dawaa_guard_pending_order_count_v2();

-- Only an explicit transition to approved may release a trip's credit.
CREATE OR REPLACE FUNCTION public.dawaa_guard_trip_count_v2()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, public AS $guard$
BEGIN
  IF lower(coalesce(NEW.status,'')) LIKE 'pending%'
     OR lower(coalesce(NEW.status,'')) IN ('rejected','declined','cancelled','canceled')
     OR NEW.duplicate_of IS NOT NULL THEN
    NEW.is_countable := false;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'approved'
       AND NEW.review_status = 'approved' AND NOT coalesce(NEW.needs_review,false) THEN
      NEW.is_countable := true;
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
DROP TRIGGER IF EXISTS zz_dawaa_guard_trip_count_v2 ON public.internal_trips;
CREATE TRIGGER zz_dawaa_guard_trip_count_v2
BEFORE INSERT OR UPDATE OF status, review_status, is_countable, duplicate_of, needs_review ON public.internal_trips
FOR EACH ROW EXECUTE FUNCTION public.dawaa_guard_trip_count_v2();

-- Repair only unambiguously pending/excluded flags in the current open cycle.
-- Never alter match evidence, human approval, rejection or the original amount.
UPDATE public.delivery_orders SET is_countable=false
WHERE coalesce(work_date,delivery_date,(coalesce(registered_at,created_at) AT TIME ZONE 'Africa/Cairo')::date)
  BETWEEN DATE '2026-11-26' AND DATE '2026-12-25'
  AND deleted_at IS NULL AND is_countable IS TRUE
  AND final_count_status LIKE 'pending%';
UPDATE public.internal_trips SET is_countable=false
WHERE coalesce(work_date,trip_date) BETWEEN DATE '2026-11-26' AND DATE '2026-12-25'
  AND is_countable IS TRUE
  AND (status LIKE 'pending%' OR status IN ('rejected','declined','cancelled','canceled') OR duplicate_of IS NOT NULL);
