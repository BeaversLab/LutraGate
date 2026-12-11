import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdminApi, ApiError, type Identity } from "./lib/api";
import { toErrorMessage } from "./lib/error";
import {
  activeEnvOf,
  defaultGatewayUrl,
  emptyEnvState,
  ENV_STATE_KEY,
  ENV_TOKENS_KEY,
  loadEnvState,
  loadEnvToken,
  newEnvId,
  normalizeBaseUrl,
  removeEnv,
  saveEnvState,
  saveEnvToken,
  setActiveEnv,
  upsertEnv,
  type EnvRecord,
  type EnvStoreState,
} from "./lib/envs";
import { startKeyEventSubscription } from "./lib/server-events";
import { SettingsBar, type SettingsDraft } from "./components/SettingsBar";
import { BootstrapPanel } from "./components/BootstrapPanel";
import { ProvidersPanel } from "./components/ProvidersPanel";
import { KeysPanel } from "./components/KeysPanel";
import { MappingsPanel } from "./components/MappingsPanel";
import { RawLogPanel } from "./components/RawLogPanel";
import { useConfirm } from "./components/ConfirmModal";
import { UsersPanel } from "./components/UsersPanel";
import { MyKeysPanel } from "./components/MyKeysPanel";
import { MyModelsPanel } from "./components/MyModelsPanel";
import { ThemeLocaleControls } from "./components/ThemeLocaleControls";
import { EnvSelect } from "./components/EnvSelect";
import logoUrl from "./assets/logo.png";
import { useToast } from "./components/Toast";
import { UsageAnalysis, type UsageAnalysisContext } from "./components/UsageAnalysis";
import { InstrumentOverview } from "./components/InstrumentOverview";
import {
  ChartNoAxesCombined,
  ArrowLeftRight,
  Boxes,
  KeyRound,
  LayoutDashboard,
  ScrollText,
  Server,
  Settings,
  Users,
  type LucideIcon,
} from "lucide-react";
import "./i18n";

type AdminTab = "usage-analysis" | "overview" | "logs" | "providers" | "keys" | "mappings" | "users";
type UserTab = "my-overview" | "my-usage-analysis" | "my-logs" | "my-keys" | "my-models";
type Tab = AdminTab | UserTab;
/** 壳层页 = 面板页之外的环境设置页（UI 2.0 #11）。 */
type Page = Tab | "settings";
/** 视角（UI 2.0 #11）：仅导航分组切换，不授予权限（面板门控仍看 identity）。 */
type Perspective = "admin" | "personal";

/** 管理首页合并原仪表盘与流量图；用量分析承载深入比较。 */
const ADMIN_TABS: AdminTab[] = ["overview", "usage-analysis", "logs", "providers", "keys", "mappings", "users"];

/** user 视图 = 仅自己的面板（multi-user 07），无任何全局配置入口。 */
const USER_TABS: UserTab[] = ["my-overview", "my-usage-analysis", "my-logs", "my-keys", "my-models"];

/** 视角 → 导航分组 / 回落首页（UI 2.0 #11）：切换视角落对应首页。 */
const NAV_TABS: Record<Perspective, Tab[]> = { admin: ADMIN_TABS, personal: USER_TABS };
const FALLBACK_PAGE: Record<Perspective, Page> = { admin: "overview", personal: "my-overview" };

/** 导航图标（#20 验收：demo 同构的 ico 位，lucide；文字保留，图标是辅助线索）。 */
const TAB_ICONS: Record<Page, LucideIcon> = {
  overview: LayoutDashboard,
  "usage-analysis": ChartNoAxesCombined,
  logs: ScrollText,
  providers: Server,
  keys: KeyRound,
  mappings: ArrowLeftRight,
  users: Users,
  "my-overview": LayoutDashboard,
  "my-usage-analysis": ChartNoAxesCombined,
  "my-logs": ScrollText,
  "my-keys": KeyRound,
  "my-models": Boxes,
  settings: Settings,
};

export function App() {
  const { t } = useTranslation();
  const fixedGatewayUrl = import.meta.env.VITE_LUTRAGATE_STANDALONE_WEB !== "true"
    ? defaultGatewayUrl() || undefined
    : undefined;
  const [envState, setEnvState] = useState<EnvStoreState>(emptyEnvState);
  const [activeToken, setActiveToken] = useState("");
  const [identity, setIdentity] = useState<Identity | null>(null);
  const firstLogin = useRef<{ envId: string; identity: Identity } | null>(null);
  const [credentialInvalid, setCredentialInvalid] = useState(false);
  const [meError, setMeError] = useState<string | null>(null);
  const activeEnv = activeEnvOf(envState, fixedGatewayUrl);
  const activeEnvId = activeEnv?.id ?? null;
  const activeEnvIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeEnvIdRef.current = activeEnvId;
  }, [activeEnvId]);

  const activateEnvToken = useCallback((envId: string) => {
    activeEnvIdRef.current = envId;
    setActiveToken(loadEnvToken(window.localStorage, envId));
  }, []);

  useEffect(() => {
    const state = loadEnvState(window.localStorage);
    setEnvState(state);
    const env = activeEnvOf(state, fixedGatewayUrl);
    if (env === null) return;
    activateEnvToken(env.id);
  }, [activateEnvToken, fixedGatewayUrl]);

  const followExternalEnvChange = useCallback(() => {
    const state = loadEnvState(window.localStorage);
    setEnvState(state);
    const env = activeEnvOf(state, fixedGatewayUrl);
    if (env === null) return;
    if (env.id !== activeEnvIdRef.current) setActiveToken("");
    activateEnvToken(env.id);
  }, [fixedGatewayUrl, activateEnvToken]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== ENV_STATE_KEY && e.key !== ENV_TOKENS_KEY) return;
      followExternalEnvChange();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [followExternalEnvChange]);

  const persistEnvToken = useCallback((envId: string, token: string) => {
    saveEnvToken(window.localStorage, envId, token);
    setActiveToken(token);
  }, []);

  /** 环境名规范化：空白名回退「默认」（首启/新建的上手路径与现状等长，multi-env 01）。 */
  const envName = (raw: string): string => raw.trim() || t("settings.defaultEnvName");

  const onSaveSettings = useCallback(
    (draft: SettingsDraft) => {
      if (activeEnv === null) return;
      // 编辑活跃环境：改名/改地址（id 不变，数据与凭证不丢）。
      const nextEnv: EnvRecord = {
        ...activeEnv,
        name: fixedGatewayUrl === undefined ? envName(draft.name) : activeEnv.name,
        gatewayUrl: fixedGatewayUrl ?? normalizeBaseUrl(draft.gatewayUrl),
      };
      const next = upsertEnv(envState, nextEnv);
      saveEnvState(window.localStorage, next);
      setEnvState(next);
      persistEnvToken(nextEnv.id, draft.managementToken);
      showToast(t(fixedGatewayUrl === undefined ? "toast.envSaved" : "toast.connectionSaved"));
    },
    [activeEnv, envState, fixedGatewayUrl, persistEnvToken],
  );

  /** 新建环境并切换过去（spec 故事 2）：登记即活跃，原环境凭证保留不动。 */
  const onCreateEnv = useCallback(
    (draft: SettingsDraft, verifiedIdentity?: Identity) => {
      const env: EnvRecord = {
        id: newEnvId(),
        name: envName(draft.name),
        gatewayUrl: fixedGatewayUrl ?? normalizeBaseUrl(draft.gatewayUrl),
      };
      const next = setActiveEnv(upsertEnv(envState, env), env.id);
      saveEnvState(window.localStorage, next);
      if (verifiedIdentity) firstLogin.current = { envId: env.id, identity: verifiedIdentity };
      setEnvState(next);
      persistEnvToken(env.id, draft.managementToken);
      showToast(fixedGatewayUrl === undefined
        ? t("toast.envCreated", { name: env.name })
        : t("toast.connectionSaved"));
    },
    [envState, fixedGatewayUrl, persistEnvToken],
  );

  /** 一键切换：活跃标记 + 目标环境的 lgm_ 分槽（Web=localStorage；桌面=Keychain 异步）。
   * 不删除任何数据；身份由活跃环境变更自然重取（api memo）。 */
  const onSwitchEnv = useCallback(
    (envId: string) => {
      const next = setActiveEnv(envState, envId);
      if (next === envState) return;
      saveEnvState(window.localStorage, next);
      setEnvState(next);
      // 先清空活跃 token：configured 转 false，避免「新地址 + 旧环境 token」打向目标
      // 网关（故事 12：身份不得串环境）；桌面 Keychain 异步加载由 activateEnvToken 竞态守卫。
      setActiveToken("");
      activateEnvToken(envId);
    },
    [envState, activateEnvToken],
  );

  const { confirmAction, dialog: confirmDialog } = useConfirm();
  const { showToast, toast } = useToast();

  /** 删除环境（multi-env 04，spec 故事 7/8）：显式破坏性操作——二次确认文案明示
   * 本地日志史不可恢复；执行 = 设置项移除（活跃回落剩余环境）+ 凭证分槽双清
   * + 该环境本地库数据清除。切换环境永不走这里。
   * 确认走页内弹窗（useConfirm）：window.confirm 在桌面 WKWebView 静默返回 false。 */
  const onDeleteEnv = useCallback(
    async (envId: string) => {
      const target = envState.environments.find((e) => e.id === envId);
      if (target === undefined) return;
      const message = t("app.deleteEnvConfirm", { name: target.name });
      if (!(await confirmAction(message))) return;
      const next = removeEnv(envState, envId);
      saveEnvState(window.localStorage, next);
      setEnvState(next);
      const wasActive = envId === activeEnvId;
      if (wasActive) {
        // 删的是活跃环境：凭证清空，再按剩余环境回落。
        setActiveToken("");
        const fallback = activeEnvOf(next);
        if (fallback !== null) activateEnvToken(fallback.id);
      }
      showToast(t("toast.envDeleted", { name: target.name }));
      saveEnvToken(window.localStorage, envId, "");
    },
    [envState, activeEnvId, activateEnvToken, confirmAction],
  );

  const configured = activeEnv !== null && activeEnv.gatewayUrl.length > 0 && activeToken.length > 0;
  const gatewayUrl = fixedGatewayUrl ?? activeEnv?.gatewayUrl ?? "";
  const api = useMemo(
    () => (configured ? new AdminApi({ baseUrl: gatewayUrl, adminToken: activeToken }) : null),
    [configured, gatewayUrl, activeToken],
  );

  useEffect(() => {
    if (api === null) return;
    setCredentialInvalid(false);
    setMeError(null);
    if (firstLogin.current?.envId === activeEnvId) {
      setIdentity(firstLogin.current.identity);
      firstLogin.current = null;
      return;
    }
    setIdentity(null);
    let cancelled = false;
    api
      .getMe()
      .then((verified) => {
        if (!cancelled) setIdentity(verified);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // 401 = 凭证无效（spec）；其他失败（网络/5xx）给出可重试的错误提示。
        if (err instanceof ApiError && err.status === 401) setCredentialInvalid(true);
        else setMeError(toErrorMessage(err));
      });
    return () => { cancelled = true; };
  }, [api, activeEnvId]);

  // 冷却推送（冷却推送 01，ADR-0006）：administrator 登录后先检查 /version
  // capabilities.sse——Worker 显式声明 sse: false 时不再发起 /admin/events；
  // 旧服务器无 capabilities 字段则保持原有 404 永久停止语义。
  useEffect(() => {
    if (!api || identity?.role !== "administrator") return;
    let cancelled = false;
    let sub: { stop(): void } | null = null;
    api
      .getVersion()
      .catch(() => null)
      .then((ver) => {
        if (cancelled) return;
        if (ver?.capabilities?.sse === false) return;
        sub = startKeyEventSubscription(api);
      });
    return () => {
      cancelled = true;
      sub?.stop();
    };
  }, [api, identity]);

  return (
    <div className="app-shell">
      <header className="titlebar">
        <div className="brand">
          <img className="brand-logo" src={logoUrl} alt="" aria-hidden="true" />
          <div>
            <strong>{t("shell.title")}</strong>
            <small>{t("shell.subtitle")}</small>
          </div>
        </div>
        <ThemeLocaleControls />
      </header>

      {activeEnv === null ? (
        <BootstrapPanel onDone={onCreateEnv} />
      ) : (
        <ShellBody
          key={activeEnvId ?? "none"}
          identity={identity}
          configured={configured}
          credentialInvalid={credentialInvalid}
          meError={meError}
          api={api}
          gatewayUrl={gatewayUrl}
          environments={envState.environments}
          fixedGateway={fixedGatewayUrl !== undefined}
          activeEnvId={activeEnvId}
          onSwitchEnv={onSwitchEnv}
          settingsBar={
            <SettingsBar
              key={`${activeEnvId ?? "bootstrap"}|${activeToken.length}`}
              environments={envState.environments}
              fixedGatewayUrl={fixedGatewayUrl}
              activeEnvId={activeEnvId}
              initial={{
                name: activeEnv?.name ?? "",
                gatewayUrl,
                managementToken: activeToken,
              }}
              onSave={onSaveSettings}
              onCreate={onCreateEnv}
              onSwitch={onSwitchEnv}
              onDelete={onDeleteEnv}
              api={api}
            />
          }
        />
      )}

      {confirmDialog}
      {toast}
    </div>
  );
}

/**
 * 壳层主体（UI 2.0 #11）：固定侧栏（品牌/环境下拉/视角切换/导航/环境设置入口）
 * + main（环境设置页或既有面板 + 页脚同步条）。页面与视角状态归本组件私有，
 * 由外层 key={envId} 重挂载整体重置。视角切换仅改变导航分组，不授予权限
 * （面板渲染门控仍由 identity 决定，对应旧 showSelfTabs 语义）。
 */
function ShellBody({
  identity,
  configured,
  credentialInvalid,
  meError,
  api,
  gatewayUrl,
  environments,
  fixedGateway,
  activeEnvId,
  onSwitchEnv,
  settingsBar,
}: {
  identity: Identity | null;
  configured: boolean;
  credentialInvalid: boolean;
  meError: string | null;
  api: AdminApi | null;
  gatewayUrl: string;
  environments: Array<{ id: string; name: string }>;
  fixedGateway: boolean;
  activeEnvId: string | null;
  onSwitchEnv: (envId: string) => void;
  settingsBar: React.ReactNode;
}) {
  const { t } = useTranslation();
  const settingsTitle = t(fixedGateway ? "settings.connectionTitle" : "settings.pageTitle");
  const pageFromHash = (): Page => window.location.hash === "#/my-usage-analysis" ? "my-usage-analysis" : window.location.hash === "#/my-overview" ? "my-overview" : window.location.hash === "#/usage-analysis" ? "usage-analysis" : "overview";
  const [activePage, updateActivePage] = useState<Page>(pageFromHash);
  const [analysisContext, setAnalysisContext] = useState<UsageAnalysisContext | undefined>();
  const [personalAnalysisContext, setPersonalAnalysisContext] = useState<UsageAnalysisContext | undefined>();
  const setActivePage = (page: Page) => {
    updateActivePage(page);
    if (["overview", "usage-analysis", "my-overview", "my-usage-analysis"].includes(page)) window.location.hash = `/${page}`;
    else if (["#/overview", "#/usage-analysis", "#/my-overview", "#/my-usage-analysis"].includes(window.location.hash)) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  };
  useEffect(() => {
    const onHash = () => { updateActivePage(pageFromHash()); if (window.location.hash.startsWith("#/my-")) setPerspectivePref("personal"); else if (["#/overview", "#/usage-analysis"].includes(window.location.hash)) setPerspectivePref("admin"); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const [perspectivePref, setPerspectivePref] = useState<Perspective>(() => window.location.hash.startsWith("#/my-") ? "personal" : "admin");

  const isAdmin = identity?.role === "administrator";
  // administrator（有真实 user id）同样是用户：自助面板照常可用，范围限定
  // 在自己的 user 上；虚拟管理员（引导/CF Access，无 user id）没有「自己」，
  // 只保留全局面板。
  const showSelfTabs = identity !== null && (identity.role === "user" || identity.id !== null);
  // 视角（UI 2.0 #11）：能看管理导航 = administrator；能看个人导航 = showSelfTabs；
  // 两者都能看（administrator 且有真实 user id）才出现切换按钮。
  const canShowAdminNav = identity !== null && isAdmin;
  const perspective: Perspective = canShowAdminNav
    ? (showSelfTabs ? perspectivePref : "admin")
    : "personal";
  const canTogglePerspective = canShowAdminNav && showSelfTabs;
  const navTabs = NAV_TABS[perspective];
  // 页面合法性：当前页不属于当前视角导航（视角切换/身份变化后）→ 回该视角首页。
  const pageIsValid = activePage === "settings" || navTabs.includes(activePage as Tab);
  const activePageOrFallback: Page = pageIsValid ? activePage : FALLBACK_PAGE[perspective];

  return (
    <div className="shell-body">
      <aside className="sidebar">
        {/* 环境下拉一键切换（UI 2.0 #11）：语义与设置页 chips 相同——切活跃
            标记 + 分槽凭证加载，切换不删除任何数据。 */}
        {!fixedGateway && environments.length > 0 && (
          <EnvSelect
            environments={environments}
            activeEnvId={activeEnvId}
            onSwitch={onSwitchEnv}
            ariaLabel={t("shell.envLabel")}
          />
        )}
        {canTogglePerspective && (
          <div className="perspective" role="group" aria-label={t("shell.perspectiveLabel")}>
            <button
              type="button"
              aria-pressed={perspective === "admin"}
              className={perspective === "admin" ? "active" : ""}
              onClick={() => {
                setPerspectivePref("admin");
                setActivePage("overview");
              }}
            >
              {t("shell.perspectiveAdmin")}
            </button>
            <button
              type="button"
              aria-pressed={perspective === "personal"}
              className={perspective === "personal" ? "active" : ""}
              onClick={() => {
                // 切到个人视角落「我的总览」（spec 故事 12）。
                setPerspectivePref("personal");
                setActivePage("my-overview");
              }}
            >
              {t("shell.perspectivePersonal")}
            </button>
          </div>
        )}
        {identity !== null && (
          <nav className="sidenav" aria-label={t("shell.navLabel")}>
            {navTabs.map((tabId) => {
              const Icon = TAB_ICONS[tabId];
              return (
                <button
                  key={tabId}
                  type="button"
                  className={activePageOrFallback === tabId ? "active" : ""}
                  onClick={() => setActivePage(tabId)}
                >
                  <Icon className="nav-ico" size={16} aria-hidden="true" />
                  {t(`tabs.${tabId}`)}
                </button>
              );
            })}
          </nav>
        )}
        <button
          type="button"
          className={`sidenav-button sidenav-settings ${activePageOrFallback === "settings" ? "active" : ""}`}
          onClick={() => setActivePage("settings")}
        >
          <Settings className="nav-ico" size={16} aria-hidden="true" />
          {fixedGateway ? settingsTitle : t("shell.settingsEntry")}
        </button>
      </aside>

      <main className="main">
        <div className="main-content">
        {!configured ? (
          <section className="panel-card">
            <h2>{settingsTitle}</h2>
            <p className="hint">{t(fixedGateway ? "app.hintConnectCurrent" : "app.hintConfigure")}</p>
            {settingsBar}
          </section>
        ) : credentialInvalid ? (
          <section className="panel-card">
            <h2>{settingsTitle}</h2>
            <p className="error" role="alert">{t("app.credentialInvalid")}</p>
            {settingsBar}
          </section>
        ) : meError !== null ? (
          <p className="error" role="alert">{t("app.meError", { message: meError })}</p>
        ) : identity === null ? (
          <p className="hint">{t("app.verifying")}</p>
        ) : activePageOrFallback === "settings" ? (
          <section className="panel-card">
            <h2>{settingsTitle}</h2>
            {settingsBar}
          </section>
        ) : (
          <>
            {api && (activePageOrFallback === "overview" || activePageOrFallback === "usage-analysis") && <div hidden={activePageOrFallback !== "overview"}><InstrumentOverview key={activeEnvId} api={api} onViewLogs={() => setActivePage("logs")} onAnalyze={context => { setAnalysisContext(context); setActivePage("usage-analysis"); }} /></div>}
            {api && activePageOrFallback === "usage-analysis" && <UsageAnalysis api={api} context={analysisContext} onBack={() => setActivePage("overview")} />}
            {api && activePageOrFallback === "logs" && <RawLogPanel api={api} />}
            {api && activePageOrFallback === "providers" && <ProvidersPanel api={api} />}
            {api && activePageOrFallback === "keys" && <KeysPanel api={api} />}
            {api && activePageOrFallback === "mappings" && <MappingsPanel api={api} />}
            {api && activePageOrFallback === "users" && <UsersPanel api={api} />}
            {api && identity.id !== null && (activePageOrFallback === "my-overview" || activePageOrFallback === "my-usage-analysis") && <div hidden={activePageOrFallback !== "my-overview"}><InstrumentOverview key={`personal-${activeEnvId}-${identity.id}`} api={api} identity={identity} onViewLogs={() => setActivePage("my-logs")} onAnalyze={context => { setPersonalAnalysisContext(context); setActivePage("my-usage-analysis"); }} /></div>}
            {api && identity.id !== null && activePageOrFallback === "my-usage-analysis" && <UsageAnalysis api={api} identity={identity} context={personalAnalysisContext} onBack={() => setActivePage("my-overview")} />}
            {api && activePageOrFallback === "my-logs" && <RawLogPanel api={api} identity={identity} selfOnly />}
            {api && activePageOrFallback === "my-keys" && <MyKeysPanel api={api} identity={identity} />}
            {api && activePageOrFallback === "my-models" && <MyModelsPanel api={api} baseUrl={gatewayUrl} />}
          </>
        )}
        </div>
      </main>
    </div>
  );
}
