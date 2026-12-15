import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { AlertSnackbarProps } from "../components/ui/AlertSnackbar";
import { WhereWhatPair } from "maxun-core";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { getStoredRuns, getStoredRecordings } from "../api/storage";
import { OutputFormats } from "../constants/outputFormats";

const createDataCacheClient = () => new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      gcTime: 5 * 60 * 1000,
      retry: 2,
      retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30000),
    }
  }
});

const dataCacheKeys = {
  runs: ['cached-runs'] as const,
  // Kept under a separate prefix so invalidating runs never touches it.
  runsMeta: ['cached-runs-meta'] as const,
  recordings: ['cached-recordings'] as const,
} as const;

interface RobotMeta {
    name: string;
    id: string;
    createdAt: string;
    pairs: number;
    updatedAt: string;
    params: any[];
    type?: 'extract' | 'scrape' | 'crawl' | 'search' | 'doc-extract' | 'doc-parse';
    url?: string;
    formats?: OutputFormats[];
    isLLM?: boolean;
}

interface RobotWorkflow {
    workflow: WhereWhatPair[];
}

interface ScheduleConfig {
    runEvery: number;
    runEveryUnit: 'MINUTES' | 'HOURS' | 'DAYS' | 'WEEKS' | 'MONTHS';
    startFrom: 'SUNDAY' | 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY';
    atTimeStart?: string;
    atTimeEnd?: string;
    timezone: string;
    lastRunAt?: Date;
    nextRunAt?: Date;
    cronExpression?: string;
}

export interface RobotSettings {
    id: string;
    userId?: number;
    recording_meta: RobotMeta;
    recording: RobotWorkflow;
    google_sheet_email?: string | null;
    google_sheet_name?: string | null;
    google_sheet_id?: string | null;
    google_access_token?: string | null;
    google_refresh_token?: string | null;
    schedule?: ScheduleConfig | null;
}

interface GlobalInfo {
  browserId: string | null;
  setBrowserId: (newId: string | null) => void;
  lastAction: string;
  setLastAction: (action: string) => void;
  notification: AlertSnackbarProps;
  notify: (severity: 'error' | 'warning' | 'info' | 'success', message: string) => void;
  closeNotify: () => void;
  isLogin: boolean;
  setIsLogin: (isLogin: boolean) => void;
  recordings: string[];
  setRecordings: (recordings: string[]) => void;
  rerenderRuns: boolean;
  setRerenderRuns: (rerenderRuns: boolean) => void;
  rerenderRobots: boolean;
  setRerenderRobots: (rerenderRuns: boolean) => void;
  recordingLength: number;
  setRecordingLength: (recordingLength: number) => void;
  recordingId: string | null;
  setRecordingId: (newId: string | null) => void;
  retrainRobotId: string | null;
  setRetrainRobotId: (newId: string | null) => void;
  recordingName: string;
  setRecordingName: (recordingName: string) => void;
  initialUrl: string;
  setInitialUrl: (initialUrl: string) => void;
  recordingUrl: string;
  setRecordingUrl: (recordingUrl: string) => void;
  currentWorkflowActionsState: {
    hasScrapeListAction: boolean;
    hasScreenshotAction: boolean;
    hasScrapeSchemaAction: boolean;
  };
  setCurrentWorkflowActionsState: (actionsState: {
    hasScrapeListAction: boolean;
    hasScreenshotAction: boolean;
    hasScrapeSchemaAction: boolean;
  }) => void;
  shouldResetInterpretationLog: boolean;
  resetInterpretationLog: () => void;
  currentTextActionId: string;
  setCurrentTextActionId: (actionId: string) => void;
  currentListActionId: string;
  setCurrentListActionId: (actionId: string) => void;
  currentScreenshotActionId: string;
  setCurrentScreenshotActionId: (actionId: string) => void;
  currentTextGroupName: string;
  setCurrentTextGroupName: (name: string) => void;
  isDOMMode: boolean;
  setIsDOMMode: (isDOMMode: boolean) => void;
  updateDOMMode: (isDOMMode: boolean) => void;
};

class GlobalInfoStore implements Partial<GlobalInfo> {
  browserId = null;
  lastAction = '';
  recordingLength = 0;
  notification: AlertSnackbarProps = {
    severity: 'info',
    message: '',
    isOpen: false,
  };
  recordingId = null;
  retrainRobotId = null;
  recordings: string[] = [];
  rerenderRuns = false;
  rerenderRobots = false;
  recordingName = '';
  initialUrl = 'https://';
  recordingUrl = 'https://';
  isLogin = false;
  currentWorkflowActionsState = {
    hasScrapeListAction: false,
    hasScreenshotAction: false,
    hasScrapeSchemaAction: false,
  };
  shouldResetInterpretationLog = false;
  currentTextActionId = '';
  currentListActionId = '';
  currentScreenshotActionId = '';
  currentTextGroupName = 'Text Data';
  isDOMMode = false;
};

const globalInfoStore = new GlobalInfoStore();
const globalInfoContext = createContext<GlobalInfo>(globalInfoStore as GlobalInfo);

export const useGlobalInfoStore = () => useContext(globalInfoContext);

/** Runs fetched per "Load more" click (server default page size). */
export const RUNS_PAGE_SIZE = 100;
/** Server-side cap on `limit` for GET /storage/runs. */
const RUNS_MAX_REQUEST = 200;

interface RunsMeta {
  totalCount: number;
  /** Number of rows loaded from the server (excludes optimistic rows). */
  loadedCount: number;
}

/** Fetches `count` runs starting at `offset`, in chunks the server accepts. */
const fetchRunsRange = async (count: number, offset: number) => {
  const runs: any[] = [];
  let totalCount: number | undefined;
  while (runs.length < count) {
    const limit = Math.min(RUNS_MAX_REQUEST, count - runs.length);
    const batch = await getStoredRuns({ limit, offset: offset + runs.length });
    if (!batch) return null;
    if (typeof (batch as any).totalCount === 'number') totalCount = (batch as any).totalCount;
    runs.push(...batch);
    if (batch.length < limit) break;
  }
  return { runs, totalCount: totalCount ?? offset + runs.length };
};


export const useCachedRuns = () => {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: dataCacheKeys.runs,
    queryFn: async () => {
       const metaKey = [...dataCacheKeys.runsMeta];
      // Keep however many runs the user already loaded via "Load more" across refetches.
      const previous = queryClient.getQueryData<RunsMeta>(metaKey);
      const wanted = Math.max(RUNS_PAGE_SIZE, previous?.loadedCount ?? 0);
      const result = await fetchRunsRange(wanted, 0);
      if (!result) throw new Error('Failed to fetch runs data');
      queryClient.setQueryData<RunsMeta>(metaKey, {
        totalCount: result.totalCount,
        loadedCount: result.runs.length,
      });

      const runs = await getStoredRuns();
      if (!runs) throw new Error('Failed to fetch runs data');
      return runs.map((run: any, index: number) => ({ id: index, ...run }));
    },
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
    retry: 2,
  });
};

/**
 * Total run count reported by the server plus a "load more" action that fetches
 * the next page and appends it to the cached runs list.
 */
export const useRunsPagination = () => {
  const queryClient = useQueryClient();
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const metaKey = useMemo(() => [...dataCacheKeys.runsMeta, ], []);

  // Read-only observer of the meta entry written by useCachedRuns / loadMore.
  const { data: meta } = useQuery<RunsMeta | null>({
    queryKey: metaKey,
    queryFn: () => queryClient.getQueryData<RunsMeta>(metaKey) ?? null,
    enabled: false,
    gcTime: 5 * 60 * 1000,
  });

  const loadMore = useCallback(async () => {
    const current = queryClient.getQueryData<RunsMeta>(metaKey);
    if (!current || isLoadingMore) return null;
    setIsLoadingMore(true);
    try {
      const result = await fetchRunsRange(RUNS_PAGE_SIZE, current.loadedCount);
      if (!result) return false;
      queryClient.setQueryData([...dataCacheKeys.runs], (oldData: any[] | undefined) => {
        const existing = oldData ?? [];
        // New runs created since the first page shift offsets; drop the overlap.
        const seen = new Set(existing.map((r: any) => r.runId));
        const merged = [...existing, ...result.runs.filter((r: any) => !seen.has(r.runId))];
        return merged.map((run: any, index: number) => ({ ...run, id: index }));
      });
      queryClient.setQueryData<RunsMeta>(metaKey, {
        totalCount: result.totalCount,
        loadedCount: current.loadedCount + result.runs.length,
      });
      return true;
    } finally {
      setIsLoadingMore(false);
    }
  }, [isLoadingMore, metaKey, queryClient]);

  const totalCount = meta?.totalCount;
  const loadedCount = meta?.loadedCount ?? 0;
  return {
    totalCount,
    loadedCount,
    hasMore: totalCount !== undefined && loadedCount < totalCount,
    isLoadingMore,
    loadMore,
  };
};

export const useCacheInvalidation = () => {
  const queryClient = useQueryClient();

  const invalidateRuns = () => {
    queryClient.invalidateQueries({ queryKey: dataCacheKeys.runs });
  };

  const invalidateRecordings = () => {
    queryClient.invalidateQueries({ queryKey: dataCacheKeys.recordings });
  };

  const updateOptimisticRun = (newRun: any, oldRunId?: string) => {
    queryClient.setQueryData(dataCacheKeys.runs, (oldData: any) => {
      if (!oldData) return [{ id: 0, ...newRun }];
      const runToMatch = oldRunId || newRun.runId;
      const existingIndex = oldData.findIndex((r: any) => r.runId === runToMatch);

      if (existingIndex !== -1) {
        const newData = [...oldData];
        newData[existingIndex] = { ...newData[existingIndex], ...newRun };
        return newData;
      }

      return [{ id: oldData.length, ...newRun }, ...oldData];
    });
  };

  const addOptimisticRobot = (newRobot: any) => {
    queryClient.setQueryData(dataCacheKeys.recordings, (oldData: any) => {
      if (!oldData) return [newRobot];
      return [newRobot, ...oldData];
    });
  };

  const removeOptimisticRobot = (tempId: string) => {
    queryClient.setQueryData(dataCacheKeys.recordings, (oldData: any) => {
      if (!oldData) return [];
      return oldData.filter((robot: any) => robot.id !== tempId);
    });
  };

  const invalidateAllCache = () => {
    invalidateRuns();
    invalidateRecordings();
  };

  return {
    invalidateRuns,
    invalidateRecordings,
    updateOptimisticRun,
    addOptimisticRobot,
    removeOptimisticRobot,
    invalidateAllCache
  };
};

export const useCachedRecordings = () => {
  return useQuery({
    queryKey: dataCacheKeys.recordings,
    queryFn: async () => {
      const recordings = await getStoredRecordings();
      if (!recordings) throw new Error('Failed to fetch recordings data');
      return recordings;
    },
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
    retry: 2,
  });
};

export const GlobalInfoProvider = ({ children }: { children: JSX.Element }) => {
  const [browserId, setBrowserId] = useState<string | null>(globalInfoStore.browserId);
  const [lastAction, setLastAction] = useState<string>(globalInfoStore.lastAction);
  const [notification, setNotification] = useState<AlertSnackbarProps>(globalInfoStore.notification);
  const [recordings, setRecordings] = useState<string[]>(globalInfoStore.recordings);
  const [rerenderRuns, setRerenderRuns] = useState<boolean>(globalInfoStore.rerenderRuns);
  const [rerenderRobots, setRerenderRobots] = useState<boolean>(globalInfoStore.rerenderRobots);
  const [recordingLength, setRecordingLength] = useState<number>(globalInfoStore.recordingLength);
  const [recordingId, setRecordingId] = useState<string | null>(() => {
    try {
      const stored = sessionStorage.getItem('recordingId');
      return stored ? JSON.parse(stored) : globalInfoStore.recordingId;
    } catch {
      return globalInfoStore.recordingId;
    }
  });

  const setPersistedRecordingId = (newRecordingId: string | null) => {
    setRecordingId(newRecordingId);
    try {
      if (newRecordingId) {
        sessionStorage.setItem('recordingId', JSON.stringify(newRecordingId));
      } else {
        sessionStorage.removeItem('recordingId');
      }
    } catch (error) {
      console.warn('Failed to persist recordingId to sessionStorage:', error);
    }
  };
  const [retrainRobotId, setRetrainRobotId] = useState<string | null>(globalInfoStore.retrainRobotId);
  const [recordingName, setRecordingName] = useState<string>(globalInfoStore.recordingName);
  const [isLogin, setIsLogin] = useState<boolean>(globalInfoStore.isLogin);
  const [initialUrl, setInitialUrl] = useState<string>(globalInfoStore.initialUrl);
  const [recordingUrl, setRecordingUrl] = useState<string>(globalInfoStore.recordingUrl);
  const [currentWorkflowActionsState, setCurrentWorkflowActionsState] = useState(globalInfoStore.currentWorkflowActionsState);
  const [shouldResetInterpretationLog, setShouldResetInterpretationLog] = useState<boolean>(globalInfoStore.shouldResetInterpretationLog);
  const [currentTextActionId, setCurrentTextActionId] = useState<string>('');
  const [currentListActionId, setCurrentListActionId] = useState<string>('');
  const [currentScreenshotActionId, setCurrentScreenshotActionId] = useState<string>('');
  const [currentTextGroupName, setCurrentTextGroupName] = useState<string>('Text Data');
  const [isDOMMode, setIsDOMMode] = useState<boolean>(globalInfoStore.isDOMMode);

  const notify = (severity: 'error' | 'warning' | 'info' | 'success', message: string) => {
    setNotification({ severity, message, isOpen: true });
  }

  const closeNotify = () => {
    setNotification(globalInfoStore.notification);
  }

  const setBrowserIdWithValidation = (browserId: string | null) => {
    setBrowserId(browserId);
    if (!browserId) {
      setRecordingLength(0);
    }
  }

  const resetInterpretationLog = () => {
    setShouldResetInterpretationLog(true);
    setTimeout(() => {
      setShouldResetInterpretationLog(false);
    }, 100);
  }

  const updateDOMMode = (mode: boolean) => {
    setIsDOMMode(mode);
  }

  const [dataCacheClient] = useState(() => createDataCacheClient());

  return (
    <QueryClientProvider client={dataCacheClient}>
      <globalInfoContext.Provider
        value={{
        browserId,
        setBrowserId: setBrowserIdWithValidation,
        lastAction,
        setLastAction,
        notification,
        notify,
        closeNotify,
        recordings,
        setRecordings,
        rerenderRuns,
        setRerenderRuns,
        rerenderRobots,
        setRerenderRobots,
        recordingLength,
        setRecordingLength,
        recordingId,
        setRecordingId: setPersistedRecordingId,
        retrainRobotId,
        setRetrainRobotId,
        recordingName,
        setRecordingName,
        initialUrl,
        setInitialUrl,
        recordingUrl,
        setRecordingUrl,
        isLogin,
        setIsLogin,
        currentWorkflowActionsState,
        setCurrentWorkflowActionsState,
        shouldResetInterpretationLog,
        resetInterpretationLog,
        currentTextActionId,
        setCurrentTextActionId,
        currentListActionId,
        setCurrentListActionId,
        currentScreenshotActionId,
        setCurrentScreenshotActionId,
        currentTextGroupName,
        setCurrentTextGroupName,
        isDOMMode,
        setIsDOMMode,
        updateDOMMode,
        }}
      >
        {children}
      </globalInfoContext.Provider>
    </QueryClientProvider>
  );
};
