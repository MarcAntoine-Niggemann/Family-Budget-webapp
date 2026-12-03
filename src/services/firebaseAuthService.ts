import {
  getAuth,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  onAuthStateChanged,
  GoogleAuthProvider,
  User,
  Auth
} from 'firebase/auth';
import { getOrInitFirestore, validateFirebaseConfigFields } from './firebaseSyncService';
import { FirebaseConfigEntity } from '../types';
import {
  detectAuthEnvironment,
  finishAuthAttempt,
  formatCspSummary,
  getCurrentAuthAttemptId,
  isCurrentAuthAttempt,
  markAuthStalled,
  recordAuthTrace,
  setAuthAttemptFlow
} from '../utils/authDiagnostics';

const PENDING_BYOB_STORAGE_KEY = 'fbv_pending_byob_config';
const POPUP_STALL_NOTICE_MS = 8_000;
const GAPI_LOAD_TIMEOUT_MS = 20_000;
const POPUP_HARD_TIMEOUT_MS = 120_000;

export interface AuthUserInfo {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  emailVerified?: boolean;
}

export interface PendingByobPayload {
  projectId: string;
  apiKey: string;
  applicationId: string;
  familyName: string;
  resetLocalData: boolean;
}

export interface SignInGoogleOptions {
  method?: 'auto' | 'popup' | 'redirect';
  attemptId?: number;
  signal?: AbortSignal;
  language?: 'fr' | 'en';
  onSlowPopup?: () => void;
  onBeforeRedirect?: () => Promise<void> | void;
}

export interface RedirectResolutionResult {
  user: AuthUserInfo | null;
  pendingByob: PendingByobPayload | null;
  error?: string;
}

let inFlightRedirectPromise: Promise<RedirectResolutionResult> | null = null;
let cachedRedirectUser: AuthUserInfo | null = null;
const prewarmedAuthInstances = new WeakSet<Auth>();

function parsePendingByobPayload(raw: string | null): PendingByobPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingByobPayload>;
    if (!parsed || typeof parsed.projectId !== 'string' || typeof parsed.apiKey !== 'string') {
      return null;
    }
    const validation = validateFirebaseConfigFields({
      projectId: parsed.projectId,
      apiKey: parsed.apiKey,
      applicationId: typeof parsed.applicationId === 'string' ? parsed.applicationId : ''
    });
    if (!validation.valid) {
      return null;
    }
    return {
      projectId: parsed.projectId.trim(),
      apiKey: parsed.apiKey.trim(),
      applicationId: typeof parsed.applicationId === 'string' ? parsed.applicationId.trim() : '',
      familyName:
        typeof parsed.familyName === 'string' && parsed.familyName.trim()
          ? parsed.familyName.trim().slice(0, 120)
          : 'Private Family Vault',
      resetLocalData: Boolean(parsed.resetLocalData)
    };
  } catch {
    return null;
  }
}

export function savePendingByobConfig(payload: PendingByobPayload): void {
  try {
    sessionStorage.setItem(PENDING_BYOB_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

export function peekPendingByobConfig(): PendingByobPayload | null {
  try {
    return parsePendingByobPayload(sessionStorage.getItem(PENDING_BYOB_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function consumePendingByobConfig(): PendingByobPayload | null {
  try {
    const raw = sessionStorage.getItem(PENDING_BYOB_STORAGE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(PENDING_BYOB_STORAGE_KEY);
    return parsePendingByobPayload(raw);
  } catch {
    clearPendingByobConfig();
    return null;
  }
}

export function clearPendingByobConfig(): void {
  cachedRedirectUser = null;
  inFlightRedirectPromise = null;
  try {
    sessionStorage.removeItem(PENDING_BYOB_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function consumeCachedRedirectUser(): AuthUserInfo | null {
  const user = cachedRedirectUser;
  cachedRedirectUser = null;
  return user;
}

export function peekCachedRedirectUser(): AuthUserInfo | null {
  return cachedRedirectUser;
}

/**
 * Returns true when the app origin differs from Firebase's `<projectId>.firebaseapp.com`
 * (e.g. GitHub Pages `*.github.io`, localhost, preview URLs). Modern browsers partition
 * third-party storage across origins, breaking Firebase's `signInWithRedirect` + `__/auth/iframe`.
 */
export function isCrossOriginAuthDomain(projectId?: string): boolean {
  if (typeof window === 'undefined') return false;
  const host = (window.location.hostname || '').toLowerCase();
  const cleanProject = (projectId || '').trim().toLowerCase();
  if (!host) return true;
  if (cleanProject) {
    return host !== `${cleanProject}.firebaseapp.com` && host !== `${cleanProject}.web.app`;
  }
  return !host.endsWith('.firebaseapp.com') && !host.endsWith('.web.app');
}

export function getOrInitAuth(config?: Partial<FirebaseConfigEntity>): Auth | null {
  const { app } = getOrInitFirestore(config);
  if (!app) return null;

  try {
    return getAuth(app);
  } catch (err) {
    console.warn('Failed to initialize Firebase Auth:', err);
    return null;
  }
}

/**
 * Proactively initializes Firebase Auth's `browserPopupRedirectResolver` (`gapi.iframes` + `__/auth/iframe`)
 * before the user clicks the Google button. On desktop browsers & PWAs Firebase does not init proactively,
 * so without prewarming, `signInWithPopup` burns user-activation awaiting `apis.google.com` + `iframe.ping()`
 * and gets blocked (`auth/popup-blocked`).
 */
export function prewarmGoogleAuth(config?: Partial<FirebaseConfigEntity>): void {
  if (typeof window === 'undefined') return;
  const projectId = config?.projectId?.trim() || '';
  const apiKey = config?.apiKey?.trim() || '';
  if (!projectId || !apiKey) return;

  const auth = getOrInitAuth(config);
  if (!auth || prewarmedAuthInstances.has(auth)) return;

  prewarmedAuthInstances.add(auth);
  try {
    const internalAuth = auth as unknown as {
      _popupRedirectResolver?: { _initialize?: (a: Auth) => Promise<unknown> };
    };
    const initFn = internalAuth._popupRedirectResolver?._initialize;
    if (typeof initFn === 'function') {
      void Promise.resolve(initFn.call(internalAuth._popupRedirectResolver, auth)).catch(() => {
        prewarmedAuthInstances.delete(auth);
      });
    }
  } catch {
    prewarmedAuthInstances.delete(auth);
  }
}

/**
 * Refreshes Firebase Auth state from IndexedDB persistence (e.g. when returning to a Standalone PWA
 * after signing in with Google in a dedicated browser tab).
 */
export async function refreshAuthSessionFromStorage(
  config?: Partial<FirebaseConfigEntity>
): Promise<AuthUserInfo | null> {
  const auth = getOrInitAuth(config);
  if (!auth) return null;

  try {
    const internalAuth = auth as unknown as { _onStorageEvent?: () => Promise<void> };
    if (typeof internalAuth._onStorageEvent === 'function') {
      await internalAuth._onStorageEvent();
    }
    await Promise.race([
      auth.authStateReady(),
      new Promise<void>(resolve => setTimeout(resolve, 2500))
    ]);
  } catch {
    // Ignore storage sync refresh errors
  }

  const fbUser = auth.currentUser;
  if (fbUser && fbUser.email && fbUser.emailVerified) {
    return {
      uid: fbUser.uid,
      email: fbUser.email,
      displayName: fbUser.displayName,
      photoURL: fbUser.photoURL,
      emailVerified: fbUser.emailVerified
    };
  }
  return null;
}

function withCspContext(message: string): string {
  const csp = formatCspSummary();
  return csp ? `${message}\n\n${csp}` : message;
}

function mapFirebaseAuthError(err: any, language: 'fr' | 'en' = 'fr'): string {
  const code = err?.code || '';
  const rawMsg = err?.message ? ` (${err.message})` : '';
  const env = detectAuthEnvironment();
  const hostname = env.hostname;
  const isFr = language === 'fr';

  switch (code) {
    case 'auth/unauthorized-domain':
      return withCspContext(
        isFr
          ? `Domaine non autorisé (${hostname}). Ajoutez « ${hostname} » dans Firebase Console → Authentication → Settings → Authorized domains.`
          : `Unauthorized domain (${hostname}). Add "${hostname}" in Firebase Console → Authentication → Settings → Authorized domains.`
      );
    case 'auth/operation-not-allowed':
      return withCspContext(
        isFr
          ? `Le fournisseur Google Sign-In n'est pas activé dans votre projet Firebase. Activez-le dans Firebase Console → Authentication → Sign-in method → Google.`
          : `Google Sign-In is not enabled in your Firebase project. Enable it in Firebase Console → Authentication → Sign-in method → Google.`
      );
    case 'auth/invalid-api-key':
      return withCspContext(
        isFr
          ? `Clé Web API Firebase invalide (auth/invalid-api-key). Vérifiez la clé saisie.`
          : `Invalid Firebase Web API Key (auth/invalid-api-key). Check the key entered.`
      );
    case 'auth/network-request-failed':
      return withCspContext(
        isFr
          ? `Erreur réseau lors de l’initialisation de Google OAuth (${code}). Vérifiez votre Project ID (${hostname}), votre connexion internet, et qu’aucun bloqueur/CSP ne bloque apis.google.com ou *.firebaseapp.com/__/auth/iframe.`
          : `Network error initializing Google OAuth (${code}). Check your Project ID (${hostname}), internet connection, and ensure no blocker/CSP blocks apis.google.com or *.firebaseapp.com/__/auth/iframe.`
      );
    case 'auth/popup-closed-by-user':
      return isFr
        ? `Connexion Google annulée (fenêtre fermée avant la fin).`
        : `Google sign-in cancelled (popup window was closed before completing).`;
    case 'auth/cancelled-popup-request':
      return isFr
        ? `Demande de connexion Google interrompue. Veuillez réessayer.`
        : `Google sign-in request was interrupted. Please try again.`;
    case 'auth/popup-blocked':
      if (env.isStandalonePwa) {
        return isFr
          ? `Popup Google bloquée dans cette PWA installée (auth/popup-blocked). Autorisez les popups pour ce site puis réessayez, ou ouvrez l’application dans un onglet navigateur.`
          : `Google popup was blocked in this installed PWA (auth/popup-blocked). Allow popups for this site and retry, or open the app in a browser tab.`;
      }
      if (env.isInIframe) {
        return isFr
          ? `Popup Google bloquée dans cet aperçu intégré (auth/popup-blocked). Ouvrez l’application dans un onglet navigateur.`
          : `Google popup was blocked inside this embedded frame (auth/popup-blocked). Open the app in a browser tab.`;
      }
      return isFr
        ? `Popup Google bloquée par le navigateur (auth/popup-blocked). Autorisez les popups pour ${hostname || 'ce site'} puis cliquez à nouveau sur « Continuer avec Google ».`
        : `Google popup was blocked by the browser (auth/popup-blocked). Allow popups for ${hostname || 'this site'} and click "Continue with Google" again.`;
    case 'auth/popup-timeout':
      if (env.isInIframe) {
        return withCspContext(
          isFr
            ? `La fenêtre Google OAuth n’a pas répondu dans le délai imparti (120s) depuis cet aperçu intégré. Ouvrez l’application dans un nouvel onglet dédié.`
            : `Google OAuth popup timed out (120s) inside this embedded frame. Open the app in a dedicated browser tab.`
        );
      }
      if (env.isStandalonePwa) {
        return withCspContext(
          isFr
            ? `La fenêtre popup Google ne répond pas dans cette PWA installée (120s). Ouvrez l’application dans un onglet navigateur pour finaliser la connexion Google.`
            : `Google OAuth popup did not respond in this installed PWA (120s). Open the app in a browser tab to complete Google sign-in.`
        );
      }
      return withCspContext(
        isFr
          ? `Délai dépassé (120s) en attente de la fenêtre Google OAuth. Vérifiez votre bloqueur de popups ou autorisez les fenêtres contextuelles pour ce site.`
          : `Timed out (120s) waiting for Google OAuth popup. Check your popup blocker or allow popups for this site.`
      );
    case 'auth/internal-error':
      return withCspContext(
        isFr
          ? `Erreur interne Firebase Auth (auth/internal-error)${rawMsg}. Vérifiez que le domaine « ${hostname} » est autorisé, que la Web API Key correspond au Project ID et que apis.google.com / *.firebaseapp.com ne sont pas bloqués.`
          : `Firebase Auth internal error (auth/internal-error)${rawMsg}. Verify "${hostname}" is an authorized domain, the Web API Key matches the Project ID, and apis.google.com / *.firebaseapp.com are reachable.`
      );
    case 'auth/user-disabled':
      return isFr
        ? `Ce compte Google a été désactivé dans Firebase Authentication (auth/user-disabled).`
        : `This Google account has been disabled in Firebase Authentication (auth/user-disabled).`;
    case 'auth/invalid-credential':
    case 'auth/account-exists-with-different-credential':
      return withCspContext(
        isFr
          ? `Identifiants OAuth invalides ou en conflit (${code})${rawMsg}.`
          : `Invalid or conflicting OAuth credentials (${code})${rawMsg}.`
      );
    case 'auth/web-storage-unsupported':
      return isFr
        ? `Le stockage navigateur requis par Firebase Auth est bloqué (cookies tiers ou mode privé strict).`
        : `Browser storage required by Firebase Auth is blocked (third-party cookies or strict private mode).`;
    default:
      return withCspContext(err?.message || (isFr ? `Erreur Google OAuth (${code || 'inconnue'}).` : `Google OAuth error (${code || 'unknown'}).`));
  }
}

function buildGoogleProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.addScope('email');
  provider.addScope('profile');
  provider.setCustomParameters({
    prompt: 'select_account'
  });
  return provider;
}

/**
 * Signs in with Google using Firebase Auth OAuth Popup (with bounded timeout, abort support,
 * and PWA/mobile redirect fallback) or explicit redirect mode.
 */
export async function signInWithGoogle(
  config?: Partial<FirebaseConfigEntity>,
  pendingByob?: PendingByobPayload,
  options?: SignInGoogleOptions
): Promise<{
  success: boolean;
  user?: AuthUserInfo;
  redirecting?: boolean;
  cancelled?: boolean;
  error?: string;
}> {
  const attemptId = options?.attemptId ?? getCurrentAuthAttemptId();
  const lang = options?.language || 'fr';
  const isFr = lang === 'fr';
  const method = options?.method || 'auto';
  const env = detectAuthEnvironment();

  if (!env.isOnline) {
    const offlineMsg = isFr
      ? 'Connexion internet requise pour l’authentification Google.'
      : 'Internet connection is required for Google Sign-In.';
    recordAuthTrace(offlineMsg, attemptId);
    finishAuthAttempt(attemptId);
    return { success: false, error: offlineMsg };
  }

  recordAuthTrace(
    isFr
      ? `Initialisation SDK Firebase (${env.modeLabel} · ${env.hostname || 'local'})...`
      : `Initializing Firebase SDK (${env.modeLabel} · ${env.hostname || 'local'})...`,
    attemptId
  );

  const initResult = getOrInitFirestore(config);
  if (!initResult.app) {
    recordAuthTrace(`Échec init Firestore/Firebase: ${initResult.error || 'missing config'}`, attemptId);
    finishAuthAttempt(attemptId);
    return {
      success: false,
      error:
        initResult.error ||
        (isFr
          ? 'Configuration Firebase incomplète : veuillez saisir votre Project ID et votre Web API Key (BYOB).'
          : 'Incomplete Firebase configuration: enter your Project ID and Web API Key (BYOB).')
    };
  }

  recordAuthTrace(
    isFr
      ? `Initialisation Firebase Auth (${config?.projectId?.trim()}.firebaseapp.com)...`
      : `Initializing Firebase Auth (${config?.projectId?.trim()}.firebaseapp.com)...`,
    attemptId
  );
  const auth = getOrInitAuth(config);
  if (!auth) {
    recordAuthTrace('Échec getAuth(app)', attemptId);
    finishAuthAttempt(attemptId);
    return {
      success: false,
      error: withCspContext(
        isFr
          ? 'Impossible d’initialiser Firebase Authentication pour ce projet.'
          : 'Unable to initialize Firebase Authentication for this project.'
      )
    };
  }

  const provider = buildGoogleProvider();

  if (options?.signal?.aborted || !isCurrentAuthAttempt(attemptId)) {
    return { success: false, cancelled: true };
  }

  // Explicit Redirect Flow (recommended fallback for standalone PWAs when popup hangs)
  if (method === 'redirect') {
    if (env.isInIframe) {
      finishAuthAttempt(attemptId);
      return {
        success: false,
        error: isFr
          ? 'La redirection Google est bloquée à l’intérieur d’un aperçu intégré (iframe). Ouvrez l’application dans un nouvel onglet pour vous connecter.'
          : 'Google redirect sign-in is blocked inside an embedded iframe. Open the app in a dedicated browser tab to sign in.'
      };
    }

    setAuthAttemptFlow('redirect', attemptId);
    if (pendingByob) {
      savePendingByobConfig(pendingByob);
    }
    recordAuthTrace(
      isFr
        ? 'Lancement de la redirection Google OAuth (signInWithRedirect)...'
        : 'Starting Google OAuth redirect (signInWithRedirect)...',
      attemptId
    );
    try {
      await options?.onBeforeRedirect?.();
      await signInWithRedirect(auth, provider);
      return {
        success: false,
        redirecting: true,
        error: isFr ? 'Redirection vers Google en cours...' : 'Redirecting to Google...'
      };
    } catch (redirErr: any) {
      clearPendingByobConfig();
      finishAuthAttempt(attemptId);
      return {
        success: false,
        error: mapFirebaseAuthError(redirErr, lang)
      };
    }
  }

  // Primary Popup Flow (with stall detection + hard timeout + abort guard)
  setAuthAttemptFlow('popup', attemptId);
  recordAuthTrace(
    isFr
      ? `Ouverture popup Google (${env.modeLabel}, iframe=${env.isInIframe}, pwa=${env.isStandalonePwa})...`
      : `Opening Google popup (${env.modeLabel}, iframe=${env.isInIframe}, pwa=${env.isStandalonePwa})...`,
    attemptId
  );

  const cleanups: Array<() => void> = [];

  try {
    const popupPromise = signInWithPopup(auth, provider);
    // Attach a fallback catch handler so late rejections after timeout/cancel never trigger unhandledrejection noise
    popupPromise.catch(() => {});

    const guardPromise = new Promise<never>((_, reject) => {
      if (options?.signal) {
        const onAbort = () => {
          const cancelErr: any = new Error('Cancelled');
          cancelErr.code = 'auth/cancelled-by-user';
          reject(cancelErr);
        };
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => options.signal?.removeEventListener('abort', onAbort));
      }

      const stallTimer = setTimeout(() => {
        if (!isCurrentAuthAttempt(attemptId)) return;
        markAuthStalled(attemptId);
        recordAuthTrace(
          isFr
            ? `Popup toujours en attente (>8s) — mode ${env.modeLabel}`
            : `Popup still waiting (>8s) — ${env.modeLabel}`,
          attemptId
        );
        options?.onSlowPopup?.();
      }, POPUP_STALL_NOTICE_MS);
      cleanups.push(() => clearTimeout(stallTimer));

      const gapiTimer = setTimeout(() => {
        if (!isCurrentAuthAttempt(attemptId)) return;
        const gapiLoaded = typeof window !== 'undefined' && Boolean((window as any).gapi?.iframes);
        if (!gapiLoaded) {
          recordAuthTrace('Délai dépassé (>20s) lors du chargement de apis.google.com / gapi.iframes', attemptId);
          reject(
            new Error(
              withCspContext(
                isFr
                  ? `Délai dépassé (20s) avant l’ouverture de la fenêtre Google : le script Google OAuth (apis.google.com / gapi.iframes) n’a pas pu se charger. Vérifiez les bloqueurs réseau/extensions ou la CSP.`
                  : `Timed out (20s) before Google sign-in opened: Google OAuth script (apis.google.com / gapi.iframes) failed to load. Check network blockers or CSP.`
              )
            )
          );
        }
      }, GAPI_LOAD_TIMEOUT_MS);
      cleanups.push(() => clearTimeout(gapiTimer));

      const hardTimer = setTimeout(() => {
        if (!isCurrentAuthAttempt(attemptId)) return;
        recordAuthTrace('Délai popup dépassé (120s) — aucune réponse OAuth reçue', attemptId);
        const timeoutErr: any = new Error('Google popup sign-in timed out');
        timeoutErr.code = 'auth/popup-timeout';
        reject(timeoutErr);
      }, POPUP_HARD_TIMEOUT_MS);
      cleanups.push(() => clearTimeout(hardTimer));
    });

    const result = await Promise.race([popupPromise, guardPromise]);

    if (options?.signal?.aborted || !isCurrentAuthAttempt(attemptId)) {
      return { success: false, cancelled: true };
    }

    const user = result.user;
    recordAuthTrace(
      isFr
        ? `Authentification Google réussie (${user.email || user.uid})`
        : `Google Sign-In succeeded (${user.email || user.uid})`,
      attemptId
    );

    if (!user.email) {
      finishAuthAttempt(attemptId);
      return {
        success: false,
        error: isFr
          ? 'Le compte Google authentifié n’a pas fourni d’adresse e-mail.'
          : 'Authenticated Google account did not provide an email address.'
      };
    }

    if (!user.emailVerified) {
      finishAuthAttempt(attemptId);
      return {
        success: false,
        error: isFr
          ? `L’adresse e-mail ${user.email} n’est pas vérifiée par Google (email_verified = false). Veuillez utiliser un compte Google vérifié.`
          : `Email address ${user.email} is not verified by Google (email_verified = false). Use a verified Google account.`
      };
    }

    const userInfo: AuthUserInfo = {
      uid: user.uid,
      email: user.email,
      displayName: user.displayName || user.email?.split('@')[0] || 'Utilisateur Google',
      photoURL: user.photoURL,
      emailVerified: user.emailVerified
    };

    return { success: true, user: userInfo };
  } catch (err: any) {
    if (err?.code === 'auth/cancelled-by-user' || options?.signal?.aborted || !isCurrentAuthAttempt(attemptId)) {
      return { success: false, cancelled: true };
    }

    console.warn('Google Popup sign-in error:', err);
    recordAuthTrace(`Erreur Google OAuth (${err?.code || 'error'}): ${err?.message || String(err)}`, attemptId);

    if (err?.code === 'auth/popup-blocked') {
      const crossOrigin = isCrossOriginAuthDomain(config?.projectId);
      if (env.isInIframe || crossOrigin) {
        // Never auto-redirect on cross-origin static hosts (e.g. *.github.io) or iframes:
        // third-party storage partitioning makes getRedirectResult(auth) return null.
        finishAuthAttempt(attemptId);
        return {
          success: false,
          error: mapFirebaseAuthError(err, lang)
        };
      }
      try {
        if (pendingByob) {
          savePendingByobConfig(pendingByob);
        }
        setAuthAttemptFlow('redirect', attemptId);
        recordAuthTrace('Popup bloquée — bascule vers signInWithRedirect...', attemptId);
        await options?.onBeforeRedirect?.();
        await signInWithRedirect(auth, provider);
        return {
          success: false,
          redirecting: true,
          error: isFr
            ? 'Popup bloquée par le navigateur : redirection vers Google en cours...'
            : 'Popup blocked by browser: redirecting to Google...'
        };
      } catch (redirErr: any) {
        clearPendingByobConfig();
        finishAuthAttempt(attemptId);
        return {
          success: false,
          error: mapFirebaseAuthError(redirErr, lang)
        };
      }
    }

    finishAuthAttempt(attemptId);
    return {
      success: false,
      error: mapFirebaseAuthError(err, lang)
    };
  } finally {
    cleanups.forEach(fn => fn());
  }
}

/**
 * Handles redirect result on page reload (if redirect flow was triggered).
 */
export async function checkRedirectAuthResult(
  config?: Partial<FirebaseConfigEntity>,
  language: 'fr' | 'en' = 'fr'
): Promise<{ user: AuthUserInfo | null; error?: string }> {
  const auth = getOrInitAuth(config);
  if (!auth) return { user: null };

  try {
    const result = await Promise.race([
      getRedirectResult(auth),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 12_000))
    ]);
    if (result && result.user) {
      return {
        user: {
          uid: result.user.uid,
          email: result.user.email,
          displayName: result.user.displayName,
          photoURL: result.user.photoURL,
          emailVerified: result.user.emailVerified
        }
      };
    }
  } catch (err: any) {
    console.warn('Error checking redirect auth result:', err);
    return { user: null, error: mapFirebaseAuthError(err, language) };
  }
  return { user: null };
}

/**
 * Deduplicated StrictMode-safe redirect resolution coordinator.
 * Shares a single in-flight promise across double mounts and allows local unlock
 * to await any pending redirect credential before inspecting auth.currentUser.
 */
export function resolvePendingRedirectOnce(
  language: 'fr' | 'en' = 'fr'
): Promise<RedirectResolutionResult> {
  if (inFlightRedirectPromise) {
    return inFlightRedirectPromise;
  }

  const pendingByob = peekPendingByobConfig();
  if (!pendingByob || !pendingByob.projectId || !pendingByob.apiKey) {
    return Promise.resolve({ user: null, pendingByob: null });
  }

  const tempCfg: Partial<FirebaseConfigEntity> = {
    projectId: pendingByob.projectId,
    apiKey: pendingByob.apiKey,
    applicationId: pendingByob.applicationId
  };

  inFlightRedirectPromise = (async (): Promise<RedirectResolutionResult> => {
    try {
      const { user, error } = await checkRedirectAuthResult(tempCfg, language);
      if (error) {
        return { user: null, pendingByob, error };
      }
      if (user) {
        if (!user.email || !user.emailVerified) {
          return {
            user: null,
            pendingByob,
            error:
              language === 'fr'
                ? 'Le compte Google doit disposer d’une adresse e-mail vérifiée.'
                : 'Your Google account must have a verified email address.'
          };
        }
        cachedRedirectUser = user;
        return { user, pendingByob };
      }

      const auth = getOrInitAuth(tempCfg);
      if (auth) {
        try {
          await Promise.race([
            auth.authStateReady(),
            new Promise<void>(resolve => setTimeout(resolve, 4000))
          ]);
        } catch {
          // Ignore
        }
        if (auth.currentUser?.email && auth.currentUser.emailVerified) {
          const existing: AuthUserInfo = {
            uid: auth.currentUser.uid,
            email: auth.currentUser.email,
            displayName: auth.currentUser.displayName,
            photoURL: auth.currentUser.photoURL,
            emailVerified: auth.currentUser.emailVerified
          };
          cachedRedirectUser = existing;
          return { user: existing, pendingByob };
        }
      }

      const env = detectAuthEnvironment();
      const crossOrigin = isCrossOriginAuthDomain(pendingByob.projectId);
      return {
        user: null,
        pendingByob,
        error: crossOrigin
          ? language === 'fr'
            ? `La redirection Google OAuth est revenue sans session active : le stockage tiers est partitionné entre « ${env.hostname || 'ce site'} » et « ${pendingByob.projectId}.firebaseapp.com ». Utilisez le bouton « Continuer avec Google » (popup)${env.isStandalonePwa ? ' ou ouvrez l’application dans un onglet navigateur' : ''}.`
            : `Google OAuth redirect returned without an active session: third-party storage is partitioned between "${env.hostname || 'this origin'}" and "${pendingByob.projectId}.firebaseapp.com". Use the primary "Continue with Google" popup button${env.isStandalonePwa ? ' or open the app in a browser tab' : ''}.`
          : language === 'fr'
          ? 'La redirection Google OAuth est revenue sans session active (stockage tiers partitionné ou cookies bloqués). Autorisez les popups ou ouvrez l’application dans un onglet navigateur.'
          : 'Google OAuth redirect returned without an active session (partitioned third-party storage or blocked cookies). Allow popups or open the app in a browser tab.'
      };
    } finally {
      try {
        sessionStorage.removeItem(PENDING_BYOB_STORAGE_KEY);
      } catch {
        // Ignore
      }
    }
  })();

  return inFlightRedirectPromise;
}

export async function awaitPendingRedirectResolution(): Promise<RedirectResolutionResult | null> {
  const pending = inFlightRedirectPromise;
  if (!pending) return null;
  try {
    const res = await pending;
    // Clear one-shot failed redirect promise so subsequent unlocks/retries don't replay stale redirect errors
    if (res && !res.user && inFlightRedirectPromise === pending) {
      inFlightRedirectPromise = null;
    }
    return res;
  } catch {
    if (inFlightRedirectPromise === pending) {
      inFlightRedirectPromise = null;
    }
    return null;
  }
}

/**
 * Signs out the current Firebase user.
 */
export async function signOutGoogle(config?: Partial<FirebaseConfigEntity>): Promise<void> {
  clearPendingByobConfig();
  const auth = getOrInitAuth(config);
  if (!auth) return;

  try {
    await signOut(auth);
  } catch (err) {
    console.warn('Error signing out:', err);
  }
}

/**
 * Subscribes to Firebase Auth state changes for the active BYOB project.
 */
export function subscribeToAuth(
  config: Partial<FirebaseConfigEntity> | undefined,
  callback: (user: AuthUserInfo | null) => void
): () => void {
  const auth = getOrInitAuth(config);
  if (!auth) {
    callback(null);
    return () => {};
  }

  return onAuthStateChanged(auth, (firebaseUser: User | null) => {
    if (firebaseUser) {
      callback({
        uid: firebaseUser.uid,
        email: firebaseUser.email,
        displayName: firebaseUser.displayName,
        photoURL: firebaseUser.photoURL,
        emailVerified: firebaseUser.emailVerified
      });
    } else {
      callback(null);
    }
  });
}
