export interface CspViolationRecord {
  timestamp: number;
  directive: string;
  blockedURI: string;
  sourceFile?: string;
}

export interface AuthTraceEntry {
  timestamp: number;
  stage: string;
}

export type AuthFlowKind = 'popup' | 'redirect' | null;

export interface AuthRuntimeEnvironment {
  isStandalonePwa: boolean;
  isInIframe: boolean;
  isIos: boolean;
  isMobile: boolean;
  isOnline: boolean;
  hostname: string;
  origin: string;
  modeLabel: string;
}

export interface AuthDiagnosticsSnapshot {
  cspViolations: CspViolationRecord[];
  runtimeErrors: string[];
  trace: AuthTraceEntry[];
  lastUpdated: number;
  attemptId: number;
  authStartedAt: number | null;
  activeFlow: AuthFlowKind;
  isStalled: boolean;
  environment: AuthRuntimeEnvironment;
}

const MAX_ITEMS = 25;

let cspViolations: CspViolationRecord[] = [];
let runtimeErrors: string[] = [];
let trace: AuthTraceEntry[] = [];
let lastUpdated = Date.now();
let currentAttemptId = 0;
let authStartedAt: number | null = null;
let activeFlow: AuthFlowKind = null;
let isStalled = false;
const listeners = new Set<() => void>();
let listenersAttached = false;
let activeAbortController: AbortController | null = null;

export function detectAuthEnvironment(): AuthRuntimeEnvironment {
  if (typeof window === 'undefined') {
    return {
      isStandalonePwa: false,
      isInIframe: false,
      isIos: false,
      isMobile: false,
      isOnline: true,
      hostname: '',
      origin: '',
      modeLabel: 'Browser Tab'
    };
  }

  let isStandalonePwa = false;
  try {
    isStandalonePwa =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: minimal-ui)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
  } catch {
    isStandalonePwa = false;
  }

  let isInIframe = false;
  try {
    isInIframe = window.self !== window.top;
  } catch {
    isInIframe = true;
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const platform = typeof navigator !== 'undefined' ? navigator.platform : '';
  const maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0;

  const isIos =
    /iphone|ipad|ipod/i.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1);
  const isMobile = isIos || /android|mobile/i.test(ua);
  const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  const hostname = window.location.hostname || '';
  const origin = window.location.origin || '';

  const modeLabel = isStandalonePwa
    ? 'Standalone PWA'
    : isInIframe
    ? 'Embedded Iframe'
    : 'Browser Tab';

  return {
    isStandalonePwa,
    isInIframe,
    isIos,
    isMobile,
    isOnline,
    hostname,
    origin,
    modeLabel
  };
}

function notify(): void {
  lastUpdated = Date.now();
  listeners.forEach(fn => {
    try {
      fn();
    } catch {
      // Ignore subscriber errors
    }
  });
}

function attachGlobalListeners(): void {
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  listenersAttached = true;

  document.addEventListener('securitypolicyviolation', (ev: SecurityPolicyViolationEvent) => {
    const directive = ev.effectiveDirective || ev.violatedDirective || 'unknown';
    const rawUri = ev.blockedURI || 'inline';
    // Strip query parameters/fragments so no sensitive tokens ever enter UI diagnostics
    let cleanUri = rawUri;
    try {
      if (rawUri.startsWith('http://') || rawUri.startsWith('https://')) {
        const u = new URL(rawUri);
        cleanUri = `${u.origin}${u.pathname}`;
      }
    } catch {
      // Keep original safe string
    }

    const record: CspViolationRecord = {
      timestamp: Date.now(),
      directive,
      blockedURI: cleanUri,
      sourceFile: ev.sourceFile ? ev.sourceFile.split('?')[0] : undefined
    };

    const duplicate = cspViolations.some(
      v => v.directive === record.directive && v.blockedURI === record.blockedURI && Date.now() - v.timestamp < 5000
    );
    if (!duplicate) {
      cspViolations = [...cspViolations.slice(-(MAX_ITEMS - 1)), record];
      trace = [
        ...trace.slice(-(MAX_ITEMS - 1)),
        { timestamp: Date.now(), stage: `CSP blocked [${record.directive}]: ${record.blockedURI}` }
      ];
      notify();
    }
  });

  window.addEventListener('error', (ev: ErrorEvent) => {
    const msg = ev.message || (ev.error && ev.error.message) || '';
    if (!msg) return;
    // Ignore benign ResizeObserver warnings or Vite HMR noise
    if (msg.includes('ResizeObserver')) return;
    const formatted = `${msg}${ev.filename ? ` (${ev.filename.split('?')[0].split('/').pop()}:${ev.lineno})` : ''}`;
    if (!runtimeErrors.includes(formatted)) {
      runtimeErrors = [...runtimeErrors.slice(-(MAX_ITEMS - 1)), formatted];
      notify();
    }
  });

  window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
    const reason = ev.reason;
    const msg =
      typeof reason === 'string'
        ? reason
        : reason?.message || reason?.code || '';
    if (!msg) return;
    const formatted = reason?.code ? `[${reason.code}] ${msg}` : msg;
    if (!runtimeErrors.includes(formatted)) {
      runtimeErrors = [...runtimeErrors.slice(-(MAX_ITEMS - 1)), formatted];
      notify();
    }
  });
}

attachGlobalListeners();

export function initAuthDiagnostics(): void {
  attachGlobalListeners();
}

export function beginAuthAttempt(
  initialStage?: string,
  flow: AuthFlowKind = null
): { attemptId: number; signal: AbortSignal } {
  attachGlobalListeners();
  if (activeAbortController) {
    try {
      activeAbortController.abort('superseded');
    } catch {
      // Ignore
    }
  }
  activeAbortController = new AbortController();
  currentAttemptId += 1;
  authStartedAt = Date.now();
  activeFlow = flow;
  isStalled = false;
  cspViolations = [];
  runtimeErrors = [];
  trace = initialStage ? [{ timestamp: Date.now(), stage: initialStage }] : [];
  notify();
  return { attemptId: currentAttemptId, signal: activeAbortController.signal };
}

export function getCurrentAuthAttemptId(): number {
  return currentAttemptId;
}

export function isCurrentAuthAttempt(attemptId: number): boolean {
  return attemptId === currentAttemptId;
}

export function setAuthAttemptFlow(flow: AuthFlowKind, attemptId?: number): void {
  if (attemptId !== undefined && attemptId !== currentAttemptId) return;
  activeFlow = flow;
  notify();
}

export function markAuthStalled(attemptId?: number): void {
  if (attemptId !== undefined && attemptId !== currentAttemptId) return;
  if (!isStalled) {
    isStalled = true;
    notify();
  }
}

export function finishAuthAttempt(attemptId?: number): void {
  if (attemptId !== undefined && attemptId !== currentAttemptId) return;
  authStartedAt = null;
  activeFlow = null;
  isStalled = false;
  activeAbortController = null;
  notify();
}

export function cancelActiveAuthAttempt(reason = 'Annulé par l’utilisateur'): number {
  attachGlobalListeners();
  if (activeAbortController) {
    try {
      activeAbortController.abort(reason);
    } catch {
      // Ignore
    }
    activeAbortController = null;
  }
  currentAttemptId += 1;
  authStartedAt = null;
  activeFlow = null;
  isStalled = false;
  trace = [...trace.slice(-(MAX_ITEMS - 1)), { timestamp: Date.now(), stage: reason }];
  notify();
  return currentAttemptId;
}

export function clearAuthTrace(initialStage?: string): void {
  attachGlobalListeners();
  cspViolations = [];
  runtimeErrors = [];
  isStalled = false;
  trace = initialStage ? [{ timestamp: Date.now(), stage: initialStage }] : [];
  notify();
}

export function recordAuthTrace(stage: string, attemptId?: number): void {
  if (attemptId !== undefined && attemptId !== currentAttemptId) return;
  attachGlobalListeners();
  trace = [...trace.slice(-(MAX_ITEMS - 1)), { timestamp: Date.now(), stage }];
  notify();
}

export function getAuthDiagnosticsSnapshot(): AuthDiagnosticsSnapshot {
  return {
    cspViolations: [...cspViolations],
    runtimeErrors: [...runtimeErrors],
    trace: [...trace],
    lastUpdated,
    attemptId: currentAttemptId,
    authStartedAt,
    activeFlow,
    isStalled,
    environment: detectAuthEnvironment()
  };
}

export function subscribeAuthDiagnostics(cb: () => void): () => void {
  attachGlobalListeners();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function formatCspSummary(): string | null {
  if (cspViolations.length === 0) return null;
  const lines = cspViolations.map(v => `• [${v.directive}] ${v.blockedURI}`);
  return `Blocage CSP détecté par le navigateur :\n${lines.join('\n')}`;
}

export function formatDiagnosticsSummary(): string {
  const parts: string[] = [];
  const env = detectAuthEnvironment();
  parts.push(
    [
      `Environment: ${env.modeLabel}`,
      `Standalone PWA: ${env.isStandalonePwa}`,
      `Iframe: ${env.isInIframe}`,
      `iOS: ${env.isIos}`,
      `Online: ${env.isOnline}`,
      `Host: ${env.hostname || 'unknown'}`,
      `Flow: ${activeFlow || 'none'}`
    ].join(' | ')
  );
  if (cspViolations.length > 0) {
    parts.push('CSP violations:\n' + cspViolations.map(v => `  [${v.directive}] ${v.blockedURI}`).join('\n'));
  }
  if (runtimeErrors.length > 0) {
    parts.push('Runtime errors:\n' + runtimeErrors.map(e => `  ${e}`).join('\n'));
  }
  if (trace.length > 0) {
    const t0 = trace[0].timestamp;
    parts.push(
      'Connection trace:\n' +
        trace.map(t => `  +${((t.timestamp - t0) / 1000).toFixed(2)}s ${t.stage}`).join('\n')
    );
  }
  return parts.join('\n\n');
}
