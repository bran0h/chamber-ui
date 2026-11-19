import { defineStore } from "pinia";
import { ref, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import {
  isChamberMock,
  mockAuthenticatePayload,
  mockDeleteSecret,
  mockExportEnv,
  mockListServicesPayload,
  mockLoadProfilesPayload,
  mockReadSecrets,
  mockWriteSecret,
  resetMockSecretsCache,
} from "@/mocks/chamberMock";

const SERVICE_ALIASES_KEY = "chamber-ui.serviceAliases";

export interface Secret {
  key: string;
  value: string;
}

export interface AwsProfile {
  name: string;
  /** Profile is configured for AWS SSO (IAM Identity Center). */
  sso?: boolean;
}

/** Phase of the connect / re-authenticate flow, used for button labels. */
export type AuthPhase = "idle" | "checking" | "sso" | "connecting";

export const SESSION_EXPIRED_MESSAGE =
  "Your AWS session has expired. Please sign in again.";

const AUTH_ERROR_PATTERNS = [
  "expiredtoken",
  "token has expired",
  "token is expired",
  "has expired or is invalid",
  "sso session associated with this profile has expired",
  "error loading sso token",
  "unauthorizedssotoken",
  "refresh cached sso token failed",
  "failed to refresh cached credentials",
  "invalidclienttokenid",
  "security token included in the request is invalid",
  "security token included in the request is expired",
  "invalid_grant",
  "invalidgrant",
  "unable to locate credentials",
  "nocredentialproviders",
  "no valid credential sources",
  "failed to retrieve credentials",
];

/** True when an AWS CLI / chamber error means credentials are missing or expired. */
export function isAuthError(e: unknown): boolean {
  const msg = String(e).toLowerCase();
  return AUTH_ERROR_PATTERNS.some((p) => msg.includes(p));
}

export interface Tab {
  id: string;
  service: string;
  secrets: Secret[];
  loading: boolean;
}

export const useChamberStore = defineStore("chamber", () => {
  const profiles = ref<AwsProfile[]>([]);
  const selectedProfile = ref("");
  const region = ref("us-east-1");
  const isAuthenticated = ref(false);
  /** Set when a call fails because the token expired while the user was in the app. */
  const sessionExpired = ref(false);
  const authPhase = ref<AuthPhase>("idle");
  const reauthenticating = ref(false);
  const reauthError = ref("");
  const authAccount = ref("");
  const services = ref<string[]>([]);
  const loading = ref(false);
  const error = ref("");
  const serviceAliases = ref<Record<string, string>>({});

  function loadServiceAliases() {
    try {
      const raw = localStorage.getItem(SERVICE_ALIASES_KEY);
      serviceAliases.value = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    } catch {
      serviceAliases.value = {};
    }
  }

  function persistServiceAliases() {
    localStorage.setItem(SERVICE_ALIASES_KEY, JSON.stringify(serviceAliases.value));
  }

  /** Shown name in UI (sidebar, tabs); chamber service path stays the real id. */
  function serviceLabel(service: string): string {
    const a = serviceAliases.value[service];
    return a?.trim() ? a : service;
  }

  function customAliasFor(service: string): string {
    return serviceAliases.value[service] ?? "";
  }

  function setServiceAlias(service: string, alias: string) {
    const t = alias.trim();
    const next = { ...serviceAliases.value };
    if (!t) delete next[service];
    else next[service] = t;
    serviceAliases.value = next;
    persistServiceAliases();
  }

  loadServiceAliases();

  // Tab state
  const tabs = ref<Tab[]>([]);
  const activeTabId = ref<string | null>(null);
  const splitTabId = ref<string | null>(null);
  const splitView = ref(false);
  const focusedSide = ref<"left" | "right">("left");

  const activeTab = computed(() =>
    tabs.value.find((t) => t.id === activeTabId.value) ?? null,
  );

  const splitTab = computed(() =>
    tabs.value.find((t) => t.id === splitTabId.value) ?? null,
  );

  // Reflects the active service in the currently focused panel (used by sidebar highlight)
  const selectedService = computed(() => {
    if (focusedSide.value === "right" && splitView.value) {
      return splitTab.value?.service ?? activeTab.value?.service ?? "";
    }
    return activeTab.value?.service ?? "";
  });

  const selectedProfileUsesSso = computed(
    () => profiles.value.find((p) => p.name === selectedProfile.value)?.sso ?? false,
  );

  /**
   * invoke() for AWS-backed commands: if the failure is an auth error while the user
   * is inside the app, flag the session as expired (shows the re-auth modal).
   */
  async function awsInvoke<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
    try {
      return await invoke<T>(cmd, args);
    } catch (e) {
      if (isAuthenticated.value && isAuthError(e)) {
        sessionExpired.value = true;
        throw SESSION_EXPIRED_MESSAGE;
      }
      throw e;
    }
  }

  function checkAuth(): Promise<string> {
    return invoke<string>("check_aws_auth", {
      profile: selectedProfile.value,
      region: region.value,
    }).then((a) => a.trim());
  }

  function runSsoLogin(): Promise<string> {
    return invoke<string>("aws_sso_login", {
      profile: selectedProfile.value,
      region: region.value,
    });
  }

  /** Abort a pending `aws sso login` (the browser flow can otherwise wait for minutes). */
  async function cancelSsoLogin() {
    if (isChamberMock()) return;
    await invoke("cancel_sso_login").catch(() => {});
  }

  async function loadProfileRegion(profile: string) {
    if (isChamberMock()) {
      const p = mockLoadProfilesPayload();
      if (profile === p.selectedProfile) region.value = p.region;
      return;
    }
    const r = await invoke<string | null>("get_profile_region", { profile });
    if (r) region.value = r;
  }

  async function loadProfiles() {
    if (isChamberMock()) {
      const p = mockLoadProfilesPayload();
      profiles.value = p.profiles;
      selectedProfile.value = p.selectedProfile;
      region.value = p.region;
      error.value = "";
      return;
    }
    try {
      profiles.value = await invoke<AwsProfile[]>("list_aws_profiles");
      if (profiles.value.length > 0 && !selectedProfile.value) {
        const def = profiles.value.find((p) => p.name === "default");
        selectedProfile.value = def ? def.name : profiles.value[0].name;
      }
      if (selectedProfile.value) {
        await loadProfileRegion(selectedProfile.value);
      }
    } catch (e) {
      error.value = String(e);
    }
  }

  /**
   * Single "Connect" flow: verify the current credentials; if they are missing or
   * expired and the profile uses SSO, run `aws sso login` (opens the browser) and
   * then continue into the app.
   */
  async function authenticate() {
    if (isChamberMock()) {
      loading.value = true;
      error.value = "";
      try {
        const m = mockAuthenticatePayload();
        authAccount.value = m.authAccount;
        isAuthenticated.value = true;
        sessionExpired.value = false;
        services.value = m.services;
        serviceAliases.value = m.serviceAliases;
        persistServiceAliases();
        tabs.value = m.tabs;
        activeTabId.value = m.activeTabId;
        splitTabId.value = m.splitTabId;
        splitView.value = m.splitView;
        focusedSide.value = m.focusedSide;
      } catch (e) {
        error.value = String(e);
        isAuthenticated.value = false;
      } finally {
        loading.value = false;
      }
      return;
    }
    loading.value = true;
    error.value = "";
    authPhase.value = "checking";
    try {
      let account: string;
      try {
        account = await checkAuth();
      } catch (e) {
        if (!isAuthError(e)) throw e;
        if (!selectedProfileUsesSso.value) {
          throw `Credentials for profile "${selectedProfile.value}" are missing or expired, and it is not an SSO profile. Refresh them and try again.\n\n${String(e)}`;
        }
        authPhase.value = "sso";
        await runSsoLogin();
        authPhase.value = "checking";
        account = await checkAuth();
      }
      authAccount.value = account;
      sessionExpired.value = false;
      isAuthenticated.value = true;
      authPhase.value = "connecting";
      await loadServices();
    } catch (e) {
      error.value = String(e);
      isAuthenticated.value = false;
    } finally {
      loading.value = false;
      authPhase.value = "idle";
    }
  }

  /**
   * Re-authenticate from the "session expired" modal without leaving the app:
   * SSO login (if applicable), re-check, then reload services and open tabs.
   */
  async function reauthenticate() {
    if (isChamberMock()) {
      sessionExpired.value = false;
      return;
    }
    reauthenticating.value = true;
    reauthError.value = "";
    try {
      if (selectedProfileUsesSso.value) {
        authPhase.value = "sso";
        await runSsoLogin();
      }
      authPhase.value = "checking";
      authAccount.value = await checkAuth();
      sessionExpired.value = false;
      authPhase.value = "connecting";
      await loadServices();
      await Promise.all(tabs.value.map((t) => loadSecretsForTab(t.id)));
    } catch (e) {
      reauthError.value = isAuthError(e)
        ? `Credentials are still invalid.\n\n${String(e)}`
        : String(e);
    } finally {
      reauthenticating.value = false;
      authPhase.value = "idle";
    }
  }

  /**
   * Lightweight background check (focus / interval). Only flips `sessionExpired` on a
   * definite auth error, so transient network failures don't nag the user.
   */
  async function verifySession() {
    if (isChamberMock()) return;
    if (!isAuthenticated.value || sessionExpired.value || reauthenticating.value || loading.value) {
      return;
    }
    try {
      await checkAuth();
    } catch (e) {
      if (isAuthenticated.value && isAuthError(e)) sessionExpired.value = true;
    }
  }

  async function loadServices() {
    if (isChamberMock()) {
      loading.value = true;
      error.value = "";
      try {
        services.value = mockListServicesPayload();
      } finally {
        loading.value = false;
      }
      return;
    }
    loading.value = true;
    error.value = "";
    try {
      services.value = await awsInvoke<string[]>("list_services", {
        profile: selectedProfile.value,
        region: region.value,
      });
    } catch (e) {
      error.value = String(e);
    } finally {
      loading.value = false;
    }
  }

  function openTab(service: string) {
    let tab = tabs.value.find((t) => t.service === service);
    if (!tab) {
      tab = { id: crypto.randomUUID(), service, secrets: [], loading: false };
      tabs.value.push(tab);
      loadSecretsForTab(tab.id);
    }
    if (!splitView.value || focusedSide.value === "left") {
      activeTabId.value = tab.id;
      focusedSide.value = "left";
    } else {
      splitTabId.value = tab.id;
    }
  }

  function ensureTabForService(service: string): Tab {
    let tab = tabs.value.find((t) => t.service === service);
    if (!tab) {
      tab = { id: crypto.randomUUID(), service, secrets: [], loading: false };
      tabs.value.push(tab);
      void loadSecretsForTab(tab.id);
    }
    return tab;
  }

  /** Open or focus this service in the left (primary) tab strip panel. */
  function openServiceInFirstPanel(service: string) {
    const tab = ensureTabForService(service);
    activeTabId.value = tab.id;
    focusedSide.value = "left";
  }

  /** Open or focus this service in the right (split) panel; enables split view if needed. */
  function openServiceInSecondPanel(service: string) {
    const tab = ensureTabForService(service);
    if (!activeTabId.value) {
      activeTabId.value = tab.id;
    }
    if (!splitView.value) {
      splitView.value = true;
      splitTabId.value =
        tabs.value.find((t) => t.id !== activeTabId.value)?.id ?? tab.id;
    }
    splitTabId.value = tab.id;
    focusedSide.value = "right";
  }

  function closeTab(tabId: string) {
    const idx = tabs.value.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    tabs.value.splice(idx, 1);

    if (activeTabId.value === tabId) {
      activeTabId.value =
        tabs.value.find((t) => t.id !== splitTabId.value)?.id ??
        tabs.value[0]?.id ??
        null;
    }
    if (splitTabId.value === tabId) {
      splitTabId.value =
        tabs.value.find((t) => t.id !== activeTabId.value)?.id ?? null;
      if (!splitTabId.value) splitView.value = false;
    }
    if (tabs.value.length === 0) {
      splitView.value = false;
      focusedSide.value = "left";
    }
  }

  function setActiveTab(tabId: string, side: "left" | "right") {
    if (side === "left") {
      activeTabId.value = tabId;
    } else {
      splitTabId.value = tabId;
    }
    focusedSide.value = side;
  }

  function toggleSplit() {
    if (!splitView.value) {
      splitTabId.value =
        tabs.value.find((t) => t.id !== activeTabId.value)?.id ??
        activeTabId.value ??
        null;
      splitView.value = true;
      focusedSide.value = "right";
    } else {
      splitView.value = false;
      splitTabId.value = null;
      focusedSide.value = "left";
    }
  }

  function setFocusedSide(side: "left" | "right") {
    focusedSide.value = side;
  }

  async function loadSecretsForTab(tabId: string) {
    const tab = tabs.value.find((t) => t.id === tabId);
    if (!tab) return;
    tab.loading = true;
    error.value = "";
    try {
      if (isChamberMock()) {
        tab.secrets = mockReadSecrets(tab.service);
      } else {
        tab.secrets = await awsInvoke<Secret[]>("read_secrets", {
          service: tab.service,
          profile: selectedProfile.value,
          region: region.value,
        });
      }
    } catch (e) {
      error.value = String(e);
      tab.secrets = [];
    } finally {
      tab.loading = false;
    }
  }

  async function writeSecret(tabId: string, key: string, value: string) {
    const tab = tabs.value.find((t) => t.id === tabId);
    if (!tab) return;
    error.value = "";
    if (isChamberMock()) {
      mockWriteSecret(tab.service, key, value);
      await pollUntilCondition(
        tabId,
        (fresh) => fresh.find((s) => s.key === key)?.value === value,
      );
      return;
    }
    await awsInvoke("write_secret", {
      service: tab.service,
      key,
      value,
      profile: selectedProfile.value,
      region: region.value,
    });
    await pollUntilCondition(
      tabId,
      (fresh) => fresh.find((s) => s.key === key)?.value === value,
    );
  }

  /**
   * Write several secrets in one go (sequentially), then poll once until all of them
   * are visible. Stops early if the session expires. Never throws.
   */
  async function writeSecrets(
    tabId: string,
    entries: Secret[],
    onProgress?: (done: number) => void,
  ): Promise<{ written: string[]; failed: { key: string; error: string }[]; warning?: string }> {
    const written: Secret[] = [];
    const failed: { key: string; error: string }[] = [];
    const tab = tabs.value.find((t) => t.id === tabId);
    if (!tab) return { written: [], failed: entries.map((e) => ({ key: e.key, error: "Tab not found" })) };
    error.value = "";

    for (const [i, entry] of entries.entries()) {
      try {
        if (isChamberMock()) {
          mockWriteSecret(tab.service, entry.key, entry.value);
        } else {
          await awsInvoke("write_secret", {
            service: tab.service,
            key: entry.key,
            value: entry.value,
            profile: selectedProfile.value,
            region: region.value,
          });
        }
        written.push(entry);
      } catch (e) {
        failed.push({ key: entry.key, error: String(e) });
        if (sessionExpired.value) break;
      }
      onProgress?.(i + 1);
    }

    let warning: string | undefined;
    if (written.length) {
      // chamber export upper-cases keys, so compare case-insensitively.
      const norm = (k: string) => k.toUpperCase();
      try {
        await pollUntilCondition(tabId, (fresh) =>
          written.every((w) => fresh.find((s) => norm(s.key) === norm(w.key))?.value === w.value),
        );
      } catch (e) {
        warning = e instanceof Error ? e.message : String(e);
      }
    }
    return { written: written.map((w) => w.key), failed, warning };
  }

  async function deleteSecret(tabId: string, key: string) {
    const tab = tabs.value.find((t) => t.id === tabId);
    if (!tab) return;
    error.value = "";
    if (isChamberMock()) {
      mockDeleteSecret(tab.service, key);
      await pollUntilCondition(tabId, (fresh) => !fresh.some((s) => s.key === key));
      return;
    }
    await awsInvoke("delete_secret", {
      service: tab.service,
      key,
      profile: selectedProfile.value,
      region: region.value,
    });
    await pollUntilCondition(tabId, (fresh) => !fresh.some((s) => s.key === key));
  }

  async function pollUntilCondition(
    tabId: string,
    check: (secrets: Secret[]) => boolean,
    maxRetries = 5,
    intervalMs = 3000,
  ) {
    const tab = tabs.value.find((t) => t.id === tabId);
    if (!tab) return;
    const service = tab.service;
    tab.loading = true;
    try {
      if (isChamberMock()) {
        const fresh = mockReadSecrets(service);
        if (check(fresh)) {
          tab.secrets = fresh;
          return;
        }
        tab.secrets = fresh;
        throw new Error(
          "Secret did not update after multiple retries — please refresh manually.",
        );
      }
      for (let i = 0; i < maxRetries; i++) {
        await new Promise((r) => setTimeout(r, intervalMs));
        const current = tabs.value.find((t) => t.id === tabId);
        if (!current || current.service !== service) return;
        const fresh = isChamberMock()
          ? mockReadSecrets(service)
          : await awsInvoke<Secret[]>("read_secrets", {
              service,
              profile: selectedProfile.value,
              region: region.value,
            });
        if (check(fresh)) {
          current.secrets = fresh;
          return;
        }
        if (i === maxRetries - 1) {
          current.secrets = fresh;
          throw new Error(
            "Secret did not update after multiple retries — please refresh manually.",
          );
        }
      }
    } finally {
      const current = tabs.value.find((t) => t.id === tabId);
      if (current) current.loading = false;
    }
  }

  async function exportEnv(tabId: string): Promise<string> {
    const tab = tabs.value.find((t) => t.id === tabId);
    if (!tab) throw new Error("Tab not found");
    if (isChamberMock()) return mockExportEnv(tab.service);
    return awsInvoke<string>("export_env", {
      service: tab.service,
      profile: selectedProfile.value,
      region: region.value,
    });
  }

  function logout() {
    if (isChamberMock()) resetMockSecretsCache();
    if (reauthenticating.value) void cancelSsoLogin();
    isAuthenticated.value = false;
    sessionExpired.value = false;
    reauthError.value = "";
    authAccount.value = "";
    services.value = [];
    error.value = "";
    tabs.value = [];
    activeTabId.value = null;
    splitTabId.value = null;
    splitView.value = false;
    focusedSide.value = "left";
  }

  return {
    profiles,
    selectedProfile,
    region,
    isAuthenticated,
    sessionExpired,
    authPhase,
    reauthenticating,
    reauthError,
    selectedProfileUsesSso,
    authAccount,
    services,
    loading,
    error,
    tabs,
    activeTabId,
    splitTabId,
    splitView,
    focusedSide,
    activeTab,
    splitTab,
    selectedService,
    loadProfiles,
    loadProfileRegion,
    authenticate,
    reauthenticate,
    verifySession,
    cancelSsoLogin,
    loadServices,
    openTab,
    openServiceInFirstPanel,
    openServiceInSecondPanel,
    closeTab,
    setActiveTab,
    toggleSplit,
    setFocusedSide,
    loadSecretsForTab,
    writeSecret,
    writeSecrets,
    deleteSecret,
    exportEnv,
    logout,
    serviceLabel,
    customAliasFor,
    setServiceAlias,
  };
});
