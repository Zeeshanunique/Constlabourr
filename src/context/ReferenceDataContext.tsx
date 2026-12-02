import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppContext } from './AppContext';
import { projectId } from '@/utils/supabase/info';

const BASE_URL = `https://${projectId}.supabase.co/functions/v1/make-server-689d7d60`;

export interface SiteRecord {
  id: string;
  name: string;
  address: string;
  location?: string;
  startDate?: string;
  endDate?: string;
  foremanId?: string;
  status?: string;
  [key: string]: any;
}

export interface WorkerRecord {
  id: string;
  name: string;
  phone: string;
  email: string;
  skillLevel: string;
  dailyWage: number;
  overtimeRate?: number;
  messCharge?: number;
  status: string;
  siteId?: string;
  siteName?: string;
  aadhaar?: string;
  aadhaarHash?: string;
  upiId?: string;
  bankDetails?: {
    accountNumber?: string;
    ifscCode?: string;
    bankName?: string;
  };
  [key: string]: any;
}

export interface ForemanRecord {
  id: string;
  name: string;
  email?: string | null;
  phone: string;
  siteId?: string | null;
  siteName?: string | null;
  [key: string]: any;
}

export interface FetchResult<T> {
  ok: boolean;
  data: T[];
  error?: string;
}

export interface EnsureOptions {
  force?: boolean;
}

interface ReferenceDataContextType {
  sites: SiteRecord[];
  workers: WorkerRecord[];
  foremen: ForemanRecord[];
  sitesLoaded: boolean;
  workersLoaded: boolean;
  foremenLoaded: boolean;
  loadingSites: boolean;
  loadingWorkers: boolean;
  loadingForemen: boolean;
  sitesError: string | null;
  workersError: string | null;
  foremenError: string | null;
  ensureSites: (options?: EnsureOptions) => Promise<FetchResult<SiteRecord>>;
  ensureWorkers: (options?: EnsureOptions) => Promise<FetchResult<WorkerRecord>>;
  ensureForemen: (options?: EnsureOptions) => Promise<FetchResult<ForemanRecord>>;
  refreshSites: () => Promise<FetchResult<SiteRecord>>;
  refreshWorkers: () => Promise<FetchResult<WorkerRecord>>;
  refreshForemen: () => Promise<FetchResult<ForemanRecord>>;
  upsertSite: (site: SiteRecord, prevForemanId?: string) => void;
  removeSite: (siteId: string) => void;
  upsertForeman: (foreman: ForemanRecord, prevSiteId?: string | null) => void;
  removeForeman: (foremanId: string) => void;
  upsertWorker: (worker: WorkerRecord) => void;
  removeWorker: (workerId: string) => void;
  attendanceRevision: number;
  markAttendanceDirty: () => void;
  invalidate: (targets?: Array<'sites' | 'workers' | 'foremen'>) => void;
  clearCache: () => void;
}

const ReferenceDataContext = createContext<ReferenceDataContextType | null>(null);

function normalizeSite(raw: any): SiteRecord {
  const foremanId = raw?.foremanId ?? raw?.foreman_id ?? undefined;
  return {
    ...raw,
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? ''),
    address: String(raw?.address ?? raw?.location ?? ''),
    foremanId: foremanId ? String(foremanId) : undefined,
  };
}

function normalizeWorker(raw: any): WorkerRecord {
  const siteId = raw?.siteId ?? raw?.site_id ?? undefined;
  const upiRaw = raw?.upiId ?? raw?.upi_id ?? '';
  const overtimeRaw = raw?.overtimeRate ?? raw?.overtime_rate;
  return {
    ...raw,
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? ''),
    phone: String(raw?.phone ?? ''),
    email: String(raw?.email ?? ''),
    skillLevel: String(raw?.skillLevel ?? raw?.skill_level ?? 'unskilled'),
    dailyWage: Number(raw?.dailyWage ?? raw?.daily_wage ?? 0),
    overtimeRate: overtimeRaw !== undefined && overtimeRaw !== null ? Number(overtimeRaw) : undefined,
    messCharge: Number(raw?.messCharge ?? raw?.mess_charge ?? 0),
    status: String(raw?.status ?? 'active'),
    siteId: siteId ? String(siteId) : undefined,
    upiId: typeof upiRaw === 'string' && upiRaw.trim() ? upiRaw.trim() : undefined,
  };
}

function normalizeForeman(raw: any): ForemanRecord {
  const siteId = raw?.siteId ?? raw?.site_id ?? null;
  const siteName = raw?.siteName ?? raw?.site_name ?? null;
  return {
    ...raw,
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? ''),
    email: raw?.email ?? null,
    phone: String(raw?.phone ?? ''),
    siteId: siteId ? String(siteId) : null,
    siteName: siteName ? String(siteName) : null,
  };
}

interface ReferenceDataProviderProps {
  accessToken: string | null;
  userId?: string | null;
  children: React.ReactNode;
}

export function ReferenceDataProvider({
  accessToken,
  userId,
  children,
}: ReferenceDataProviderProps) {
  const appContext = useContext(AppContext);
  const handleUnauthorized = appContext?.handleUnauthorized;
  const handleUnauthorizedRef = useRef(handleUnauthorized);
  handleUnauthorizedRef.current = handleUnauthorized;

  const [sites, setSites] = useState<SiteRecord[]>([]);
  const [workers, setWorkers] = useState<WorkerRecord[]>([]);
  const [foremenRaw, setForemenRaw] = useState<ForemanRecord[]>([]);

  const [sitesLoaded, setSitesLoaded] = useState(false);
  const [workersLoaded, setWorkersLoaded] = useState(false);
  const [foremenLoaded, setForemenLoaded] = useState(false);

  const [loadingSites, setLoadingSites] = useState(false);
  const [loadingWorkers, setLoadingWorkers] = useState(false);
  const [loadingForemen, setLoadingForemen] = useState(false);

  const [sitesError, setSitesError] = useState<string | null>(null);
  const [workersError, setWorkersError] = useState<string | null>(null);
  const [foremenError, setForemenError] = useState<string | null>(null);
  const [attendanceRevision, setAttendanceRevision] = useState(1);

  const activeUserKey = accessToken && userId ? userId : '';
  const [trackedUserKey, setTrackedUserKey] = useState(activeUserKey);

  const sessionKeyRef = useRef(activeUserKey);
  sessionKeyRef.current = activeUserKey;

  const accessTokenRef = useRef(accessToken);
  accessTokenRef.current = accessToken;

  const sitesRef = useRef<SiteRecord[]>(sites);
  sitesRef.current = sites;

  const workersRef = useRef<WorkerRecord[]>(workers);
  workersRef.current = workers;

  const foremenRef = useRef<ForemanRecord[]>(foremenRaw);
  foremenRef.current = foremenRaw;

  const loadedRef = useRef({ sites: false, workers: false, foremen: false });
  const dirtyRef = useRef({ sites: false, workers: false, foremen: false });
  const inFlightRef = useRef<{
    sites?: Promise<FetchResult<SiteRecord>>;
    workers?: Promise<FetchResult<WorkerRecord>>;
    foremen?: Promise<FetchResult<ForemanRecord>>;
  }>({});

  const clearCache = useCallback(() => {
    loadedRef.current = { sites: false, workers: false, foremen: false };
    dirtyRef.current = { sites: false, workers: false, foremen: false };
    inFlightRef.current = {};
    sitesRef.current = [];
    workersRef.current = [];
    foremenRef.current = [];
    setSites([]);
    setWorkers([]);
    setForemenRaw([]);
    setSitesLoaded(false);
    setWorkersLoaded(false);
    setForemenLoaded(false);
    setLoadingSites(false);
    setLoadingWorkers(false);
    setLoadingForemen(false);
    setSitesError(null);
    setWorkersError(null);
    setForemenError(null);
    setAttendanceRevision(1);
  }, []);

  // Reset cache synchronously during render when user session changes (login/logout/switch)
  // so child effects never race with a post-commit cache clear, while keeping cache across token refreshes.
  if (trackedUserKey !== activeUserKey) {
    setTrackedUserKey(activeUserKey);
    clearCache();
  }

  const fetchCollection = useCallback(
    async <T,>(config: {
      key: 'sites' | 'workers' | 'foremen';
      endpoint: string;
      responseKey: string;
      normalize: (raw: any) => T;
      dataRef: React.MutableRefObject<T[]>;
      setData: React.Dispatch<React.SetStateAction<T[]>>;
      setLoaded: React.Dispatch<React.SetStateAction<boolean>>;
      setLoading: React.Dispatch<React.SetStateAction<boolean>>;
      setError: React.Dispatch<React.SetStateAction<string | null>>;
      force?: boolean;
    }): Promise<FetchResult<T>> => {
      const {
        key,
        endpoint,
        responseKey,
        normalize,
        dataRef,
        setData,
        setLoaded,
        setLoading,
        setError,
        force = false,
      } = config;

      const token = accessTokenRef.current;
      if (!token) {
        return { ok: false, data: [], error: 'Not authenticated' };
      }

      if (!force && loadedRef.current[key] && !dirtyRef.current[key]) {
        return { ok: true, data: dataRef.current };
      }

      const existing = inFlightRef.current[key] as Promise<FetchResult<T>> | undefined;
      if (existing) {
        return existing;
      }

      const requestSessionKey = sessionKeyRef.current;
      setLoading(true);
      setError(null);

      let request!: Promise<FetchResult<T>>;
      request = (async (): Promise<FetchResult<T>> => {
        try {
          const response = await fetch(`${BASE_URL}/${endpoint}`, {
            headers: { Authorization: `Bearer ${token}` },
          });

          if (sessionKeyRef.current !== requestSessionKey) {
            return { ok: false, data: [] };
          }

          if (response.status === 401) {
            handleUnauthorizedRef.current?.();
            const message = `Authentication failed (${response.status})`;
            setError(message);
            return { ok: false, data: dataRef.current, error: message };
          }

          const data = await response.json();
          if (!response.ok) {
            const message = data?.error || `Failed to fetch ${key}`;
            setError(message);
            return { ok: false, data: dataRef.current, error: message };
          }

          const rawList = data?.[responseKey];
          const normalized = Array.isArray(rawList) ? rawList.map(normalize) : [];

          if (sessionKeyRef.current !== requestSessionKey) {
            return { ok: false, data: [] };
          }

          dataRef.current = normalized;
          loadedRef.current[key] = true;
          dirtyRef.current[key] = false;
          setData(normalized);
          setLoaded(true);
          return { ok: true, data: normalized };
        } catch (err: any) {
          if (sessionKeyRef.current !== requestSessionKey) {
            return { ok: false, data: [] };
          }
          const message = err?.message || `Failed to load ${key}`;
          console.error(`ReferenceDataContext ${endpoint} error:`, err);
          setError(message);
          return { ok: false, data: dataRef.current, error: message };
        } finally {
          if (inFlightRef.current[key] === request) {
            inFlightRef.current[key] = undefined;
          }
          if (sessionKeyRef.current === requestSessionKey) {
            setLoading(false);
          }
        }
      })();

      inFlightRef.current[key] = request as any;
      return request;
    },
    []
  );

  const ensureSites = useCallback(
    (options?: EnsureOptions) =>
      fetchCollection<SiteRecord>({
        key: 'sites',
        endpoint: 'sites',
        responseKey: 'sites',
        normalize: normalizeSite,
        dataRef: sitesRef,
        setData: setSites,
        setLoaded: setSitesLoaded,
        setLoading: setLoadingSites,
        setError: setSitesError,
        force: options?.force,
      }),
    [fetchCollection]
  );

  const ensureWorkers = useCallback(
    (options?: EnsureOptions) =>
      fetchCollection<WorkerRecord>({
        key: 'workers',
        endpoint: 'workers',
        responseKey: 'workers',
        normalize: normalizeWorker,
        dataRef: workersRef,
        setData: setWorkers,
        setLoaded: setWorkersLoaded,
        setLoading: setLoadingWorkers,
        setError: setWorkersError,
        force: options?.force,
      }),
    [fetchCollection]
  );

  const ensureForemen = useCallback(
    (options?: EnsureOptions) =>
      fetchCollection<ForemanRecord>({
        key: 'foremen',
        endpoint: 'foremen',
        responseKey: 'foremen',
        normalize: normalizeForeman,
        dataRef: foremenRef,
        setData: setForemenRaw,
        setLoaded: setForemenLoaded,
        setLoading: setLoadingForemen,
        setError: setForemenError,
        force: options?.force,
      }),
    [fetchCollection]
  );

  const refreshSites = useCallback(() => ensureSites({ force: true }), [ensureSites]);
  const refreshWorkers = useCallback(() => ensureWorkers({ force: true }), [ensureWorkers]);
  const refreshForemen = useCallback(() => ensureForemen({ force: true }), [ensureForemen]);

  const upsertSite = useCallback((site: SiteRecord, prevForemanId?: string) => {
    const nextSite = normalizeSite(site);
    setSites((prev) => {
      const exists = prev.some((s) => s.id === nextSite.id);
      const updated = exists
        ? prev.map((s) => (s.id === nextSite.id ? { ...s, ...nextSite } : s))
        : [nextSite, ...prev];
      sitesRef.current = updated;
      return updated;
    });
    loadedRef.current.sites = true;
    dirtyRef.current.sites = false;
    setSitesLoaded(true);

    // Keep in-memory foreman site assignments in sync with backend PUT/POST /sites
    if (loadedRef.current.foremen) {
      setForemenRaw((prev) => {
        const updated = prev.map((f) => {
          if (nextSite.foremanId && f.id === nextSite.foremanId) {
            return { ...f, siteId: nextSite.id, siteName: nextSite.name };
          }
          if (
            (f.siteId === nextSite.id || (prevForemanId && f.id === prevForemanId)) &&
            f.id !== nextSite.foremanId
          ) {
            return { ...f, siteId: null, siteName: null };
          }
          return f;
        });
        foremenRef.current = updated;
        return updated;
      });
    }
  }, []);

  const removeSite = useCallback((siteId: string) => {
    setSites((prev) => {
      const updated = prev.filter((s) => s.id !== siteId);
      sitesRef.current = updated;
      return updated;
    });
    setForemenRaw((prev) => {
      const updated = prev.map((f) =>
        f.siteId === siteId ? { ...f, siteId: null, siteName: null } : f
      );
      foremenRef.current = updated;
      return updated;
    });
    setWorkers((prev) => {
      const updated = prev.map((w) =>
        w.siteId === siteId ? { ...w, siteId: undefined, siteName: undefined } : w
      );
      workersRef.current = updated;
      return updated;
    });
  }, []);

  const upsertForeman = useCallback((foreman: ForemanRecord, prevSiteId?: string | null) => {
    const nextForeman = normalizeForeman(foreman);
    setForemenRaw((prev) => {
      const exists = prev.some((f) => f.id === nextForeman.id);
      const updated = exists
        ? prev.map((f) => (f.id === nextForeman.id ? { ...f, ...nextForeman } : f))
        : [nextForeman, ...prev];
      foremenRef.current = updated;
      return updated;
    });
    loadedRef.current.foremen = true;
    dirtyRef.current.foremen = false;
    setForemenLoaded(true);

    // Keep site.foremanId synced when assigning a foreman to an unassigned site or moving away
    if (loadedRef.current.sites) {
      setSites((prev) => {
        const updated = prev.map((s) => {
          if (prevSiteId && prevSiteId !== nextForeman.siteId && s.id === prevSiteId && s.foremanId === nextForeman.id) {
            return { ...s, foremanId: undefined };
          }
          if (nextForeman.siteId && s.id === nextForeman.siteId && !s.foremanId) {
            return { ...s, foremanId: nextForeman.id };
          }
          return s;
        });
        sitesRef.current = updated;
        return updated;
      });
    }
  }, []);

  const removeForeman = useCallback((foremanId: string) => {
    setForemenRaw((prev) => {
      const updated = prev.filter((f) => f.id !== foremanId);
      foremenRef.current = updated;
      return updated;
    });
    setSites((prev) => {
      const updated = prev.map((s) =>
        s.foremanId === foremanId ? { ...s, foremanId: undefined } : s
      );
      sitesRef.current = updated;
      return updated;
    });
  }, []);

  const upsertWorker = useCallback((worker: WorkerRecord) => {
    const nextWorker = normalizeWorker(worker);
    setWorkers((prev) => {
      const exists = prev.some((w) => w.id === nextWorker.id);
      const updated = exists
        ? prev.map((w) => (w.id === nextWorker.id ? { ...w, ...nextWorker } : w))
        : [nextWorker, ...prev];
      workersRef.current = updated;
      return updated;
    });
    loadedRef.current.workers = true;
    dirtyRef.current.workers = false;
    setWorkersLoaded(true);
  }, []);

  const removeWorker = useCallback((workerId: string) => {
    setWorkers((prev) => {
      const updated = prev.filter((w) => w.id !== workerId);
      workersRef.current = updated;
      return updated;
    });
  }, []);

  const markAttendanceDirty = useCallback(() => {
    setAttendanceRevision((v) => v + 1);
  }, []);

  const invalidate = useCallback((targets?: Array<'sites' | 'workers' | 'foremen'>) => {
    const list = targets ?? (['sites', 'workers', 'foremen'] as const);
    for (const key of list) {
      dirtyRef.current[key] = true;
    }
  }, []);

  const siteNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sites) {
      map.set(s.id, s.name);
    }
    return map;
  }, [sites]);

  const foremen = useMemo(() => {
    return foremenRaw.map((f) => ({
      ...f,
      siteName: (f.siteId ? siteNameById.get(f.siteId) : null) ?? f.siteName ?? null,
    }));
  }, [foremenRaw, siteNameById]);

  const value = useMemo<ReferenceDataContextType>(
    () => ({
      sites,
      workers,
      foremen,
      sitesLoaded,
      workersLoaded,
      foremenLoaded,
      loadingSites,
      loadingWorkers,
      loadingForemen,
      sitesError,
      workersError,
      foremenError,
      ensureSites,
      ensureWorkers,
      ensureForemen,
      refreshSites,
      refreshWorkers,
      refreshForemen,
      upsertSite,
      removeSite,
      upsertForeman,
      removeForeman,
      upsertWorker,
      removeWorker,
      attendanceRevision,
      markAttendanceDirty,
      invalidate,
      clearCache,
    }),
    [
      sites,
      workers,
      foremen,
      sitesLoaded,
      workersLoaded,
      foremenLoaded,
      loadingSites,
      loadingWorkers,
      loadingForemen,
      sitesError,
      workersError,
      foremenError,
      ensureSites,
      ensureWorkers,
      ensureForemen,
      refreshSites,
      refreshWorkers,
      refreshForemen,
      upsertSite,
      removeSite,
      upsertForeman,
      removeForeman,
      upsertWorker,
      removeWorker,
      attendanceRevision,
      markAttendanceDirty,
      invalidate,
      clearCache,
    ]
  );

  return (
    <ReferenceDataContext.Provider value={value}>
      {children}
    </ReferenceDataContext.Provider>
  );
}

export function useReferenceData(): ReferenceDataContextType {
  const ctx = useContext(ReferenceDataContext);
  if (!ctx) {
    throw new Error('useReferenceData must be used within a ReferenceDataProvider');
  }
  return ctx;
}
