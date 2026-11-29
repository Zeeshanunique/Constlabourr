import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import { createClient } from "npm:@supabase/supabase-js@2";

const app = new Hono();

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

app.use(
  "/*",
  cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
  })
);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidUuid(val?: string | null): val is string {
  return Boolean(val && UUID_REGEX.test(val));
}

function isValidDate(val?: string | null): val is string {
  return Boolean(val && DATE_REGEX.test(val));
}

function sanitizeSearch(raw?: string | null): string {
  if (!raw) return "";
  return raw.replace(/[%_(),*"'\\]/g, " ").trim().slice(0, 100);
}

function getTodayIST(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function getMonthStartIST(): string {
  const today = getTodayIST();
  return `${today.slice(0, 7)}-01`;
}

function getClientIp(c: any): string {
  return (
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    c.req.header("cf-connecting-ip") ||
    "unknown"
  );
}

function sanitizeAuditDetails(details: Record<string, unknown> = {}): Record<string, unknown> {
  const forbidden = new Set(["password", "confirmpassword", "newpassword", "token", "secret", "service_role"]);
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (!forbidden.has(k.toLowerCase())) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

async function writeAuditLog(entry: {
  adminId?: string | null;
  adminEmail: string;
  targetUserId?: string | null;
  targetResource: string;
  actionType: string;
  status: "success" | "failure";
  details?: Record<string, unknown>;
  ipAddress?: string;
}) {
  try {
    const { error } = await supabaseAdmin.from("admin_audit_logs").insert({
      admin_id: entry.adminId || null,
      admin_email: entry.adminEmail,
      target_user_id: entry.targetUserId || null,
      target_resource: entry.targetResource,
      action_type: entry.actionType,
      status: entry.status,
      details: sanitizeAuditDetails(entry.details),
      ip_address: entry.ipAddress || null,
    });
    if (error) {
      console.error("Failed to insert admin_audit_logs:", error.message);
    }
  } catch (err) {
    console.error("Audit log insert exception:", err);
  }
}

async function requireSuperAdmin(c: any): Promise<
  | { ok: true; user: any; admin: any }
  | { ok: false; response: Response }
> {
  const authHeader = c.req.header("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  if (!token) {
    return {
      ok: false,
      response: c.json({ error: "Unauthorized: Missing authentication token" }, 401),
    };
  }

  const { data: userData, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !userData?.user) {
    return {
      ok: false,
      response: c.json({ error: "Unauthorized: Invalid or expired session" }, 401),
    };
  }

  const user = userData.user;
  const { data: adminRecord, error: adminErr } = await supabaseAdmin
    .from("admin_users")
    .select("id, email, role, is_active, last_verified_at, created_at")
    .eq("id", user.id)
    .maybeSingle();

  if (adminErr) {
    console.error("admin_users lookup failed:", adminErr.message);
    if (adminErr.code === "42P01" || adminErr.message?.includes("does not exist")) {
      return {
        ok: false,
        response: c.json(
          {
            error: "Admin schema is not initialized in Supabase. Run 002_admin_tables.sql first.",
            code: "ADMIN_SCHEMA_MISSING",
          },
          503
        ),
      };
    }
    return {
      ok: false,
      response: c.json({ error: "Authorization service unavailable" }, 500),
    };
  }

  if (!adminRecord || !adminRecord.is_active || adminRecord.role !== "super_admin") {
    await writeAuditLog({
      adminId: null,
      adminEmail: user.email || "unknown",
      targetUserId: user.id,
      targetResource: `route:${c.req.path}`,
      actionType: "ADMIN_ACCESS_DENIED",
      status: "failure",
      details: { reason: "User is not an active super_admin", method: c.req.method },
      ipAddress: getClientIp(c),
    });
    return {
      ok: false,
      response: c.json({ error: "Forbidden: Super Admin access required" }, 403),
    };
  }

  return { ok: true, user, admin: adminRecord };
}

// Public health ping
app.get("/admin-api/health", (c) => {
  return c.json({
    status: "ok",
    service: "admin-api",
    timestamp: new Date().toISOString(),
  });
});

// Verify Super Admin session
app.get("/admin-api/auth/verify", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  const logLogin = c.req.query("logLogin") === "1";
  await supabaseAdmin
    .from("admin_users")
    .update({ last_verified_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", guard.admin.id);

  if (logLogin) {
    await writeAuditLog({
      adminId: guard.admin.id,
      adminEmail: guard.admin.email,
      targetUserId: guard.admin.id,
      targetResource: "auth:session",
      actionType: "ADMIN_LOGIN_VERIFIED",
      status: "success",
      details: { role: guard.admin.role },
      ipAddress: getClientIp(c),
    });
  }

  return c.json({
    authorized: true,
    admin: {
      id: guard.admin.id,
      email: guard.admin.email,
      role: guard.admin.role,
      isActive: guard.admin.is_active,
      createdAt: guard.admin.created_at,
      lastVerifiedAt: new Date().toISOString(),
      lastSignInAt: guard.user.last_sign_in_at || null,
    },
  });
});

// Audit self-password update from Settings page
app.post("/admin-api/auth/audit-self-password", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  await writeAuditLog({
    adminId: guard.admin.id,
    adminEmail: guard.admin.email,
    targetUserId: guard.admin.id,
    targetResource: `user:${guard.admin.id}`,
    actionType: "ADMIN_SELF_PASSWORD_CHANGE",
    status: "success",
    details: { method: "settings_self_service" },
    ipAddress: getClientIp(c),
  });

  return c.json({ success: true });
});

// Overview Dashboard
app.get("/admin-api/overview", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const today = getTodayIST();
    const monthStart = getMonthStartIST();
    const startDate = isValidDate(c.req.query("startDate")) ? c.req.query("startDate")! : monthStart;
    const endDate = isValidDate(c.req.query("endDate")) ? c.req.query("endDate")! : today;
    const granRaw = c.req.query("granularity") || "day";
    const granularity = ["day", "week", "month"].includes(granRaw) ? granRaw : "day";

    const tsStart = isValidDate(c.req.query("tsStartDate")) ? c.req.query("tsStartDate")! : startDate;

    const [statsRes, tsRes, recentUsersRes, recentSitesRes, recentAuditRes, recentAttRes] = await Promise.all([
      supabaseAdmin.rpc("admin_get_overview_stats", { p_start_date: startDate, p_end_date: endDate }),
      supabaseAdmin.rpc("admin_get_analytics_timeseries", {
        p_start_date: tsStart,
        p_end_date: endDate,
        p_granularity: granularity,
      }),
      supabaseAdmin
        .from("profiles")
        .select("id, name, email, phone, role, status, created_at")
        .order("created_at", { ascending: false })
        .limit(6),
      supabaseAdmin
        .from("sites")
        .select("id, name, address, status, contractor_id, created_at")
        .order("created_at", { ascending: false })
        .limit(5),
      supabaseAdmin
        .from("admin_audit_logs")
        .select("id, admin_email, action_type, target_resource, status, created_at")
        .order("created_at", { ascending: false })
        .limit(6),
      supabaseAdmin
        .from("attendance")
        .select("id, worker_name, status, date, shift, total_payment, created_at")
        .order("created_at", { ascending: false })
        .limit(6),
    ]);

    if (statsRes.error) throw statsRes.error;
    if (tsRes.error) throw tsRes.error;

    return c.json({
      stats: statsRes.data,
      timeseries: tsRes.data,
      recentRegistrations: recentUsersRes.data || [],
      recentSites: recentSitesRes.data || [],
      recentAuditEvents: recentAuditRes.data || [],
      recentAttendance: recentAttRes.data || [],
    });
  } catch (err: any) {
    console.error("Overview error:", err);
    return c.json({ error: err.message || "Failed to load overview metrics" }, 500);
  }
});

// Analytics Page
app.get("/admin-api/analytics", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const today = getTodayIST();
    const defaultStart = (() => {
      const d = new Date();
      d.setDate(d.getDate() - 89);
      return d.toISOString().slice(0, 10);
    })();

    const startDate = isValidDate(c.req.query("startDate")) ? c.req.query("startDate")! : defaultStart;
    const endDate = isValidDate(c.req.query("endDate")) ? c.req.query("endDate")! : today;
    const granRaw = c.req.query("granularity") || "day";
    const granularity = ["day", "week", "month"].includes(granRaw) ? granRaw : "day";

    const [statsRes, tsRes] = await Promise.all([
      supabaseAdmin.rpc("admin_get_overview_stats", { p_start_date: startDate, p_end_date: endDate }),
      supabaseAdmin.rpc("admin_get_analytics_timeseries", {
        p_start_date: startDate,
        p_end_date: endDate,
        p_granularity: granularity,
      }),
    ]);

    if (statsRes.error) throw statsRes.error;
    if (tsRes.error) throw tsRes.error;

    return c.json({
      stats: statsRes.data,
      timeseries: tsRes.data,
      startDate,
      endDate,
    });
  } catch (err: any) {
    console.error("Analytics error:", err);
    return c.json({ error: err.message || "Failed to load analytics" }, 500);
  }
});

// Users List (Server-side Pagination, Filtering, Search, Sorting)
app.get("/admin-api/users", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query("pageSize") || "20", 10) || 20));
    const search = sanitizeSearch(c.req.query("search"));
    const role = c.req.query("role");
    const status = c.req.query("status");
    const dateFrom = c.req.query("dateFrom");
    const dateTo = c.req.query("dateTo");
    const sortByRaw = c.req.query("sortBy") || "created_at";
    const sortDir = c.req.query("sortDir") === "asc";

    const allowedSort = new Set(["created_at", "name", "role", "status", "daily_wage", "email", "phone"]);
    const sortBy = allowedSort.has(sortByRaw) ? sortByRaw : "created_at";

    let q = supabaseAdmin.from("profiles").select(
      "id, name, email, phone, role, status, skill_level, daily_wage, overtime_rate, mess_charge, contractor_id, site_id, upi_id, created_at, updated_at",
      { count: "exact" }
    );

    if (search) {
      q = q.or(`name.ilike.%${search}%,phone.ilike.%${search}%,email.ilike.%${search}%`);
    }
    if (role && ["contractor", "foreman", "labour"].includes(role)) {
      q = q.eq("role", role);
    }
    if (status && status !== "all") {
      q = q.eq("status", status);
    }
    if (isValidDate(dateFrom)) {
      q = q.gte("created_at", `${dateFrom}T00:00:00+05:30`);
    }
    if (isValidDate(dateTo)) {
      q = q.lte("created_at", `${dateTo}T23:59:59+05:30`);
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    q = q.order(sortBy, { ascending: sortDir }).range(from, to);

    const { data: rows, count, error } = await q;
    if (error) throw error;

    const users = rows || [];
    const contractorIds = [...new Set(users.map((u: any) => u.contractor_id).filter(Boolean))];
    const siteIds = [...new Set(users.map((u: any) => u.site_id).filter(Boolean))];

    const [contractorsRes, sitesRes] = await Promise.all([
      contractorIds.length > 0
        ? supabaseAdmin.from("profiles").select("id, name").in("id", contractorIds)
        : Promise.resolve({ data: [] }),
      siteIds.length > 0
        ? supabaseAdmin.from("sites").select("id, name").in("id", siteIds)
        : Promise.resolve({ data: [] }),
    ]);

    const contractorMap = new Map((contractorsRes.data || []).map((r: any) => [r.id, r.name]));
    const siteMap = new Map((sitesRes.data || []).map((r: any) => [r.id, r.name]));

    const enriched = users.map((u: any) => ({
      ...u,
      contractor_name: u.contractor_id ? contractorMap.get(u.contractor_id) || null : null,
      site_name: u.site_id ? siteMap.get(u.site_id) || null : null,
    }));

    return c.json({
      users: enriched,
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
    });
  } catch (err: any) {
    console.error("Users list error:", err);
    return c.json({ error: err.message || "Failed to fetch users" }, 500);
  }
});

// Single User Detail
app.get("/admin-api/users/:id", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  const userId = c.req.param("id");
  if (!isValidUuid(userId)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }

  try {
    const { data: profile, error: profErr } = await supabaseAdmin
      .from("profiles")
      .select("*")
      .eq("id", userId)
      .maybeSingle();

    if (profErr) throw profErr;
    if (!profile) {
      return c.json({ error: "User profile not found" }, 404);
    }

    const [authRes, contractorRes, siteRes, attSumRes, attRecentRes, advRes, payrollRes, foremanSitesRes] = await Promise.all([
      supabaseAdmin.auth.admin.getUserById(userId),
      profile.contractor_id
        ? supabaseAdmin.from("profiles").select("id, name, phone, email").eq("id", profile.contractor_id).maybeSingle()
        : Promise.resolve({ data: null }),
      profile.site_id
        ? supabaseAdmin.from("sites").select("id, name, address, status, foreman_id").eq("id", profile.site_id).maybeSingle()
        : Promise.resolve({ data: null }),
      supabaseAdmin.rpc("admin_get_user_attendance_summary", { p_user_id: userId }),
      supabaseAdmin
        .from("attendance")
        .select("id, date, status, shift, daily_wage, overtime_hours, overtime_payment, total_payment, site_id, created_at")
        .eq("worker_id", userId)
        .order("date", { ascending: false })
        .limit(15),
      supabaseAdmin
        .from("advances")
        .select("id, amount, date, reason, status, created_at")
        .eq("worker_id", userId)
        .order("date", { ascending: false })
        .limit(30),
      profile.role === "contractor"
        ? supabaseAdmin
            .from("payroll")
            .select("id, site_id, start_date, end_date, total_gross, total_net, status, created_at")
            .eq("created_by", userId)
            .order("created_at", { ascending: false })
            .limit(20)
        : Promise.resolve({ data: [] }),
      profile.role === "foreman"
        ? supabaseAdmin.from("sites").select("id, name, address, status").eq("foreman_id", userId)
        : Promise.resolve({ data: [] }),
    ]);

    let foremanInfo: any = null;
    if (siteRes.data?.foreman_id) {
      const { data: f } = await supabaseAdmin
        .from("profiles")
        .select("id, name, phone, email")
        .eq("id", siteRes.data.foreman_id)
        .maybeSingle();
      foremanInfo = f;
    }

    let contractorStats: any = null;
    if (profile.role === "contractor") {
      const [sCount, fCount, lCount] = await Promise.all([
        supabaseAdmin.from("sites").select("id", { count: "exact", head: true }).eq("contractor_id", userId),
        supabaseAdmin
          .from("profiles")
          .select("id", { count: "exact", head: true })
          .eq("contractor_id", userId)
          .eq("role", "foreman"),
        supabaseAdmin
          .from("profiles")
          .select("id", { count: "exact", head: true })
          .eq("contractor_id", userId)
          .eq("role", "labour"),
      ]);
      contractorStats = {
        sitesCount: sCount.count || 0,
        foremenCount: fCount.count || 0,
        labourersCount: lCount.count || 0,
      };
    }

    const attSum = attSumRes.data || {};
    const attendanceRows = attRecentRes.data || [];

    const advanceRows = advRes.data || [];
    const pendingAdvances = advanceRows
      .filter((a: any) => a.status === "pending")
      .reduce((s: number, a: any) => s + Number(a.amount || 0), 0);
    const deductedAdvances = advanceRows
      .filter((a: any) => a.status === "deducted")
      .reduce((s: number, a: any) => s + Number(a.amount || 0), 0);

    const authUser = authRes.data?.user;

    return c.json({
      user: {
        ...profile,
        auth: authUser
          ? {
              email: authUser.email,
              last_sign_in_at: authUser.last_sign_in_at,
              email_confirmed_at: authUser.email_confirmed_at,
              banned_until: (authUser as any).banned_until || null,
              created_at: authUser.created_at,
            }
          : null,
      },
      associatedContractor: contractorRes.data || null,
      assignedSite: siteRes.data || null,
      assignedForeman: foremanInfo,
      foremanSites: foremanSitesRes.data || [],
      contractorStats,
      attendanceSummary: {
        totalRecords: attSum.total_records || 0,
        presentCount: attSum.present_count || 0,
        halfDayCount: attSum.half_day_count || 0,
        absentCount: attSum.absent_count || 0,
        totalOvertimeHours: attSum.total_overtime_hours || 0,
        totalEarnings: attSum.total_earnings || 0,
      },
      recentAttendance: attendanceRows,
      payrollSummary: {
        pendingAdvances,
        deductedAdvances,
        recentAdvances: advanceRows.slice(0, 10),
        contractorPayrolls: payrollRes.data || [],
      },
    });
  } catch (err: any) {
    console.error("User detail error:", err);
    return c.json({ error: err.message || "Failed to load user details" }, 500);
  }
});

// Update User Status
app.patch("/admin-api/users/:id/status", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  const targetUserId = c.req.param("id");
  if (!isValidUuid(targetUserId)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }

  try {
    const body = await c.req.json();
    const newStatus = String(body?.status || "").trim().toLowerCase();
    if (!["active", "inactive", "suspended"].includes(newStatus)) {
      return c.json({ error: "Invalid status. Allowed: active, inactive, suspended" }, 400);
    }

    if (targetUserId === guard.admin.id) {
      return c.json({ error: "Cannot change status of the active Super Admin account" }, 400);
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("profiles")
      .select("id, name, role, status")
      .eq("id", targetUserId)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!existing) {
      return c.json({ error: "User not found" }, 404);
    }

    const { error: updErr } = await supabaseAdmin
      .from("profiles")
      .update({ status: newStatus, updated_at: new Date().toISOString() })
      .eq("id", targetUserId);

    if (updErr) throw updErr;

    // Synchronize auth ban status when suspending or reactivating
    const banDuration = newStatus === "suspended" ? "876000h" : "none";
    await supabaseAdmin.auth.admin.updateUserById(targetUserId, { ban_duration: banDuration } as any);
    if (newStatus !== "active") {
      await supabaseAdmin.rpc("admin_invalidate_user_sessions", { p_user_id: targetUserId });
    }

    await writeAuditLog({
      adminId: guard.admin.id,
      adminEmail: guard.admin.email,
      targetUserId,
      targetResource: `user:${targetUserId}`,
      actionType: "USER_STATUS_CHANGE",
      status: "success",
      details: {
        userName: existing.name,
        userRole: existing.role,
        previousStatus: existing.status,
        newStatus,
      },
      ipAddress: getClientIp(c),
    });

    return c.json({ success: true, status: newStatus });
  } catch (err: any) {
    console.error("Update user status error:", err);
    await writeAuditLog({
      adminId: guard.admin.id,
      adminEmail: guard.admin.email,
      targetUserId,
      targetResource: `user:${targetUserId}`,
      actionType: "USER_STATUS_CHANGE",
      status: "failure",
      details: { error: err.message },
      ipAddress: getClientIp(c),
    });
    return c.json({ error: err.message || "Failed to update user status" }, 500);
  }
});

// Direct Password Reset via Auth Admin API + Session Invalidation + Audit Log
app.post("/admin-api/users/:id/reset-password", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  const targetUserId = c.req.param("id");
  if (!isValidUuid(targetUserId)) {
    return c.json({ error: "Invalid target user ID" }, 400);
  }

  let targetMeta: { name?: string; role?: string } = {};

  try {
    const body = await c.req.json();
    const password = typeof body?.password === "string" ? body.password : "";
    const confirmPassword = typeof body?.confirmPassword === "string" ? body.confirmPassword : "";

    if (!password || password.length < 6) {
      return c.json({ error: "Password must be at least 6 characters long" }, 400);
    }
    if (password.length > 128) {
      return c.json({ error: "Password cannot exceed 128 characters" }, 400);
    }
    if (confirmPassword && password !== confirmPassword) {
      return c.json({ error: "Passwords do not match" }, 400);
    }

    // Verify target user exists in Auth (never trust unverified ID)
    const { data: authTarget, error: authLookupErr } = await supabaseAdmin.auth.admin.getUserById(targetUserId);
    if (authLookupErr || !authTarget?.user) {
      await writeAuditLog({
        adminId: guard.admin.id,
        adminEmail: guard.admin.email,
        targetUserId,
        targetResource: `user:${targetUserId}`,
        actionType: "USER_PASSWORD_RESET",
        status: "failure",
        details: { reason: "Target user not found in Supabase Auth" },
        ipAddress: getClientIp(c),
      });
      return c.json({ error: "Target user not found in authentication system" }, 404);
    }

    // Prevent accidental reset of another super_admin via general user management
    const { data: targetAdminCheck } = await supabaseAdmin
      .from("admin_users")
      .select("id")
      .eq("id", targetUserId)
      .maybeSingle();

    if (targetAdminCheck && targetUserId !== guard.admin.id) {
      return c.json({ error: "Forbidden: Cannot reset another super-admin account" }, 403);
    }

    const { data: profileInfo } = await supabaseAdmin
      .from("profiles")
      .select("name, role")
      .eq("id", targetUserId)
      .maybeSingle();

    targetMeta = { name: profileInfo?.name || authTarget.user.email, role: profileInfo?.role || "unknown" };

    // Update password securely via Supabase Auth Admin API
    const { error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(targetUserId, {
      password,
    });
    if (updateErr) {
      throw updateErr;
    }

    // Invalidate existing user sessions & refresh tokens in auth schema
    const { data: sessionInvData, error: invErr } = await supabaseAdmin.rpc(
      "admin_invalidate_user_sessions",
      { p_user_id: targetUserId }
    );
    if (invErr) {
      console.warn("Session invalidation RPC note:", invErr.message);
    }

    await writeAuditLog({
      adminId: guard.admin.id,
      adminEmail: guard.admin.email,
      targetUserId,
      targetResource: `user:${targetUserId}`,
      actionType: "USER_PASSWORD_RESET",
      status: "success",
      details: {
        targetName: targetMeta.name,
        targetRole: targetMeta.role,
        sessionsInvalidated: sessionInvData || null,
      },
      ipAddress: getClientIp(c),
    });

    return c.json({
      success: true,
      message: "Password updated and active user refresh sessions revoked.",
      sessionsInvalidated: sessionInvData || null,
    });
  } catch (err: any) {
    console.error("Password reset error for target:", targetUserId, err?.message);
    await writeAuditLog({
      adminId: guard.admin.id,
      adminEmail: guard.admin.email,
      targetUserId,
      targetResource: `user:${targetUserId}`,
      actionType: "USER_PASSWORD_RESET",
      status: "failure",
      details: {
        targetName: targetMeta.name || null,
        error: err?.message || "Password reset failed",
      },
      ipAddress: getClientIp(c),
    });
    return c.json({ error: err?.message || "Failed to reset password" }, 500);
  }
});

// Contractors Management
app.get("/admin-api/contractors", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query("pageSize") || "20", 10) || 20));
    const search = sanitizeSearch(c.req.query("search"));
    const status = c.req.query("status");
    const sortByRaw = c.req.query("sortBy") || "created_at";
    const sortDir = c.req.query("sortDir") === "asc";
    const allowedSort = new Set(["created_at", "name", "status", "phone", "email"]);
    const sortBy = allowedSort.has(sortByRaw) ? sortByRaw : "created_at";

    let q = supabaseAdmin
      .from("profiles")
      .select("id, name, email, phone, status, created_at, updated_at", { count: "exact" })
      .eq("role", "contractor");

    if (search) {
      q = q.or(`name.ilike.%${search}%,phone.ilike.%${search}%,email.ilike.%${search}%`);
    }
    if (status && status !== "all") {
      q = q.eq("status", status);
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    q = q.order(sortBy, { ascending: sortDir }).range(from, to);

    const { data: contractors, count, error } = await q;
    if (error) throw error;

    const list = contractors || [];
    const cIds = list.map((x: any) => x.id);

    const [sitesRes, staffRes] = await Promise.all([
      cIds.length > 0
        ? supabaseAdmin.from("sites").select("id, contractor_id, status").in("contractor_id", cIds)
        : Promise.resolve({ data: [] }),
      cIds.length > 0
        ? supabaseAdmin
            .from("profiles")
            .select("id, contractor_id, role")
            .in("contractor_id", cIds)
            .in("role", ["foreman", "labour"])
        : Promise.resolve({ data: [] }),
    ]);

    const sites = sitesRes.data || [];
    const staff = staffRes.data || [];

    const enriched = list.map((ctr: any) => {
      const ctrSites = sites.filter((s: any) => s.contractor_id === ctr.id);
      const ctrForemen = staff.filter((p: any) => p.contractor_id === ctr.id && p.role === "foreman");
      const ctrLabourers = staff.filter((p: any) => p.contractor_id === ctr.id && p.role === "labour");
      return {
        ...ctr,
        total_sites: ctrSites.length,
        active_sites: ctrSites.filter((s: any) => (s.status || "active") === "active").length,
        total_foremen: ctrForemen.length,
        total_labourers: ctrLabourers.length,
      };
    });

    return c.json({
      contractors: enriched,
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
    });
  } catch (err: any) {
    console.error("Contractors error:", err);
    return c.json({ error: err.message || "Failed to fetch contractors" }, 500);
  }
});

// Contractor Detail
app.get("/admin-api/contractors/:id", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  const contractorId = c.req.param("id");
  if (!isValidUuid(contractorId)) {
    return c.json({ error: "Invalid contractor ID" }, 400);
  }

  try {
    const [profileRes, sitesRes, foremenRes, labourersRes, payrollsRes, attSumRes] = await Promise.all([
      supabaseAdmin.from("profiles").select("*").eq("id", contractorId).eq("role", "contractor").maybeSingle(),
      supabaseAdmin.from("sites").select("*").eq("contractor_id", contractorId).order("created_at", { ascending: false }),
      supabaseAdmin
        .from("profiles")
        .select("id, name, phone, email, site_id, status, created_at")
        .eq("contractor_id", contractorId)
        .eq("role", "foreman")
        .order("name"),
      supabaseAdmin
        .from("profiles")
        .select("id, name, phone, skill_level, daily_wage, overtime_rate, site_id, status, created_at")
        .eq("contractor_id", contractorId)
        .eq("role", "labour")
        .order("name"),
      supabaseAdmin
        .from("payroll")
        .select("*")
        .eq("created_by", contractorId)
        .order("created_at", { ascending: false })
        .limit(20),
      supabaseAdmin.rpc("admin_get_contractor_attendance_summary", { p_contractor_id: contractorId }),
    ]);

    if (profileRes.error) throw profileRes.error;
    if (!profileRes.data) {
      return c.json({ error: "Contractor not found" }, 404);
    }

    const sumData = attSumRes.data || {};
    const attendanceStats = {
      totalRecords: sumData.total_records || 0,
      presentCount: sumData.present_count || 0,
      halfDayCount: sumData.half_day_count || 0,
      absentCount: sumData.absent_count || 0,
      totalWages: sumData.total_wages || 0,
    };

    return c.json({
      contractor: profileRes.data,
      sites: sitesRes.data || [],
      foremen: foremenRes.data || [],
      labourers: labourersRes.data || [],
      payrolls: payrollsRes.data || [],
      attendanceStats,
    });
  } catch (err: any) {
    console.error("Contractor detail error:", err);
    return c.json({ error: err.message || "Failed to fetch contractor details" }, 500);
  }
});

// Sites Management
app.get("/admin-api/sites", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query("pageSize") || "20", 10) || 20));
    const search = sanitizeSearch(c.req.query("search"));
    const contractorId = c.req.query("contractorId");
    const foremanId = c.req.query("foremanId");
    const status = c.req.query("status");

    let q = supabaseAdmin.from("sites").select("*", { count: "exact" });
    if (search) {
      q = q.or(`name.ilike.%${search}%,address.ilike.%${search}%`);
    }
    if (isValidUuid(contractorId)) {
      q = q.eq("contractor_id", contractorId);
    }
    if (isValidUuid(foremanId)) {
      q = q.eq("foreman_id", foremanId);
    }
    if (status && status !== "all") {
      q = q.eq("status", status);
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    q = q.order("created_at", { ascending: false }).range(from, to);

    const { data: sites, count, error } = await q;
    if (error) throw error;

    const list = sites || [];
    const personIds = [
      ...new Set(
        list.flatMap((s: any) => [s.contractor_id, s.foreman_id]).filter(Boolean)
      ),
    ];
    const siteIds = list.map((s: any) => s.id);

    const [personsRes, labourersRes, filtersRes] = await Promise.all([
      personIds.length > 0
        ? supabaseAdmin.from("profiles").select("id, name, phone").in("id", personIds)
        : Promise.resolve({ data: [] }),
      siteIds.length > 0
        ? supabaseAdmin.from("profiles").select("id, site_id").eq("role", "labour").in("site_id", siteIds)
        : Promise.resolve({ data: [] }),
      c.req.query("includeFilters") === "1"
        ? supabaseAdmin.from("profiles").select("id, name, role").in("role", ["contractor", "foreman"]).order("name")
        : Promise.resolve({ data: [] }),
    ]);

    const personMap = new Map((personsRes.data || []).map((p: any) => [p.id, p]));
    const labourCountMap = new Map<string, number>();
    for (const l of labourersRes.data || []) {
      if (l.site_id) labourCountMap.set(l.site_id, (labourCountMap.get(l.site_id) || 0) + 1);
    }

    const enriched = list.map((s: any) => ({
      ...s,
      contractor_name: personMap.get(s.contractor_id)?.name || "Unknown",
      foreman_name: s.foreman_id ? personMap.get(s.foreman_id)?.name || "Unknown" : null,
      labourers_count: labourCountMap.get(s.id) || 0,
    }));

    return c.json({
      sites: enriched,
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
      filterOptions:
        c.req.query("includeFilters") === "1"
          ? {
              contractors: (filtersRes.data || []).filter((p: any) => p.role === "contractor"),
              foremen: (filtersRes.data || []).filter((p: any) => p.role === "foreman"),
            }
          : undefined,
    });
  } catch (err: any) {
    console.error("Sites error:", err);
    return c.json({ error: err.message || "Failed to fetch sites" }, 500);
  }
});

// Site Detail
app.get("/admin-api/sites/:id", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  const siteId = c.req.param("id");
  if (!isValidUuid(siteId)) {
    return c.json({ error: "Invalid site ID" }, 400);
  }

  try {
    const { data: site, error: siteErr } = await supabaseAdmin.from("sites").select("*").eq("id", siteId).maybeSingle();
    if (siteErr) throw siteErr;
    if (!site) return c.json({ error: "Site not found" }, 404);

    const [contractorRes, foremanRes, labourersRes, attendanceRes] = await Promise.all([
      supabaseAdmin.from("profiles").select("id, name, phone, email, status").eq("id", site.contractor_id).maybeSingle(),
      site.foreman_id
        ? supabaseAdmin.from("profiles").select("id, name, phone, email, status").eq("id", site.foreman_id).maybeSingle()
        : Promise.resolve({ data: null }),
      supabaseAdmin
        .from("profiles")
        .select("id, name, phone, skill_level, daily_wage, overtime_rate, mess_charge, status")
        .eq("site_id", siteId)
        .eq("role", "labour")
        .order("name"),
      supabaseAdmin
        .from("attendance")
        .select("id, worker_id, worker_name, date, status, shift, overtime_hours, total_payment, created_at")
        .eq("site_id", siteId)
        .order("date", { ascending: false })
        .limit(50),
    ]);

    const att = attendanceRes.data || [];
    const presentCount = att.filter((a: any) => a.status === "present").length;
    const halfDayCount = att.filter((a: any) => a.status === "half-day").length;
    const absentCount = att.filter((a: any) => a.status === "absent").length;
    const totalWages = att.reduce((s: number, a: any) => s + Number(a.total_payment || 0), 0);

    return c.json({
      site,
      contractor: contractorRes.data || null,
      foreman: foremanRes.data || null,
      labourers: labourersRes.data || [],
      attendanceSummary: {
        sampleSize: att.length,
        presentCount,
        halfDayCount,
        absentCount,
        totalWages: Math.round(totalWages * 100) / 100,
      },
      recentAttendance: att.slice(0, 25),
    });
  } catch (err: any) {
    console.error("Site detail error:", err);
    return c.json({ error: err.message || "Failed to fetch site details" }, 500);
  }
});

// Attendance Analytics + Paginated Ledger
app.get("/admin-api/attendance", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const today = getTodayIST();
    const defaultStart = getMonthStartIST();
    const startDate = isValidDate(c.req.query("startDate")) ? c.req.query("startDate")! : defaultStart;
    const endDate = isValidDate(c.req.query("endDate")) ? c.req.query("endDate")! : today;
    const contractorId = isValidUuid(c.req.query("contractorId")) ? c.req.query("contractorId")! : null;
    const siteId = isValidUuid(c.req.query("siteId")) ? c.req.query("siteId")! : null;
    const foremanId = isValidUuid(c.req.query("foremanId")) ? c.req.query("foremanId")! : null;
    const workerId = isValidUuid(c.req.query("workerId")) ? c.req.query("workerId")! : null;
    const statusFilter = c.req.query("status");
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query("pageSize") || "25", 10) || 25));

    const analyticsPromise = supabaseAdmin.rpc("admin_get_attendance_analytics", {
      p_start_date: startDate,
      p_end_date: endDate,
      p_contractor_id: contractorId,
      p_site_id: siteId,
      p_foreman_id: foremanId,
      p_worker_id: workerId,
    });

    // Resolve filter scope for ledger query matching COALESCE(sites.contractor_id, profiles.contractor_id)
    let scopedSiteIds: string[] | null = null;
    let scopedWorkerIds: string[] = [];
    if (foremanId || contractorId) {
      let sq = supabaseAdmin.from("sites").select("id");
      if (contractorId) sq = sq.eq("contractor_id", contractorId);
      if (foremanId) sq = sq.eq("foreman_id", foremanId);
      const [sRes, wRes] = await Promise.all([
        sq,
        contractorId && !foremanId
          ? supabaseAdmin.from("profiles").select("id").eq("contractor_id", contractorId).eq("role", "labour")
          : Promise.resolve({ data: [] }),
      ]);
      scopedSiteIds = (sRes.data || []).map((s: any) => s.id);
      scopedWorkerIds = (wRes.data || []).map((w: any) => w.id);
    }

    let ledgerQ = supabaseAdmin
      .from("attendance")
      .select(
        "id, worker_id, worker_name, site_id, date, shift, status, check_in, check_out, daily_wage, overtime_hours, overtime_rate, daily_payment, overtime_payment, total_payment, created_at",
        { count: "exact" }
      )
      .gte("date", startDate)
      .lte("date", endDate);

    if (siteId) {
      ledgerQ = ledgerQ.eq("site_id", siteId);
    } else if (scopedSiteIds !== null) {
      if (scopedSiteIds.length > 0 && scopedWorkerIds.length > 0) {
        ledgerQ = ledgerQ.or(`site_id.in.(${scopedSiteIds.join(",")}),worker_id.in.(${scopedWorkerIds.join(",")})`);
      } else if (scopedSiteIds.length > 0) {
        ledgerQ = ledgerQ.in("site_id", scopedSiteIds);
      } else if (scopedWorkerIds.length > 0) {
        ledgerQ = ledgerQ.in("worker_id", scopedWorkerIds);
      } else {
        ledgerQ = ledgerQ.eq("id", "00000000-0000-0000-0000-000000000000");
      }
    }
    if (workerId) ledgerQ = ledgerQ.eq("worker_id", workerId);
    if (statusFilter && ["present", "half-day", "absent"].includes(statusFilter)) {
      ledgerQ = ledgerQ.eq("status", statusFilter);
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    ledgerQ = ledgerQ.order("date", { ascending: false }).order("created_at", { ascending: false }).range(from, to);

    const includeFilters = c.req.query("includeFilters") === "1";

    const [analyticsRes, ledgerRes, profilesFilterRes, sitesFilterRes] = await Promise.all([
      analyticsPromise,
      ledgerQ,
      includeFilters
        ? supabaseAdmin.from("profiles").select("id, name, role, contractor_id").order("name")
        : Promise.resolve({ data: [] }),
      includeFilters
        ? supabaseAdmin.from("sites").select("id, name, contractor_id, foreman_id").order("name")
        : Promise.resolve({ data: [] }),
    ]);

    if (analyticsRes.error) throw analyticsRes.error;
    if (ledgerRes.error) throw ledgerRes.error;

    const records = ledgerRes.data || [];
    const rSiteIds = [...new Set(records.map((r: any) => r.site_id).filter(Boolean))];
    const rWorkerIds = [...new Set(records.map((r: any) => r.worker_id).filter(Boolean))];

    const [sMapRes, wMapRes] = await Promise.all([
      rSiteIds.length > 0 ? supabaseAdmin.from("sites").select("id, name").in("id", rSiteIds) : Promise.resolve({ data: [] }),
      rWorkerIds.length > 0 ? supabaseAdmin.from("profiles").select("id, name, phone").in("id", rWorkerIds) : Promise.resolve({ data: [] }),
    ]);

    const sMap = new Map((sMapRes.data || []).map((s: any) => [s.id, s.name]));
    const wMap = new Map((wMapRes.data || []).map((w: any) => [w.id, w]));

    const enrichedRecords = records.map((r: any) => ({
      ...r,
      worker_name: r.worker_name || wMap.get(r.worker_id)?.name || "Unknown",
      worker_phone: wMap.get(r.worker_id)?.phone || null,
      site_name: r.site_id ? sMap.get(r.site_id) || "Unknown Site" : "Unassigned",
    }));

    return c.json({
      analytics: analyticsRes.data,
      records: enrichedRecords,
      pagination: {
        page,
        pageSize,
        total: ledgerRes.count || 0,
        totalPages: Math.ceil((ledgerRes.count || 0) / pageSize),
      },
      filterOptions: includeFilters
        ? {
            contractors: (profilesFilterRes.data || []).filter((p: any) => p.role === "contractor"),
            foremen: (profilesFilterRes.data || []).filter((p: any) => p.role === "foreman"),
            labourers: (profilesFilterRes.data || []).filter((p: any) => p.role === "labour"),
            sites: sitesFilterRes.data || [],
          }
        : undefined,
    });
  } catch (err: any) {
    console.error("Attendance analytics error:", err);
    return c.json({ error: err.message || "Failed to load attendance analytics" }, 500);
  }
});

// Payroll & Wage Analytics
app.get("/admin-api/payroll", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const today = getTodayIST();
    const defaultStart = (() => {
      const d = new Date();
      d.setDate(d.getDate() - 89);
      return d.toISOString().slice(0, 10);
    })();
    const startDate = isValidDate(c.req.query("startDate")) ? c.req.query("startDate")! : defaultStart;
    const endDate = isValidDate(c.req.query("endDate")) ? c.req.query("endDate")! : today;
    const contractorId = isValidUuid(c.req.query("contractorId")) ? c.req.query("contractorId")! : null;
    const siteId = isValidUuid(c.req.query("siteId")) ? c.req.query("siteId")! : null;
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query("pageSize") || "20", 10) || 20));
    const includeFilters = c.req.query("includeFilters") === "1";

    let payQ = supabaseAdmin
      .from("payroll")
      .select("*", { count: "exact" })
      .lte("start_date", endDate)
      .gte("end_date", startDate)
      .order("created_at", { ascending: false });
    if (siteId) payQ = payQ.eq("site_id", siteId);
    if (contractorId) payQ = payQ.eq("created_by", contractorId);
    const from = (page - 1) * pageSize;
    payQ = payQ.range(from, from + pageSize - 1);

    // Resolve scoped worker IDs for advances & payments if contractorId or siteId is filtered
    let scopedWorkerIds: string[] | null = null;
    if (siteId || contractorId) {
      let wq = supabaseAdmin.from("profiles").select("id").eq("role", "labour");
      if (siteId) wq = wq.eq("site_id", siteId);
      if (contractorId) wq = wq.eq("contractor_id", contractorId);
      const { data: scopedWorkers } = await wq;
      scopedWorkerIds = (scopedWorkers || []).map((w: any) => w.id);
    }

    let advQ = supabaseAdmin
      .from("advances")
      .select("*")
      .gte("date", startDate)
      .lte("date", endDate)
      .order("date", { ascending: false })
      .limit(100);
    if (scopedWorkerIds !== null) {
      if (scopedWorkerIds.length === 0) {
        advQ = advQ.eq("id", "00000000-0000-0000-0000-000000000000");
      } else {
        advQ = advQ.in("worker_id", scopedWorkerIds);
      }
    }

    let pmtQ = supabaseAdmin
      .from("payments")
      .select("*")
      .gte("date", startDate)
      .lte("date", endDate)
      .order("date", { ascending: false })
      .limit(100);
    if (scopedWorkerIds !== null) {
      if (scopedWorkerIds.length === 0) {
        pmtQ = pmtQ.eq("id", "00000000-0000-0000-0000-000000000000");
      } else {
        pmtQ = pmtQ.in("worker_id", scopedWorkerIds);
      }
    }

    const [analyticsRes, payRes, advRes, pmtRes, ctrRes, sitesRes] = await Promise.all([
      supabaseAdmin.rpc("admin_get_payroll_analytics", {
        p_start_date: startDate,
        p_end_date: endDate,
        p_contractor_id: contractorId,
        p_site_id: siteId,
      }),
      payQ,
      advQ,
      pmtQ,
      includeFilters
        ? supabaseAdmin.from("profiles").select("id, name").eq("role", "contractor").order("name")
        : Promise.resolve({ data: [] }),
      supabaseAdmin.from("sites").select("id, name, contractor_id").order("name"),
    ]);

    if (analyticsRes.error) throw analyticsRes.error;
    if (payRes.error) throw payRes.error;

    const advWorkerIds = [
      ...new Set([
        ...(advRes.data || []).map((a: any) => a.worker_id),
        ...(pmtRes.data || []).map((p: any) => p.worker_id),
      ].filter(Boolean)),
    ];
    const { data: advWorkers } =
      advWorkerIds.length > 0
        ? await supabaseAdmin.from("profiles").select("id, name, phone, site_id").in("id", advWorkerIds)
        : { data: [] };
    const workerMap = new Map((advWorkers || []).map((w: any) => [w.id, w]));
    const siteMap = new Map((sitesRes.data || []).map((s: any) => [s.id, s]));

    // Enrich payroll table rows with creator name & site name
    const creatorIds = [...new Set((payRes.data || []).map((p: any) => p.created_by).filter(Boolean))];
    const { data: creators } =
      creatorIds.length > 0
        ? await supabaseAdmin.from("profiles").select("id, name").in("id", creatorIds)
        : { data: [] };
    const creatorMap = new Map((creators || []).map((u: any) => [u.id, u.name]));

    const enrichedPayrolls = (payRes.data || []).map((p: any) => ({
      ...p,
      contractor_name: p.created_by ? creatorMap.get(p.created_by) || "Unknown" : "Unknown",
      site_name: p.site_id ? siteMap.get(p.site_id)?.name || "Unknown Site" : "All / Unspecified",
    }));

    const enrichedAdvances = (advRes.data || []).map((a: any) => {
      const w = workerMap.get(a.worker_id);
      return {
        ...a,
        worker_name: w?.name || "Unknown Worker",
        worker_phone: w?.phone || null,
        site_name: w?.site_id ? siteMap.get(w.site_id)?.name || "Unassigned" : "Unassigned",
      };
    });

    const enrichedPayments = (pmtRes.data || []).map((pm: any) => ({
      ...pm,
      worker_name: workerMap.get(pm.worker_id)?.name || "Unknown Worker",
    }));

    return c.json({
      analytics: analyticsRes.data,
      payrollRecords: enrichedPayrolls,
      pagination: {
        page,
        pageSize,
        total: payRes.count || 0,
        totalPages: Math.ceil((payRes.count || 0) / pageSize),
      },
      advances: enrichedAdvances,
      payments: enrichedPayments,
      labourerPayrollHistory: analyticsRes.data?.by_worker || [],
      filterOptions: includeFilters
        ? {
            contractors: ctrRes.data || [],
            sites: sitesRes.data || [],
          }
        : undefined,
    });
  } catch (err: any) {
    console.error("Payroll analytics error:", err);
    return c.json({ error: err.message || "Failed to load payroll analytics" }, 500);
  }
});

// Activity Monitoring (Chronological Real Database Events — No Fabricated Events)
app.get("/admin-api/activities", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const category = c.req.query("category") || "all";
    const limit = Math.min(100, Math.max(10, parseInt(c.req.query("limit") || "60", 10) || 60));
    const dateFrom = c.req.query("dateFrom");
    const dateTo = c.req.query("dateTo");

    const fetchAll = category === "all";
    const perSource = fetchAll ? 20 : limit;

    const applyRange = (q: any) => {
      if (isValidDate(dateFrom)) q = q.gte("created_at", `${dateFrom}T00:00:00+05:30`);
      if (isValidDate(dateTo)) q = q.lte("created_at", `${dateTo}T23:59:59+05:30`);
      return q;
    };

    const [profilesRes, sitesRes, attRes, payrollRes, advRes, auditRes] = await Promise.all([
      fetchAll || category === "registrations"
        ? applyRange(
            supabaseAdmin
              .from("profiles")
              .select("id, name, role, phone, email, created_at")
              .order("created_at", { ascending: false })
              .limit(perSource)
          )
        : Promise.resolve({ data: [] }),
      fetchAll || category === "sites"
        ? applyRange(
            supabaseAdmin
              .from("sites")
              .select("id, name, address, status, created_at")
              .order("created_at", { ascending: false })
              .limit(perSource)
          )
        : Promise.resolve({ data: [] }),
      fetchAll || category === "attendance"
        ? applyRange(
            supabaseAdmin
              .from("attendance")
              .select("id, worker_name, status, date, shift, total_payment, created_at")
              .order("created_at", { ascending: false })
              .limit(perSource)
          )
        : Promise.resolve({ data: [] }),
      fetchAll || category === "payroll"
        ? applyRange(
            supabaseAdmin
              .from("payroll")
              .select("id, start_date, end_date, total_gross, status, created_at")
              .order("created_at", { ascending: false })
              .limit(perSource)
          )
        : Promise.resolve({ data: [] }),
      fetchAll || category === "advances"
        ? applyRange(
            supabaseAdmin
              .from("advances")
              .select("id, worker_id, amount, status, date, created_at")
              .order("created_at", { ascending: false })
              .limit(perSource)
          )
        : Promise.resolve({ data: [] }),
      fetchAll || category === "admin"
        ? applyRange(
            supabaseAdmin
              .from("admin_audit_logs")
              .select("id, admin_email, action_type, target_resource, status, details, created_at")
              .order("created_at", { ascending: false })
              .limit(perSource)
          )
        : Promise.resolve({ data: [] }),
    ]);

    // Enrich worker names on advances
    const advWorkerIds = [...new Set((advRes.data || []).map((a: any) => a.worker_id).filter(Boolean))];
    const { data: advWorkers } =
      advWorkerIds.length > 0
        ? await supabaseAdmin.from("profiles").select("id, name").in("id", advWorkerIds)
        : { data: [] };
    const advWorkerMap = new Map((advWorkers || []).map((w: any) => [w.id, w.name]));

    const events: any[] = [];

    for (const p of profilesRes.data || []) {
      events.push({
        id: `reg_${p.id}`,
        category: "registrations",
        eventType: p.role === "contractor" ? "NEW_CONTRACTOR" : "NEW_USER",
        title: `New ${p.role} registered: ${p.name}`,
        subtitle: p.phone ? `Phone: ${p.phone}` : p.email || p.id,
        timestamp: p.created_at,
        status: "info",
      });
    }

    for (const s of sitesRes.data || []) {
      events.push({
        id: `site_${s.id}`,
        category: "sites",
        eventType: "NEW_SITE",
        title: `New site created: ${s.name}`,
        subtitle: s.address || "Location not specified",
        timestamp: s.created_at,
        status: "info",
      });
    }

    for (const a of attRes.data || []) {
      events.push({
        id: `att_${a.id}`,
        category: "attendance",
        eventType: "ATTENDANCE_SUBMISSION",
        title: `Attendance marked (${a.status}) for ${a.worker_name || "Worker"}`,
        subtitle: `Date: ${a.date} • Shift: ${a.shift} • Wage: ₹${a.total_payment || 0}`,
        timestamp: a.created_at,
        status: a.status === "absent" ? "warning" : "success",
      });
    }

    for (const py of payrollRes.data || []) {
      events.push({
        id: `pay_${py.id}`,
        category: "payroll",
        eventType: "PAYROLL_OPERATION",
        title: `Payroll record (${py.status}) • ₹${py.total_gross || 0}`,
        subtitle: `Period: ${py.start_date} to ${py.end_date}`,
        timestamp: py.created_at,
        status: py.status === "paid" ? "success" : "warning",
      });
    }

    for (const ad of advRes.data || []) {
      const workerName = advWorkerMap.get(ad.worker_id) || "Worker";
      events.push({
        id: `adv_${ad.id}`,
        category: "advances",
        eventType: "ADVANCE_RECORD",
        title: `Advance ₹${ad.amount} (${ad.status}) — ${workerName}`,
        subtitle: `Date: ${ad.date}`,
        timestamp: ad.created_at,
        status: "info",
      });
    }

    for (const au of auditRes.data || []) {
      events.push({
        id: `adm_${au.id}`,
        category: "admin",
        eventType: au.action_type,
        title: `Admin action: ${au.action_type}`,
        subtitle: `By ${au.admin_email} on ${au.target_resource}`,
        timestamp: au.created_at,
        status: au.status === "success" ? "success" : "error",
      });
    }

    events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    return c.json({
      events: events.slice(0, limit),
      note: "Events reflect actual recorded timestamps from database tables and admin audit logs.",
    });
  } catch (err: any) {
    console.error("Activities error:", err);
    return c.json({ error: err.message || "Failed to load activity stream" }, 500);
  }
});

// Immutable Audit Logs (Read-only, Server-side paginated)
app.get("/admin-api/audit-logs", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query("pageSize") || "25", 10) || 25));
    const actionType = c.req.query("actionType");
    const status = c.req.query("status");
    const search = sanitizeSearch(c.req.query("search"));
    const dateFrom = c.req.query("dateFrom");
    const dateTo = c.req.query("dateTo");

    let q = supabaseAdmin.from("admin_audit_logs").select("*", { count: "exact" });

    if (actionType && actionType !== "all") {
      q = q.eq("action_type", actionType);
    }
    if (status && ["success", "failure"].includes(status)) {
      q = q.eq("status", status);
    }
    if (search) {
      q = q.or(`admin_email.ilike.%${search}%,target_resource.ilike.%${search}%,action_type.ilike.%${search}%`);
    }
    if (isValidDate(dateFrom)) {
      q = q.gte("created_at", `${dateFrom}T00:00:00+05:30`);
    }
    if (isValidDate(dateTo)) {
      q = q.lte("created_at", `${dateTo}T23:59:59+05:30`);
    }

    const from = (page - 1) * pageSize;
    q = q.order("created_at", { ascending: false }).range(from, from + pageSize - 1);

    const { data, count, error } = await q;
    if (error) throw error;

    return c.json({
      logs: data || [],
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
    });
  } catch (err: any) {
    console.error("Audit logs error:", err);
    return c.json({ error: err.message || "Failed to load audit logs" }, 500);
  }
});

// System Health
app.get("/admin-api/system-health", async (c) => {
  const guard = await requireSuperAdmin(c);
  if (!guard.ok) return guard.response;

  try {
    const dbStart = Date.now();
    const { data: healthRpc, error: dbErr } = await supabaseAdmin.rpc("admin_get_system_health");
    const dbLatencyMs = Date.now() - dbStart;
    if (dbErr) throw dbErr;

    const authStart = Date.now();
    const { error: authCheckErr } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1 });
    const authLatencyMs = Date.now() - authStart;

    // Check mobile Edge Function health endpoint
    const fnStart = Date.now();
    let mobileFnStatus = "unknown";
    let mobileFnLatencyMs: number | null = null;
    try {
      const fnRes = await fetch(`${SUPABASE_URL}/functions/v1/make-server-689d7d60/health`);
      mobileFnLatencyMs = Date.now() - fnStart;
      mobileFnStatus = fnRes.ok ? "healthy" : `degraded (${fnRes.status})`;
    } catch {
      mobileFnStatus = "unreachable";
    }

    const { data: recentFailures } = await supabaseAdmin
      .from("admin_audit_logs")
      .select("id, action_type, target_resource, admin_email, details, created_at")
      .eq("status", "failure")
      .order("created_at", { ascending: false })
      .limit(10);

    return c.json({
      supabaseConnectivity: {
        status: "connected",
        authService: authCheckErr ? "degraded" : "healthy",
        authLatencyMs,
      },
      database: {
        status: "healthy",
        latencyMs: dbLatencyMs,
        ...healthRpc,
      },
      edgeFunctions: {
        adminApi: { status: "healthy", runtime: "Deno Edge Runtime" },
        mobileServer: {
          slug: "make-server-689d7d60",
          status: mobileFnStatus,
          latencyMs: mobileFnLatencyMs,
        },
        historicalInvocationLogs: {
          available: false,
          reason:
            "Supabase Edge Function invocation logs require Supabase Management API access (not exposed inside Edge Runtime without personal access token).",
        },
      },
      recentFailures: recentFailures || [],
      checkedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("System health error:", err);
    return c.json({ error: err.message || "Failed to inspect system health" }, 500);
  }
});

Deno.serve(app.fetch);
