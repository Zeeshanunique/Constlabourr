-- ============================================================================
-- ConstLabour Super Admin Dashboard - Isolated Database Extensions
-- Migration: 002_admin_tables.sql
-- Purpose:
--   1. Dedicated `admin_users` table (separates Super Admin from mobile `profiles`)
--   2. Immutable `admin_audit_logs` table (tracks all privileged operations)
--   3. Service-role-only database-level aggregation RPCs (scalable to large datasets)
--   4. Service-role-only session invalidation RPC for password resets
-- Note: Does NOT modify any existing mobile tables or existing RLS policies.
-- ============================================================================

-- 1. SUPER ADMIN AUTHORIZATION TABLE
CREATE TABLE IF NOT EXISTS public.admin_users (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL DEFAULT 'super_admin' CHECK (role = 'super_admin'),
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access to admin_users" ON public.admin_users;
CREATE POLICY "Service role full access to admin_users"
  ON public.admin_users FOR ALL
  USING (((SELECT auth.jwt()) ->> 'role') = 'service_role')
  WITH CHECK (((SELECT auth.jwt()) ->> 'role') = 'service_role');

-- Seed official@constlabour.com if already present in auth.users
INSERT INTO public.admin_users (id, email, role, is_active)
SELECT id, lower(email), 'super_admin', true
FROM auth.users
WHERE lower(email) = 'official@constlabour.com'
ON CONFLICT (id) DO UPDATE
SET email = EXCLUDED.email, role = 'super_admin', is_active = true, updated_at = NOW();

-- 2. IMMUTABLE ADMIN AUDIT LOGS TABLE
CREATE TABLE IF NOT EXISTS public.admin_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  admin_email TEXT NOT NULL,
  target_user_id UUID,
  target_resource TEXT NOT NULL,
  action_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'failure')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created_at ON public.admin_audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_admin_id ON public.admin_audit_logs(admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_target_user_id ON public.admin_audit_logs(target_user_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_action_type ON public.admin_audit_logs(action_type);

ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access to admin_audit_logs" ON public.admin_audit_logs;
CREATE POLICY "Service role full access to admin_audit_logs"
  ON public.admin_audit_logs FOR ALL
  USING (((SELECT auth.jwt()) ->> 'role') = 'service_role')
  WITH CHECK (((SELECT auth.jwt()) ->> 'role') = 'service_role');

-- Enforce append-only immutability on admin_audit_logs at the database level
CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_logs is immutable: % is not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_audit_log_mutation ON public.admin_audit_logs;
CREATE TRIGGER trg_prevent_audit_log_mutation
  BEFORE UPDATE OR DELETE ON public.admin_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- Additional analytics indexes (existing indexes on contractor_id, site_id, date, role already exist)
CREATE INDEX IF NOT EXISTS idx_profiles_created_at ON public.profiles(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sites_created_at ON public.sites(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attendance_created_at ON public.attendance(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payroll_created_at ON public.payroll(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_advances_created_at ON public.advances(created_at DESC);

-- 3. OVERVIEW STATISTICS AGGREGATION RPC
CREATE OR REPLACE FUNCTION public.admin_get_overview_stats(
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today_ist DATE := (NOW() AT TIME ZONE 'Asia/Kolkata')::DATE;
  v_month_start DATE := date_trunc('month', (NOW() AT TIME ZONE 'Asia/Kolkata'))::DATE;
  v_range_start DATE := COALESCE(p_start_date, v_month_start);
  v_range_end DATE := COALESCE(p_end_date, v_today_ist);

  v_total_users BIGINT;
  v_total_contractors BIGINT;
  v_total_foremen BIGINT;
  v_total_labourers BIGINT;
  v_active_users BIGINT;
  v_inactive_users BIGINT;
  v_new_users_month BIGINT;

  v_total_sites BIGINT;
  v_active_sites BIGINT;
  v_new_sites_month BIGINT;

  v_total_attendance BIGINT;
  v_today_present BIGINT;
  v_today_half_day BIGINT;
  v_today_absent BIGINT;
  v_today_attendance_pct NUMERIC;

  v_monthly_present BIGINT;
  v_monthly_half_day BIGINT;
  v_monthly_absent BIGINT;
  v_monthly_total_att BIGINT;
  v_monthly_attendance_pct NUMERIC;
  v_monthly_wage_amount NUMERIC;

  v_total_payroll BIGINT;
  v_paid_payroll BIGINT;
  v_pending_payroll BIGINT;
  v_payroll_gross_total NUMERIC;

  v_pending_advances_amt NUMERIC;
  v_deducted_advances_amt NUMERIC;
BEGIN
  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE role = 'contractor'),
    COUNT(*) FILTER (WHERE role = 'foreman'),
    COUNT(*) FILTER (WHERE role = 'labour'),
    COUNT(*) FILTER (WHERE COALESCE(status, 'active') = 'active'),
    COUNT(*) FILTER (WHERE COALESCE(status, 'active') <> 'active'),
    COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::DATE >= v_month_start)
  INTO
    v_total_users, v_total_contractors, v_total_foremen, v_total_labourers,
    v_active_users, v_inactive_users, v_new_users_month
  FROM public.profiles;

  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE COALESCE(status, 'active') = 'active'),
    COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::DATE >= v_month_start)
  INTO v_total_sites, v_active_sites, v_new_sites_month
  FROM public.sites;

  SELECT COUNT(*) INTO v_total_attendance FROM public.attendance;

  SELECT
    COUNT(*) FILTER (WHERE status = 'present'),
    COUNT(*) FILTER (WHERE status = 'half-day'),
    COUNT(*) FILTER (WHERE status = 'absent')
  INTO v_today_present, v_today_half_day, v_today_absent
  FROM public.attendance
  WHERE date = v_today_ist;

  IF v_total_labourers > 0 THEN
    v_today_attendance_pct := ROUND(((v_today_present + (v_today_half_day * 0.5)) / v_total_labourers::NUMERIC) * 100, 1);
  ELSE
    v_today_attendance_pct := 0;
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE status = 'present'),
    COUNT(*) FILTER (WHERE status = 'half-day'),
    COUNT(*) FILTER (WHERE status = 'absent'),
    COUNT(*),
    COALESCE(SUM(total_payment), 0)
  INTO v_monthly_present, v_monthly_half_day, v_monthly_absent, v_monthly_total_att, v_monthly_wage_amount
  FROM public.attendance
  WHERE date >= v_range_start AND date <= v_range_end;

  IF v_monthly_total_att > 0 THEN
    v_monthly_attendance_pct := ROUND(((v_monthly_present + (v_monthly_half_day * 0.5)) / v_monthly_total_att::NUMERIC) * 100, 1);
  ELSE
    v_monthly_attendance_pct := 0;
  END IF;

  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE status = 'paid'),
    COUNT(*) FILTER (WHERE status = 'pending'),
    COALESCE(SUM(total_gross), 0)
  INTO v_total_payroll, v_paid_payroll, v_pending_payroll, v_payroll_gross_total
  FROM public.payroll;

  SELECT
    COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0),
    COALESCE(SUM(amount) FILTER (WHERE status = 'deducted'), 0)
  INTO v_pending_advances_amt, v_deducted_advances_amt
  FROM public.advances;

  RETURN jsonb_build_object(
    'today_ist', v_today_ist,
    'range_start', v_range_start,
    'range_end', v_range_end,
    'total_users', v_total_users,
    'total_contractors', v_total_contractors,
    'total_foremen', v_total_foremen,
    'total_labourers', v_total_labourers,
    'active_users', v_active_users,
    'inactive_users', v_inactive_users,
    'new_users_this_month', v_new_users_month,
    'total_sites', v_total_sites,
    'active_sites', v_active_sites,
    'new_sites_this_month', v_new_sites_month,
    'total_attendance_records', v_total_attendance,
    'today_present_labourers', v_today_present,
    'today_half_day_labourers', v_today_half_day,
    'today_absent_labourers', v_today_absent,
    'today_attendance_percentage', v_today_attendance_pct,
    'monthly_attendance_percentage', v_monthly_attendance_pct,
    'monthly_wage_amount', ROUND(v_monthly_wage_amount, 2),
    'total_payroll_records', v_total_payroll,
    'paid_payroll_records', v_paid_payroll,
    'pending_payroll_records', v_pending_payroll,
    'payroll_table_gross_total', ROUND(v_payroll_gross_total, 2),
    'pending_advances_amount', ROUND(v_pending_advances_amt, 2),
    'deducted_advances_amount', ROUND(v_deducted_advances_amt, 2)
  );
END;
$$;

-- 4. TIME-SERIES ANALYTICS RPC
CREATE OR REPLACE FUNCTION public.admin_get_analytics_timeseries(
  p_start_date DATE,
  p_end_date DATE,
  p_granularity TEXT DEFAULT 'day'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trunc TEXT := CASE WHEN p_granularity IN ('day', 'week', 'month') THEN p_granularity ELSE 'day' END;
  v_user_growth JSONB;
  v_site_growth JSONB;
  v_attendance_trends JSONB;
  v_payroll_trends JSONB;
  v_skill_dist JSONB;
BEGIN
  SELECT COALESCE(jsonb_agg(row_to_json(t) ORDER BY t.period), '[]'::jsonb)
  INTO v_user_growth
  FROM (
    SELECT
      to_char(date_trunc(v_trunc, (created_at AT TIME ZONE 'Asia/Kolkata')::DATE), 'YYYY-MM-DD') AS period,
      COUNT(*) FILTER (WHERE role = 'contractor') AS contractors,
      COUNT(*) FILTER (WHERE role = 'foreman') AS foremen,
      COUNT(*) FILTER (WHERE role = 'labour') AS labourers,
      COUNT(*) AS total
    FROM public.profiles
    WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::DATE BETWEEN p_start_date AND p_end_date
    GROUP BY 1
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(t) ORDER BY t.period), '[]'::jsonb)
  INTO v_site_growth
  FROM (
    SELECT
      to_char(date_trunc(v_trunc, (created_at AT TIME ZONE 'Asia/Kolkata')::DATE), 'YYYY-MM-DD') AS period,
      COUNT(*) AS sites
    FROM public.sites
    WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::DATE BETWEEN p_start_date AND p_end_date
    GROUP BY 1
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(t) ORDER BY t.period), '[]'::jsonb)
  INTO v_attendance_trends
  FROM (
    SELECT
      to_char(date_trunc(v_trunc, date), 'YYYY-MM-DD') AS period,
      COUNT(*) FILTER (WHERE status = 'present') AS present,
      COUNT(*) FILTER (WHERE status = 'half-day') AS half_day,
      COUNT(*) FILTER (WHERE status = 'absent') AS absent,
      COUNT(*) AS total,
      ROUND(COALESCE(SUM(overtime_hours), 0), 2) AS overtime_hours,
      ROUND(COALESCE(SUM(total_payment), 0), 2) AS total_wages,
      CASE WHEN COUNT(*) > 0 THEN
        ROUND(((COUNT(*) FILTER (WHERE status = 'present') + COUNT(*) FILTER (WHERE status = 'half-day') * 0.5) / COUNT(*)::NUMERIC) * 100, 1)
      ELSE 0 END AS attendance_pct
    FROM public.attendance
    WHERE date BETWEEN p_start_date AND p_end_date
    GROUP BY 1
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(t) ORDER BY t.period), '[]'::jsonb)
  INTO v_payroll_trends
  FROM (
    WITH att_agg AS (
      SELECT
        to_char(date_trunc(v_trunc, date), 'YYYY-MM-DD') AS period,
        ROUND(COALESCE(SUM(daily_payment), 0), 2) AS base_wages,
        ROUND(COALESCE(SUM(overtime_payment), 0), 2) AS overtime_wages,
        ROUND(COALESCE(SUM(total_payment), 0), 2) AS attendance_wages
      FROM public.attendance
      WHERE date BETWEEN p_start_date AND p_end_date
      GROUP BY 1
    ),
    pay_agg AS (
      SELECT
        to_char(date_trunc(v_trunc, start_date), 'YYYY-MM-DD') AS period,
        COUNT(*) AS payroll_count,
        ROUND(COALESCE(SUM(total_gross), 0), 2) AS payroll_gross
      FROM public.payroll
      WHERE start_date BETWEEN p_start_date AND p_end_date
      GROUP BY 1
    ),
    adv_agg AS (
      SELECT
        to_char(date_trunc(v_trunc, date), 'YYYY-MM-DD') AS period,
        ROUND(COALESCE(SUM(amount), 0), 2) AS advances_given
      FROM public.advances
      WHERE date BETWEEN p_start_date AND p_end_date
      GROUP BY 1
    ),
    periods AS (
      SELECT period FROM att_agg UNION SELECT period FROM pay_agg UNION SELECT period FROM adv_agg
    )
    SELECT
      p.period,
      COALESCE(a.base_wages, 0) AS base_wages,
      COALESCE(a.overtime_wages, 0) AS overtime_wages,
      COALESCE(a.attendance_wages, 0) AS attendance_wages,
      COALESCE(py.payroll_count, 0) AS payroll_count,
      COALESCE(py.payroll_gross, 0) AS payroll_gross,
      COALESCE(ad.advances_given, 0) AS advances_given
    FROM periods p
    LEFT JOIN att_agg a ON a.period = p.period
    LEFT JOIN pay_agg py ON py.period = p.period
    LEFT JOIN adv_agg ad ON ad.period = p.period
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_skill_dist
  FROM (
    SELECT
      COALESCE(NULLIF(trim(skill_level), ''), 'unskilled') AS skill_level,
      COUNT(*) AS count
    FROM public.profiles
    WHERE role = 'labour'
    GROUP BY 1
    ORDER BY count DESC
  ) t;

  RETURN jsonb_build_object(
    'granularity', v_trunc,
    'user_growth', v_user_growth,
    'site_growth', v_site_growth,
    'attendance_trends', v_attendance_trends,
    'payroll_trends', v_payroll_trends,
    'skill_distribution', v_skill_dist
  );
END;
$$;

-- 5. ATTENDANCE ANALYTICS AGGREGATION RPC
CREATE OR REPLACE FUNCTION public.admin_get_attendance_analytics(
  p_start_date DATE,
  p_end_date DATE,
  p_contractor_id UUID DEFAULT NULL,
  p_site_id UUID DEFAULT NULL,
  p_foreman_id UUID DEFAULT NULL,
  p_worker_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_summary JSONB;
  v_by_site JSONB;
  v_by_contractor JSONB;
  v_daily JSONB;
BEGIN
  WITH filtered_att AS (
    SELECT
      a.*,
      s.name AS site_name,
      s.contractor_id AS site_contractor_id,
      s.foreman_id AS site_foreman_id,
      w.contractor_id AS worker_contractor_id
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_worker_id IS NULL OR a.worker_id = p_worker_id)
      AND (p_foreman_id IS NULL OR s.foreman_id = p_foreman_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
  )
  SELECT jsonb_build_object(
    'total_records', COUNT(*),
    'present_count', COUNT(*) FILTER (WHERE status = 'present'),
    'half_day_count', COUNT(*) FILTER (WHERE status = 'half-day'),
    'absent_count', COUNT(*) FILTER (WHERE status = 'absent'),
    'day_shift_count', COUNT(*) FILTER (WHERE lower(shift) NOT LIKE '%night%'),
    'night_shift_count', COUNT(*) FILTER (WHERE lower(shift) LIKE '%night%'),
    'total_overtime_hours', ROUND(COALESCE(SUM(overtime_hours), 0), 2),
    'total_daily_payment', ROUND(COALESCE(SUM(daily_payment), 0), 2),
    'total_overtime_payment', ROUND(COALESCE(SUM(overtime_payment), 0), 2),
    'total_wage_amount', ROUND(COALESCE(SUM(total_payment), 0), 2),
    'attendance_percentage', CASE WHEN COUNT(*) > 0 THEN
      ROUND(((COUNT(*) FILTER (WHERE status = 'present') + COUNT(*) FILTER (WHERE status = 'half-day') * 0.5) / COUNT(*)::NUMERIC) * 100, 1)
    ELSE 0 END
  )
  INTO v_summary
  FROM filtered_att;

  WITH filtered_att AS (
    SELECT
      a.*,
      s.name AS site_name
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_worker_id IS NULL OR a.worker_id = p_worker_id)
      AND (p_foreman_id IS NULL OR s.foreman_id = p_foreman_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
  )
  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_by_site
  FROM (
    SELECT
      site_id,
      COALESCE(MAX(site_name), 'Unassigned Site') AS site_name,
      COUNT(*) AS total_records,
      COUNT(*) FILTER (WHERE status = 'present') AS present_count,
      COUNT(*) FILTER (WHERE status = 'half-day') AS half_day_count,
      COUNT(*) FILTER (WHERE status = 'absent') AS absent_count,
      ROUND(COALESCE(SUM(overtime_hours), 0), 2) AS overtime_hours,
      ROUND(COALESCE(SUM(total_payment), 0), 2) AS total_wages,
      CASE WHEN COUNT(*) > 0 THEN
        ROUND(((COUNT(*) FILTER (WHERE status = 'present') + COUNT(*) FILTER (WHERE status = 'half-day') * 0.5) / COUNT(*)::NUMERIC) * 100, 1)
      ELSE 0 END AS attendance_pct
    FROM filtered_att
    GROUP BY site_id
    ORDER BY total_records DESC
  ) t;

  WITH filtered_att AS (
    SELECT
      a.*,
      COALESCE(s.contractor_id, w.contractor_id) AS eff_contractor_id
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_worker_id IS NULL OR a.worker_id = p_worker_id)
      AND (p_foreman_id IS NULL OR s.foreman_id = p_foreman_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
  )
  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_by_contractor
  FROM (
    SELECT
      fa.eff_contractor_id AS contractor_id,
      COALESCE(c.name, 'Unassigned Contractor') AS contractor_name,
      COUNT(*) AS total_records,
      COUNT(*) FILTER (WHERE fa.status = 'present') AS present_count,
      COUNT(*) FILTER (WHERE fa.status = 'half-day') AS half_day_count,
      COUNT(*) FILTER (WHERE fa.status = 'absent') AS absent_count,
      ROUND(COALESCE(SUM(fa.total_payment), 0), 2) AS total_wages,
      CASE WHEN COUNT(*) > 0 THEN
        ROUND(((COUNT(*) FILTER (WHERE fa.status = 'present') + COUNT(*) FILTER (WHERE fa.status = 'half-day') * 0.5) / COUNT(*)::NUMERIC) * 100, 1)
      ELSE 0 END AS attendance_pct
    FROM filtered_att fa
    LEFT JOIN public.profiles c ON c.id = fa.eff_contractor_id
    GROUP BY fa.eff_contractor_id, c.name
    ORDER BY total_records DESC
  ) t;

  WITH filtered_att AS (
    SELECT a.*
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_worker_id IS NULL OR a.worker_id = p_worker_id)
      AND (p_foreman_id IS NULL OR s.foreman_id = p_foreman_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
  )
  SELECT COALESCE(jsonb_agg(row_to_json(t) ORDER BY t.date), '[]'::jsonb)
  INTO v_daily
  FROM (
    SELECT
      date,
      COUNT(*) FILTER (WHERE status = 'present') AS present,
      COUNT(*) FILTER (WHERE status = 'half-day') AS half_day,
      COUNT(*) FILTER (WHERE status = 'absent') AS absent,
      COUNT(*) AS total,
      CASE WHEN COUNT(*) > 0 THEN
        ROUND(((COUNT(*) FILTER (WHERE status = 'present') + COUNT(*) FILTER (WHERE status = 'half-day') * 0.5) / COUNT(*)::NUMERIC) * 100, 1)
      ELSE 0 END AS attendance_pct
    FROM filtered_att
    GROUP BY date
  ) t;

  RETURN jsonb_build_object(
    'summary', v_summary,
    'by_site', v_by_site,
    'by_contractor', v_by_contractor,
    'daily', v_daily
  );
END;
$$;

-- 6. PAYROLL & WAGE ANALYTICS RPC (Includes Labourer-wise aggregated ledger)
CREATE OR REPLACE FUNCTION public.admin_get_payroll_analytics(
  p_start_date DATE,
  p_end_date DATE,
  p_contractor_id UUID DEFAULT NULL,
  p_site_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_summary JSONB;
  v_by_contractor JSONB;
  v_by_site JSONB;
  v_by_worker JSONB;
  v_monthly_trends JSONB;
  v_status_dist JSONB;
BEGIN
  WITH att_scope AS (
    SELECT
      a.*,
      COALESCE(s.contractor_id, w.contractor_id) AS eff_contractor_id,
      s.name AS site_name
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
  ),
  pay_scope AS (
    SELECT *
    FROM public.payroll p
    WHERE p.start_date <= p_end_date AND p.end_date >= p_start_date
      AND (p_site_id IS NULL OR p.site_id = p_site_id)
      AND (p_contractor_id IS NULL OR p.created_by = p_contractor_id)
  ),
  adv_scope AS (
    SELECT
      ad.*,
      w.contractor_id AS worker_contractor_id,
      w.site_id AS worker_site_id
    FROM public.advances ad
    LEFT JOIN public.profiles w ON w.id = ad.worker_id
    WHERE ad.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR w.site_id = p_site_id)
      AND (p_contractor_id IS NULL OR COALESCE(w.contractor_id, ad.given_by) = p_contractor_id)
  ),
  pmt_scope AS (
    SELECT pm.*
    FROM public.payments pm
    LEFT JOIN public.profiles w ON w.id = pm.worker_id
    WHERE pm.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR w.site_id = p_site_id)
      AND (p_contractor_id IS NULL OR COALESCE(w.contractor_id, pm.created_by) = p_contractor_id)
  )
  SELECT jsonb_build_object(
    'attendance_base_wages', ROUND(COALESCE((SELECT SUM(daily_payment) FROM att_scope), 0), 2),
    'attendance_overtime_pay', ROUND(COALESCE((SELECT SUM(overtime_payment) FROM att_scope), 0), 2),
    'attendance_total_wages', ROUND(COALESCE((SELECT SUM(total_payment) FROM att_scope), 0), 2),
    'payroll_records_count', (SELECT COUNT(*) FROM pay_scope),
    'payroll_paid_count', (SELECT COUNT(*) FROM pay_scope WHERE status = 'paid'),
    'payroll_pending_count', (SELECT COUNT(*) FROM pay_scope WHERE status = 'pending'),
    'payroll_total_gross', ROUND(COALESCE((SELECT SUM(total_gross) FROM pay_scope), 0), 2),
    'payroll_total_net', ROUND(COALESCE((SELECT SUM(total_net) FROM pay_scope), 0), 2),
    'advances_total_count', (SELECT COUNT(*) FROM adv_scope),
    'advances_pending_amt', ROUND(COALESCE((SELECT SUM(amount) FROM adv_scope WHERE status = 'pending'), 0), 2),
    'advances_deducted_amt', ROUND(COALESCE((SELECT SUM(amount) FROM adv_scope WHERE status = 'deducted'), 0), 2),
    'payments_count', (SELECT COUNT(*) FROM pmt_scope),
    'payments_total_amt', ROUND(COALESCE((SELECT SUM(amount) FROM pmt_scope), 0), 2)
  ) INTO v_summary;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_by_contractor
  FROM (
    SELECT
      COALESCE(s.contractor_id, w.contractor_id) AS contractor_id,
      COALESCE(c.name, 'Unassigned Contractor') AS contractor_name,
      COUNT(DISTINCT a.worker_id) AS workers_count,
      ROUND(COALESCE(SUM(a.daily_payment), 0), 2) AS base_wages,
      ROUND(COALESCE(SUM(a.overtime_payment), 0), 2) AS overtime_pay,
      ROUND(COALESCE(SUM(a.total_payment), 0), 2) AS total_wages
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    LEFT JOIN public.profiles c ON c.id = COALESCE(s.contractor_id, w.contractor_id)
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
    GROUP BY 1, 2
    ORDER BY total_wages DESC
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_by_site
  FROM (
    SELECT
      a.site_id,
      COALESCE(s.name, 'Unassigned Site') AS site_name,
      COUNT(DISTINCT a.worker_id) AS workers_count,
      ROUND(COALESCE(SUM(a.daily_payment), 0), 2) AS base_wages,
      ROUND(COALESCE(SUM(a.overtime_payment), 0), 2) AS overtime_pay,
      ROUND(COALESCE(SUM(a.total_payment), 0), 2) AS total_wages
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
    GROUP BY 1, 2
    ORDER BY total_wages DESC
  ) t;

  -- Labourer-wise aggregated payroll history (with mess charge & pending advances per mobile PayrollTab logic)
  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_by_worker
  FROM (
    WITH worker_att AS (
      SELECT
        a.worker_id,
        MAX(COALESCE(w.name, a.worker_name, 'Unknown')) AS worker_name,
        MAX(w.phone) AS worker_phone,
        COALESCE(MAX(s.name), 'Unassigned') AS site_name,
        MAX(COALESCE(w.mess_charge, 0)) AS mess_per_day,
        COUNT(*) FILTER (WHERE a.status = 'present') AS present_days,
        COUNT(*) FILTER (WHERE a.status = 'half-day') AS half_days,
        COUNT(*) FILTER (WHERE a.status = 'absent') AS absent_days,
        COUNT(DISTINCT a.date) FILTER (WHERE a.status IN ('present', 'half-day', 'absent')) AS mess_days,
        ROUND(COALESCE(SUM(a.overtime_hours), 0), 2) AS overtime_hours,
        ROUND(COALESCE(SUM(a.daily_payment), 0), 2) AS base_wages,
        ROUND(COALESCE(SUM(a.overtime_payment), 0), 2) AS overtime_pay,
        ROUND(COALESCE(SUM(a.total_payment), 0), 2) AS gross_wages
      FROM public.attendance a
      LEFT JOIN public.profiles w ON w.id = a.worker_id
      LEFT JOIN public.sites s ON s.id = COALESCE(a.site_id, w.site_id)
      WHERE a.date BETWEEN p_start_date AND p_end_date
        AND (p_site_id IS NULL OR a.site_id = p_site_id)
        AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
      GROUP BY a.worker_id
    ),
    worker_adv AS (
      SELECT
        worker_id,
        ROUND(COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0), 2) AS pending_advances,
        ROUND(COALESCE(SUM(amount) FILTER (WHERE status = 'deducted'), 0), 2) AS deducted_advances
      FROM public.advances
      WHERE date <= p_end_date
      GROUP BY worker_id
    )
    SELECT
      wa.worker_id,
      wa.worker_name,
      wa.worker_phone,
      wa.site_name,
      wa.present_days,
      wa.half_days,
      wa.absent_days,
      wa.overtime_hours,
      wa.base_wages,
      wa.overtime_pay,
      wa.gross_wages,
      ROUND(wa.mess_days * wa.mess_per_day, 2) AS mess_deduction,
      COALESCE(adv.pending_advances, 0) AS pending_advances,
      COALESCE(adv.deducted_advances, 0) AS deducted_advances,
      GREATEST(0, ROUND(wa.gross_wages - (wa.mess_days * wa.mess_per_day) - COALESCE(adv.pending_advances, 0), 2)) AS estimated_net_payable
    FROM worker_att wa
    LEFT JOIN worker_adv adv ON adv.worker_id = wa.worker_id
    ORDER BY wa.gross_wages DESC
    LIMIT 100
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(t) ORDER BY t.month), '[]'::jsonb)
  INTO v_monthly_trends
  FROM (
    SELECT
      to_char(date_trunc('month', a.date), 'YYYY-MM') AS month,
      ROUND(COALESCE(SUM(a.daily_payment), 0), 2) AS base_wages,
      ROUND(COALESCE(SUM(a.overtime_payment), 0), 2) AS overtime_pay,
      ROUND(COALESCE(SUM(a.total_payment), 0), 2) AS total_wages,
      COUNT(*) AS attendance_entries
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE a.date BETWEEN p_start_date AND p_end_date
      AND (p_site_id IS NULL OR a.site_id = p_site_id)
      AND (p_contractor_id IS NULL OR COALESCE(s.contractor_id, w.contractor_id) = p_contractor_id)
    GROUP BY 1
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_status_dist
  FROM (
    SELECT status, COUNT(*) AS count, ROUND(COALESCE(SUM(total_gross), 0), 2) AS total_gross
    FROM public.payroll
    WHERE (p_site_id IS NULL OR site_id = p_site_id)
      AND (p_contractor_id IS NULL OR created_by = p_contractor_id)
    GROUP BY status
  ) t;

  RETURN jsonb_build_object(
    'summary', v_summary,
    'by_contractor', v_by_contractor,
    'by_site', v_by_site,
    'by_worker', v_by_worker,
    'monthly_trends', v_monthly_trends,
    'status_distribution', v_status_dist
  );
END;
$$;

-- 7. USER & CONTRACTOR SUMMARY AGGREGATION RPCs (Avoids 1000-row client truncation)
CREATE OR REPLACE FUNCTION public.admin_get_user_attendance_summary(p_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN (
    SELECT jsonb_build_object(
      'total_records', COUNT(*),
      'present_count', COUNT(*) FILTER (WHERE status = 'present'),
      'half_day_count', COUNT(*) FILTER (WHERE status = 'half-day'),
      'absent_count', COUNT(*) FILTER (WHERE status = 'absent'),
      'total_overtime_hours', ROUND(COALESCE(SUM(overtime_hours), 0), 2),
      'total_earnings', ROUND(COALESCE(SUM(total_payment), 0), 2)
    )
    FROM public.attendance
    WHERE worker_id = p_user_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_contractor_attendance_summary(p_contractor_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN (
    SELECT jsonb_build_object(
      'total_records', COUNT(*),
      'present_count', COUNT(*) FILTER (WHERE a.status = 'present'),
      'half_day_count', COUNT(*) FILTER (WHERE a.status = 'half-day'),
      'absent_count', COUNT(*) FILTER (WHERE a.status = 'absent'),
      'total_wages', ROUND(COALESCE(SUM(a.total_payment), 0), 2)
    )
    FROM public.attendance a
    LEFT JOIN public.sites s ON s.id = a.site_id
    LEFT JOIN public.profiles w ON w.id = a.worker_id
    WHERE s.contractor_id = p_contractor_id OR w.contractor_id = p_contractor_id
  );
END;
$$;

-- 8. SYSTEM HEALTH TELEMETRY RPC
CREATE OR REPLACE FUNCTION public.admin_get_system_health()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_db_size BIGINT;
  v_total_conn BIGINT;
  v_active_conn BIGINT;
  v_idle_conn BIGINT;
  v_tables JSONB;
  v_index_count BIGINT;
  v_pg_version TEXT;
BEGIN
  SELECT pg_database_size(current_database()) INTO v_db_size;
  SELECT version() INTO v_pg_version;

  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE state = 'active'),
    COUNT(*) FILTER (WHERE state = 'idle')
  INTO v_total_conn, v_active_conn, v_idle_conn
  FROM pg_stat_activity
  WHERE datname = current_database();

  SELECT COUNT(*) INTO v_index_count
  FROM pg_indexes
  WHERE schemaname = 'public';

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_tables
  FROM (
    SELECT
      relname AS table_name,
      n_live_tup AS live_rows,
      n_dead_tup AS dead_rows,
      seq_scan,
      idx_scan,
      last_autovacuum
    FROM pg_stat_user_tables
    WHERE schemaname = 'public'
    ORDER BY n_live_tup DESC
  ) t;

  RETURN jsonb_build_object(
    'db_size_bytes', v_db_size,
    'postgres_version', v_pg_version,
    'server_time_utc', NOW(),
    'connections', jsonb_build_object(
      'total', v_total_conn,
      'active', v_active_conn,
      'idle', v_idle_conn
    ),
    'index_count', v_index_count,
    'tables', v_tables
  );
END;
$$;

-- 9. SESSION INVALIDATION ON PASSWORD RESET RPC
CREATE OR REPLACE FUNCTION public.admin_invalidate_user_sessions(p_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_revoked_tokens BIGINT := 0;
  v_expired_sessions BIGINT := 0;
BEGIN
  UPDATE auth.refresh_tokens
  SET revoked = true, updated_at = NOW()
  WHERE user_id = p_user_id::text AND revoked = false;
  GET DIAGNOSTICS v_revoked_tokens = ROW_COUNT;

  UPDATE auth.sessions
  SET not_after = NOW(), updated_at = NOW()
  WHERE user_id = p_user_id AND (not_after IS NULL OR not_after > NOW());
  GET DIAGNOSTICS v_expired_sessions = ROW_COUNT;

  RETURN jsonb_build_object(
    'revoked_refresh_tokens', v_revoked_tokens,
    'expired_sessions', v_expired_sessions
  );
END;
$$;

-- Restrict RPCs strictly to service_role
REVOKE ALL ON FUNCTION public.admin_get_overview_stats(DATE, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_analytics_timeseries(DATE, DATE, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_attendance_analytics(DATE, DATE, UUID, UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_payroll_analytics(DATE, DATE, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_user_attendance_summary(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_contractor_attendance_summary(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_system_health() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_invalidate_user_sessions(UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_get_overview_stats(DATE, DATE) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_analytics_timeseries(DATE, DATE, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_attendance_analytics(DATE, DATE, UUID, UUID, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_payroll_analytics(DATE, DATE, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_user_attendance_summary(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_contractor_attendance_summary(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_system_health() TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_invalidate_user_sessions(UUID) TO service_role;
