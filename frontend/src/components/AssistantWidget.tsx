// frontend/src/components/AssistantWidget.tsx
// ==================================================================
// FALVEX - Global AI Assistant Widget
// ------------------------------------------------------------------
// متاح في كل صفحات الداشبورد (مounted مرة واحدة في DashboardLayout):
//   - بيفضل عايش أثناء التنقل، فالمحادثة الحالية محفوظة.
//   - بيبعت صفحة المسار الحالية تلقائيًا في page.
//   - SSE streaming عبر POST /assistant/chat (fetch + ReadableStream).
//   - إدارة المحادثات القديمة (عرض/استكمال/حذف) + Feedback.
//   - الألوان/الـ tokens من نظام FALVEX، والـ mark من EyeTracker.
// ==================================================================

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Clock,
  Copy,
  History,
  Info,
  Loader2,
  RotateCcw,
  Send,
  Square,
  SquarePen,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  User,
  X,
} from "lucide-react";

import { useToast } from "./ui/Toast";
import { Button, Modal } from "./ui/kit";
import EyeTracker from "./ui/EyeTracker";
import Markdown from "../pages/reports/Markdown";
import { listServers } from "../services/serversService";
import { listReports } from "../services/reportsService";
import {
  ASSISTANT_LIVE_CONTEXT_PAGES,
  ASSISTANT_MAX_MESSAGE_LENGTH,
  AssistantApiError,
  deleteAssistantConversation,
  getAssistantConversationMessages,
  isAbortError,
  listAssistantConversations,
  streamAssistantChat,
  submitAssistantFeedback,
  type AssistantConversationSummary,
  type AssistantFeedbackValue,
  type AssistantLanguage,
  type AssistantMessageDto,
  type AssistantMessageRole,
  type AssistantMessageUsage,
  type AssistantPageKey,
  type AssistantPagination,
  type AssistantUsage,
} from "../services/assistantService";
import {
  selectHasPermission,
  useAuthStore,
} from "../store/authStore";
import { useAssistantStore } from "../store/assistantStore";
import {
  cn,
  formatMs,
  formatNumber,
  formatRelativeTime,
} from "../utils/format";

const MAX_INPUT = ASSISTANT_MAX_MESSAGE_LENGTH;

const PAGE_NAV_KEY: Record<AssistantPageKey, string> = {
  dashboard: "dashboard",
  servers: "servers",
  "security-events": "securityEvents",
  reputation: "reputation",
  organizations: "organization",
  team: "team",
  policies: "policies",
  behavior: "behavior",
  reports: "reports",
  notifications: "notifications",
  simulation: "simulation",
  profile: "profile",
};

function resolvePageKey(pathname: string): AssistantPageKey {
  const first = pathname.split("/").filter(Boolean)[0] ?? "dashboard";
  return (Object.keys(PAGE_NAV_KEY) as string[]).includes(first)
    ? (first as AssistantPageKey)
    : "dashboard";
}

/** نفس شرط zod optionalUuid في الـ Backend — عمرنا ما نبعت ID عشوائي */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asValidUuid(value: string | null | undefined): string | null {
  return value && UUID_RE.test(value) ? value : null;
}

interface ContextOption {
  id: string;
  label: string;
}

interface UiMessage {
  id: string;
  /** message id من الـ Backend (لازم للـ Feedback) */
  serverId: string | null;
  role: AssistantMessageRole;
  content: string;
  createdAt: string;
  feedback: AssistantFeedbackValue | null;
  feedbackAt?: string | null;
  usage: AssistantMessageUsage | null;
  streaming?: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  cancelled?: boolean;
}

function dtoToUiMessage(m: AssistantMessageDto): UiMessage {
  return {
    id: m.id,
    serverId: m.id,
    role: m.role === "ASSISTANT" ? "ASSISTANT" : "USER",
    content: m.content,
    createdAt: m.createdAt,
    feedback: m.feedback,
    feedbackAt: m.feedbackAt,
    usage: m.usage,
  };
}

function toUsage(
  usage: AssistantUsage | AssistantMessageUsage | null | undefined,
): AssistantMessageUsage | null {
  if (!usage) return null;
  return {
    model: usage.model ?? null,
    promptTokens: usage.promptTokens ?? null,
    candidatesTokens: usage.candidatesTokens ?? null,
    totalTokens: usage.totalTokens ?? null,
    cachedContentTokens: usage.cachedContentTokens ?? null,
    usageAvailable: usage.usageAvailable ?? null,
    durationMs: usage.durationMs ?? null,
  };
}

function usageText(usage: AssistantMessageUsage | null): string | null {
  if (!usage) return null;
  const parts: string[] = [];
  if (usage.model) parts.push(usage.model);
  if (usage.usageAvailable !== false && typeof usage.totalTokens === "number")
    parts.push(`${formatNumber(usage.totalTokens)} tok`);
  if (typeof usage.durationMs === "number" && usage.durationMs > 0)
    parts.push(formatMs(usage.durationMs));
  return parts.length > 0 ? parts.join(" · ") : null;
}

function IconButton({
  label,
  onClick,
  icon: Icon,
  active = false,
  disabled = false,
  className,
}: {
  label: string;
  onClick: () => void;
  icon: typeof X;
  active?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cn(
        "flex h-8 w-8 items-center justify-center rounded-xl border border-transparent text-slate-400 transition hover:border-white/10 hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-40",
        active && "border-cyan-400/25 bg-cyan-500/10 text-cyan-200",
        className,
      )}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}

export default function AssistantWidget() {
  const { t, i18n } = useTranslation(["assistant", "nav", "common"]);
  const toast = useToast();
  const location = useLocation();
  const canUse = useAuthStore(selectHasPermission("assistant:use"));
  const canViewServers = useAuthStore(selectHasPermission("servers:view"));
  const canViewReports = useAuthStore(selectHasPermission("reports:view"));

  const open = useAssistantStore((s) => s.open);
  const setOpen = useAssistantStore((s) => s.setOpen);
  const contextIds = useAssistantStore((s) => s.context);
  const setContext = useAssistantStore((s) => s.setContext);
  const clearContext = useAssistantStore((s) => s.clearContext);
  const openRequestId = useAssistantStore((s) => s.openRequestId);
  const openFresh = useAssistantStore((s) => s.openFresh);

  const pageKey = resolvePageKey(location.pathname);
  const pageLabel = t(`nav:items.${PAGE_NAV_KEY[pageKey]}`, pageKey);
  const hasLiveContext = ASSISTANT_LIVE_CONTEXT_PAGES.includes(pageKey);
  const isAr = Boolean(i18n.language?.startsWith("ar"));
  const dir = i18n.dir(i18n.language);

  // ---------------- chat state ----------------
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedbackBusyId, setFeedbackBusyId] = useState<string | null>(null);
  const [loadingConversation, setLoadingConversation] = useState(false);

  // ---------------- history state ----------------
  const [showHistory, setShowHistory] = useState(false);
  const [conversations, setConversations] = useState<
    AssistantConversationSummary[]
  >([]);
  const [convPagination, setConvPagination] =
    useState<AssistantPagination | null>(null);
  const [loadingConversations, setLoadingConversations] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [convError, setConvError] = useState<string | null>(null);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const [confirmDelete, setConfirmDelete] =
    useState<AssistantConversationSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  // ---------------- optional server/report context ----------------
  const [serverOptions, setServerOptions] = useState<ContextOption[]>([]);
  const [reportOptions, setReportOptions] = useState<ContextOption[]>([]);
  const [serverOptionsLoading, setServerOptionsLoading] = useState(false);
  const [reportOptionsLoading, setReportOptionsLoading] = useState(false);
  const serverLoadedRef = useRef(false);
  const reportLoadedRef = useRef(false);

  const runIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lastOpenRequestRef = useRef(openRequestId);
  const mountedRef = useRef(true);

  const describeError = useCallback(
    (err: unknown): string => {
      const apiErr = err instanceof AssistantApiError ? err : null;
      const code = apiErr?.code ?? "UNKNOWN_ERROR";
      const retry = apiErr?.retryAfterSec;
      const fallback = apiErr?.message || t("assistant:errors.unknown");
      switch (code) {
        case "VALIDATION_ERROR":
          return t("assistant:errors.validation");
        case "UNAUTHORIZED":
          return t("assistant:errors.unauthorized");
        case "FORBIDDEN_PERMISSION":
          return t("assistant:errors.forbidden");
        case "CONVERSATION_NOT_FOUND":
          return t("assistant:errors.conversationNotFound");
        case "MESSAGE_NOT_FOUND":
          return t("assistant:errors.messageNotFound");
        case "SERVER_NOT_FOUND":
          return t("assistant:errors.serverNotFound");
        case "REPORT_NOT_FOUND":
          return t("assistant:errors.reportNotFound");
        case "ORGANIZATION_NOT_FOUND":
          return t("assistant:errors.organizationNotFound");
        case "CONVERSATION_HISTORY_DISABLED":
          return t("assistant:errors.historyDisabled");
        case "ASSISTANT_RATE_LIMITED":
          return typeof retry === "number"
            ? t("assistant:errors.rateLimitedRetry", { seconds: retry })
            : t("assistant:errors.rateLimited");
        case "ASSISTANT_DAILY_LIMIT_REACHED":
          return t("assistant:errors.dailyLimit");
        case "AI_MONTHLY_BUDGET_EXCEEDED":
          return t("assistant:errors.budgetExceeded");
        case "INVALID_FEEDBACK_TARGET":
          return t("assistant:errors.invalidFeedbackTarget");
        case "DATABASE_ERROR":
          return t("assistant:errors.databaseError");
        case "INTERNAL_ERROR":
          return t("assistant:errors.internal");
        case "PROVIDER_RATE_LIMITED":
          return t("assistant:errors.providerRateLimited");
        case "PROVIDER_TIMEOUT":
          return t("assistant:errors.providerTimeout");
        case "REQUEST_CANCELLED":
          return t("assistant:errors.requestCancelled");
        case "PROVIDER_UNAVAILABLE":
        case "ASSISTANT_UNAVAILABLE":
          return t("assistant:errors.unavailable");
        case "PROVIDER_INVALID_RESPONSE":
          return t("assistant:errors.invalidResponse");
        case "CONTEXT_TOO_LARGE":
          return t("assistant:errors.contextTooLarge");
        case "PROVIDER_BAD_REQUEST":
          return t("assistant:errors.providerBadRequest");
        case "PROVIDER_ERROR":
        case "ASSISTANT_GENERATION_FAILED":
          return t("assistant:errors.generationFailed");
        case "STREAM_INTERRUPTED":
          return t("assistant:errors.streamInterrupted");
        case "STREAM_UNAVAILABLE":
          return t("assistant:errors.unavailable");
        case "NETWORK_ERROR":
          return t("assistant:errors.network");
        default:
          return fallback;
      }
    },
    [t],
  );

  const startNewChat = useCallback(() => {
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    sendingRef.current = false;
    setConversationId(null);
    setMessages([]);
    setError(null);
    setSending(false);
    setShowHistory(false);
    setLoadingConversation(false);
    setInput("");
  }, []);

  // طلب فتح خارجي من أي صفحة (ممكن يكون بسياق serverId/reportId أو محادثة جديدة)
  useEffect(() => {
    if (openRequestId === lastOpenRequestRef.current) return;
    lastOpenRequestRef.current = openRequestId;
    if (openFresh) startNewChat();
  }, [openRequestId, openFresh, startNewChat]);

  // إيقاف أي stream شغال عند الخروج من الداشبورد
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      runIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      sendingRef.current = false;
      mountedRef.current = false;
    };
  }, []);

  // لو المستخدم فقد صلاحية assistant:use: أوقف الطلب وامسح السياق
  useEffect(() => {
    if (!canUse) {
      runIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      sendingRef.current = false;
      setSending(false);
      clearContext();
    }
  }, [canUse, clearContext]);

  // اقفل اللوحة بـ Escape (إلا لو مودال الحذف مفتوح)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !confirmDelete) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, confirmDelete, setOpen]);

  // قوائم السياق الاختيارية (servers / reports) — بنحمّلها من الـ API الحقيقي
  // وبنعرضها بس لو المستخدم عنده صلاحية العرض.
  useEffect(() => {
    if (!open || showHistory || !canUse) return;

    if (
      pageKey === "servers" &&
      canViewServers &&
      !serverLoadedRef.current
    ) {
      serverLoadedRef.current = true;
      setServerOptionsLoading(true);
      listServers({ page: 1, limit: 50, sortBy: "domain", sortOrder: "asc" })
        .then((res) => {
          if (!mountedRef.current) return;
          setServerOptions(
            res.data.map((s) => ({ id: s.id, label: s.domain })),
          );
        })
        .catch(() => {
          if (mountedRef.current) serverLoadedRef.current = false;
        })
        .finally(() => {
          if (mountedRef.current) setServerOptionsLoading(false);
        });
    }

    if (
      pageKey === "reports" &&
      canViewReports &&
      !reportLoadedRef.current
    ) {
      reportLoadedRef.current = true;
      setReportOptionsLoading(true);
      listReports({ page: 1, limit: 20, sortBy: "createdAt", sortOrder: "desc" })
        .then((res) => {
          if (!mountedRef.current) return;
          setReportOptions(
            res.data.map((r) => ({ id: r.id, label: r.title || r.type })),
          );
        })
        .catch(() => {
          if (mountedRef.current) reportLoadedRef.current = false;
        })
        .finally(() => {
          if (mountedRef.current) setReportOptionsLoading(false);
        });
    }

  }, [open, showHistory, canUse, pageKey, canViewServers, canViewReports]);

  // تحميل قائمة المحادثات لما بنفتح تبويب History
  useEffect(() => {
    if (!open || !showHistory || !canUse) return;
    let cancelled = false;
    setLoadingConversations(true);
    setConvError(null);
    listAssistantConversations(1, 20)
      .then((res) => {
        if (cancelled) return;
        setConversations(res.data);
        setConvPagination(res.pagination);
      })
      .catch((err) => {
        if (cancelled) return;
        setConvError(describeError(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingConversations(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, showHistory, canUse, historyRefreshKey, describeError]);

  // Auto scroll لآخر رسالة (داخل جسم المحادثة فقط)
  useEffect(() => {
    if (!open || showHistory) return;
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: sending ? "auto" : "smooth",
    });
  }, [messages, open, showHistory, sending]);

  const loadMoreConversations = async () => {
    if (!convPagination?.hasNextPage || loadingMore) return;
    setLoadingMore(true);
    try {
      const nextPage = convPagination.page + 1;
      const res = await listAssistantConversations(nextPage, 20);
      setConversations((prev) => {
        const existing = new Set(prev.map((c) => c.id));
        return [...prev, ...res.data.filter((c) => !existing.has(c.id))];
      });
      setConvPagination(res.pagination);
    } catch (err) {
      toast.error(t("assistant:errors.loadHistoryFailed"), describeError(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const openConversation = async (id: string) => {
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    sendingRef.current = false;
    setSending(false);
    setShowHistory(false);
    setError(null);
    setConversationId(id);
    setMessages([]);
    setLoadingConversation(true);
    const myRun = runIdRef.current;
    try {
      const list = await getAssistantConversationMessages(id);
      if (myRun !== runIdRef.current) return;
      setMessages(list.map(dtoToUiMessage));
    } catch (err) {
      if (myRun !== runIdRef.current) return;
      const apiErr = err instanceof AssistantApiError ? err : null;
      if (
        apiErr?.code === "CONVERSATION_NOT_FOUND" ||
        apiErr?.status === 404
      ) {
        setConversationId(null);
        setMessages([]);
        toast.info(
          t("assistant:history.expired"),
          describeError(err),
        );
        setHistoryRefreshKey((k) => k + 1);
      } else {
        setConversationId(null);
        const message = describeError(err);
        setError(message);
        toast.error(
          t("assistant:errors.loadConversationFailed"),
          message,
        );
      }
    } finally {
      if (myRun === runIdRef.current) setLoadingConversation(false);
    }
  };

  const confirmDeleteConversation = async () => {
    if (!confirmDelete || deleting) return;
    const target = confirmDelete;
    setDeleting(true);
    try {
      await deleteAssistantConversation(target.id);
      setConversations((prev) => prev.filter((c) => c.id !== target.id));
      if (conversationId === target.id) startNewChat();
      setConfirmDelete(null);
      toast.success(t("assistant:history.deleted"));
      setHistoryRefreshKey((k) => k + 1);
    } catch (err) {
      const apiErr = err instanceof AssistantApiError ? err : null;
      if (apiErr?.code === "CONVERSATION_NOT_FOUND" || apiErr?.status === 404) {
        setConversations((prev) => prev.filter((c) => c.id !== target.id));
        if (conversationId === target.id) startNewChat();
        setConfirmDelete(null);
        toast.info(t("assistant:history.deleted"), describeError(err));
        setHistoryRefreshKey((k) => k + 1);
      } else {
        toast.error(
          t("assistant:delete.failed"),
          describeError(err),
        );
      }
    } finally {
      setDeleting(false);
    }
  };

  const send = async (raw: string) => {
    if (!canUse || sending || sendingRef.current) return;
    const message = raw.trim();
    if (!message) return;
    if (message.length > MAX_INPUT) {
      setError(t("assistant:composer.tooLong", { max: MAX_INPUT }));
      return;
    }

    setError(null);
    setInput("");
    sendingRef.current = true;
    setSending(true);
    const myRun = ++runIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    const language: AssistantLanguage = isAr ? "ar" : "en";
    const pageAtSend = pageKey;
    const serverIdAtSend = asValidUuid(contextIds.serverId);
    const reportIdAtSend = asValidUuid(contextIds.reportId);

    let activeConversationId = conversationId;
    let retriedFresh = false;
    let userMsgId = `local-u-${Date.now()}`;
    let assistantMsgId = `local-a-${Date.now()}`;
    const baseUserMsg: UiMessage = {
      id: userMsgId,
      serverId: null,
      role: "USER",
      content: message,
      createdAt: new Date().toISOString(),
      feedback: null,
      usage: null,
    };
    const baseAssistantMsg: UiMessage = {
      id: assistantMsgId,
      serverId: null,
      role: "ASSISTANT",
      content: "",
      createdAt: new Date().toISOString(),
      feedback: null,
      usage: null,
      streaming: true,
    };
    setMessages((prev) => [...prev, { ...baseUserMsg }, { ...baseAssistantMsg }]);

    const patchAssistant = (patch: Partial<UiMessage>) => {
      if (myRun !== runIdRef.current) return;
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantMsgId ? { ...m, ...patch } : m)),
      );
    };
    const appendDelta = (delta: string) => {
      if (myRun !== runIdRef.current) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantMsgId ? { ...m, content: m.content + delta } : m,
        ),
      );
    };

    try {
      for (;;) {
        try {
          await streamAssistantChat(
            {
              message,
              page: pageAtSend,
              serverId: serverIdAtSend,
              reportId: reportIdAtSend,
              conversationId: activeConversationId,
              language,
            },
            {
              onStart: (p) => {
                if (myRun !== runIdRef.current) return;
                if (p.conversationId) {
                  activeConversationId = p.conversationId;
                  setConversationId(p.conversationId);
                }
                if (p.userMessageId) {
                  const uid = p.userMessageId;
                  setMessages((prev) =>
                    prev.map((m) =>
                      m.id === userMsgId ? { ...m, serverId: uid } : m,
                    ),
                  );
                }
              },
              onDelta: appendDelta,
              onComplete: (p) => {
                if (myRun !== runIdRef.current) return;
                if (p.conversationId) {
                  activeConversationId = p.conversationId;
                  setConversationId(p.conversationId);
                }
                patchAssistant({
                  serverId: p.assistantMessageId,
                  streaming: false,
                  usage: toUsage(p.usage),
                });
              },
            },
            controller.signal,
          );
          if (myRun === runIdRef.current) {
            patchAssistant({ streaming: false });
            setHistoryRefreshKey((k) => k + 1);
          }
          break;
        } catch (err) {
          if (myRun !== runIdRef.current) break;
          if (controller.signal.aborted || isAbortError(err)) {
            patchAssistant({ streaming: false, cancelled: true });
            break;
          }
          const apiErr =
            err instanceof AssistantApiError
              ? err
              : new AssistantApiError(
                  "UNKNOWN_ERROR",
                  err instanceof Error ? err.message : t("assistant:errors.unknown"),
                );

          // المحادثة انتهت/اتمسحت → ابدأ محادثة جديدة تلقائيًا بنفس الرسالة
          if (
            !retriedFresh &&
            activeConversationId &&
            (apiErr.code === "CONVERSATION_NOT_FOUND" ||
              apiErr.code === "CONVERSATION_HISTORY_DISABLED")
          ) {
            retriedFresh = true;
            activeConversationId = null;
            setConversationId(null);
            toast.info(t("assistant:history.expired"));
            const freshUserId = `local-u-${Date.now()}-fresh`;
            const freshAssistantId = `local-a-${Date.now()}-fresh`;
            userMsgId = freshUserId;
            assistantMsgId = freshAssistantId;
            setMessages([
              {
                ...baseUserMsg,
                id: freshUserId,
                serverId: null,
                createdAt: new Date().toISOString(),
              },
              {
                ...baseAssistantMsg,
                id: freshAssistantId,
                serverId: null,
                content: "",
                createdAt: new Date().toISOString(),
                streaming: true,
                cancelled: false,
                errorCode: null,
                errorMessage: null,
              },
            ]);
            continue;
          }

          // سياق قديم/غير متاح: امسحه عشان المستخدم يقدر يكمل بدونه
          if (apiErr.code === "SERVER_NOT_FOUND" && serverIdAtSend) {
            setContext({ serverId: null });
          }
          if (apiErr.code === "REPORT_NOT_FOUND" && reportIdAtSend) {
            setContext({ reportId: null });
          }

          patchAssistant({
            streaming: false,
            errorCode: apiErr.code,
            errorMessage: describeError(apiErr),
          });
          break;
        }
      }
    } finally {
      if (myRun === runIdRef.current) {
        setSending(false);
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
        sendingRef.current = false;
      }
    }
  };

  const stopStreaming = () => {
    abortRef.current?.abort();
  };

  const copyMessage = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(
        () => setCopiedId((cur) => (cur === id ? null : cur)),
        1600,
      );
    } catch {
      // clipboard may be unavailable
    }
  };

  const sendFeedback = async (
    message: UiMessage,
    value: AssistantFeedbackValue,
  ) => {
    if (!message.serverId || message.role !== "ASSISTANT" || feedbackBusyId)
      return;
    if (message.feedback === value) return;
    setFeedbackBusyId(message.id);
    try {
      const res = await submitAssistantFeedback(message.serverId, value);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === message.id
            ? { ...m, feedback: res.feedback, feedbackAt: res.feedbackAt }
            : m,
        ),
      );
    } catch (err) {
      toast.error(t("assistant:feedback.failed"), describeError(err));
    } finally {
      setFeedbackBusyId(null);
    }
  };

  const suggestions = useMemo(
    () => [
      t("assistant:welcome.suggestions.attention"),
      t("assistant:welcome.suggestions.risks"),
      t("assistant:welcome.suggestions.next"),
    ],
    [t],
  );

  if (!canUse) return null;

  const inputTooLong = input.trim().length > MAX_INPUT;
  const showServerPicker = pageKey === "servers" && canViewServers;
  const showReportPicker = pageKey === "reports" && canViewReports;
  const selectedServerLabel = contextIds.serverId
    ? (serverOptions.find((o) => o.id === contextIds.serverId)?.label ??
      t("assistant:chat.contextServer"))
    : null;
  const selectedReportLabel = contextIds.reportId
    ? (reportOptions.find((o) => o.id === contextIds.reportId)?.label ??
      t("assistant:chat.contextReport"))
    : null;
  const serverSelectOptions =
    contextIds.serverId &&
    !serverOptions.some((o) => o.id === contextIds.serverId)
      ? [
          {
            id: contextIds.serverId,
            label: t("assistant:context.selectedServer"),
          },
          ...serverOptions,
        ]
      : serverOptions;
  const reportSelectOptions =
    contextIds.reportId &&
    !reportOptions.some((o) => o.id === contextIds.reportId)
      ? [
          {
            id: contextIds.reportId,
            label: t("assistant:context.selectedReport"),
          },
          ...reportOptions,
        ]
      : reportOptions;
  const serverPickerVisible =
    showServerPicker &&
    (serverOptionsLoading || serverSelectOptions.length > 0);
  const reportPickerVisible =
    showReportPicker &&
    (reportOptionsLoading || reportSelectOptions.length > 0);

  return (
    <>
      <div
        dir={dir}
        className="pointer-events-none fixed inset-x-0 bottom-0 z-[55] flex flex-col items-end gap-3 p-4 sm:p-6"
      >
        {open && (
          <section
            dir={dir}
            role="dialog"
            aria-label={t("assistant:header.title")}
            className="falvex-anim-fade-up pointer-events-auto flex h-[min(690px,calc(100dvh-8.5rem))] min-h-[320px] w-[min(420px,calc(100vw-2rem))] flex-col overflow-hidden rounded-3xl border border-white/10 bg-ink-900/95 text-slate-100 shadow-2xl shadow-black/60 backdrop-blur-xl"
          >
            <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-cyan-300/50 to-transparent" />

            {/* ---------- Header ---------- */}
            <header className="flex shrink-0 items-center gap-2.5 border-b border-white/8 bg-white/[0.015] px-4 py-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-white/10 bg-ink-950/60">
                <span className="falvex-assistant-eyt pointer-events-none block">
                  <EyeTracker idle size={30} eyeScale={1.15} />
                </span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-white">
                  {showHistory
                    ? t("assistant:history.title")
                    : t("assistant:header.title")}
                </p>
                <p className="truncate text-[11px] text-slate-500">
                  {showHistory
                    ? t("assistant:history.subtitle")
                    : pageLabel}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {showHistory ? (
                  <IconButton
                    label={t("assistant:actions.back")}
                    icon={ArrowLeft}
                    onClick={() => setShowHistory(false)}
                  />
                ) : (
                  <>
                    <IconButton
                      label={t("assistant:actions.history")}
                      icon={History}
                      onClick={() => setShowHistory(true)}
                    />
                    <IconButton
                      label={t("assistant:actions.newChat")}
                      icon={SquarePen}
                      onClick={startNewChat}
                    />
                  </>
                )}
                <IconButton
                  label={t("assistant:actions.close")}
                  icon={X}
                  onClick={() => setOpen(false)}
                />
              </div>
            </header>

            {/* ---------- Page / context strip ---------- */}
            {!showHistory && (
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-white/6 px-4 py-2 text-[10px] text-slate-500">
                <span className="rounded-full border border-white/8 bg-white/3 px-2 py-0.5 text-slate-400">
                  {pageLabel}
                </span>
                {hasLiveContext ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/15 bg-emerald-400/5 px-2 py-0.5 text-emerald-300/80">
                    <span className="h-1 w-1 rounded-full bg-emerald-400" />
                    {t("assistant:header.liveContext")}
                  </span>
                ) : (
                  <span
                    title={t("assistant:header.limitedContextHint")}
                    className="inline-flex items-center gap-1 rounded-full border border-white/8 bg-white/2 px-2 py-0.5"
                  >
                    <Info className="h-2.5 w-2.5" />
                    {t("assistant:header.limitedContext")}
                  </span>
                )}
                {serverPickerVisible && (
                  <label
                    title={t("assistant:context.labelServer")}
                    className="inline-flex min-w-0 items-center rounded-full border border-indigo-400/20 bg-indigo-500/8 px-2 py-0.5 text-indigo-200/90"
                  >
                    <span className="sr-only">
                      {t("assistant:context.labelServer")}
                    </span>
                    <select
                      dir="auto"
                      value={contextIds.serverId ?? ""}
                      disabled={serverOptionsLoading}
                      onChange={(e) =>
                        setContext({ serverId: e.target.value || null })
                      }
                      className="max-w-[160px] cursor-pointer truncate bg-transparent text-[10px] text-indigo-200/90 outline-none disabled:cursor-wait"
                    >
                      <option value="" className="bg-ink-900 text-slate-200">
                        {serverOptionsLoading
                          ? t("assistant:context.loading")
                          : t("assistant:context.noneServer")}
                      </option>
                      {serverSelectOptions.map((o) => (
                        <option
                          key={o.id}
                          value={o.id}
                          className="bg-ink-900 text-slate-200"
                        >
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {reportPickerVisible && (
                  <label
                    title={t("assistant:context.labelReport")}
                    className="inline-flex min-w-0 items-center rounded-full border border-indigo-400/20 bg-indigo-500/8 px-2 py-0.5 text-indigo-200/90"
                  >
                    <span className="sr-only">
                      {t("assistant:context.labelReport")}
                    </span>
                    <select
                      dir="auto"
                      value={contextIds.reportId ?? ""}
                      disabled={reportOptionsLoading}
                      onChange={(e) =>
                        setContext({ reportId: e.target.value || null })
                      }
                      className="max-w-[160px] cursor-pointer truncate bg-transparent text-[10px] text-indigo-200/90 outline-none disabled:cursor-wait"
                    >
                      <option value="" className="bg-ink-900 text-slate-200">
                        {reportOptionsLoading
                          ? t("assistant:context.loading")
                          : t("assistant:context.noneReport")}
                      </option>
                      {reportSelectOptions.map((o) => (
                        <option
                          key={o.id}
                          value={o.id}
                          className="bg-ink-900 text-slate-200"
                        >
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {contextIds.serverId && !serverPickerVisible && (
                  <button
                    type="button"
                    onClick={() => setContext({ serverId: null })}
                    title={t("assistant:actions.clearContext")}
                    aria-label={t("assistant:actions.clearContext")}
                    className="inline-flex max-w-[170px] items-center gap-1 rounded-full border border-indigo-400/20 bg-indigo-500/8 px-2 py-0.5 text-indigo-200/90 transition hover:border-indigo-300/40 hover:bg-indigo-500/15"
                  >
                    <span className="truncate">
                      {selectedServerLabel ?? t("assistant:chat.contextServer")}
                    </span>
                    <X className="h-2.5 w-2.5 shrink-0" />
                  </button>
                )}
                {contextIds.reportId && !reportPickerVisible && (
                  <button
                    type="button"
                    onClick={() => setContext({ reportId: null })}
                    title={t("assistant:actions.clearContext")}
                    aria-label={t("assistant:actions.clearContext")}
                    className="inline-flex max-w-[170px] items-center gap-1 rounded-full border border-indigo-400/20 bg-indigo-500/8 px-2 py-0.5 text-indigo-200/90 transition hover:border-indigo-300/40 hover:bg-indigo-500/15"
                  >
                    <span className="truncate">
                      {selectedReportLabel ?? t("assistant:chat.contextReport")}
                    </span>
                    <X className="h-2.5 w-2.5 shrink-0" />
                  </button>
                )}
              </div>
            )}

            {/* ---------- Body ---------- */}
            {showHistory ? (
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 py-3">
                {loadingConversations ? (
                  <div className="flex flex-col items-center justify-center gap-2 py-10 text-xs text-slate-500">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("assistant:history.loading")}
                  </div>
                ) : convError ? (
                  <div className="space-y-3 rounded-2xl border border-rose-500/20 bg-rose-500/5 p-4 text-xs text-rose-200">
                    <p dir="auto">{convError}</p>
                    <Button
                      size="sm"
                      icon={RotateCcw}
                      onClick={() => setHistoryRefreshKey((k) => k + 1)}
                    >
                      {t("assistant:actions.retry")}
                    </Button>
                  </div>
                ) : conversations.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
                    <History className="h-7 w-7 text-slate-600" />
                    <p className="mt-3 text-sm font-medium text-slate-300">
                      {t("assistant:history.emptyTitle")}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {t("assistant:history.emptyDescription")}
                    </p>
                  </div>
                ) : (
                  <>
                    {conversations.map((c) => (
                      <div
                        key={c.id}
                        className={cn(
                          "flex items-start gap-2 rounded-2xl border p-3 transition",
                          c.id === conversationId
                            ? "border-cyan-400/30 bg-cyan-500/8"
                            : "border-white/8 bg-white/[0.02] hover:border-white/15 hover:bg-white/[0.04]",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => void openConversation(c.id)}
                          className="min-w-0 flex-1 text-start"
                        >
                          <p
                            dir="auto"
                            className="line-clamp-2 text-xs leading-relaxed text-slate-200"
                          >
                            {c.lastMessagePreview ||
                              t("assistant:history.untitled")}
                          </p>
                          <div className="mt-1.5 flex items-center gap-1.5 text-[10px] text-slate-500">
                            <Clock className="h-3 w-3" />
                            <span>{formatRelativeTime(c.updatedAt)}</span>
                            {c.lastMessageRole && (
                              <span>
                                ·{" "}
                                {c.lastMessageRole === "ASSISTANT"
                                  ? t("assistant:chat.assistant")
                                  : t("assistant:chat.you")}
                              </span>
                            )}
                          </div>
                        </button>
                        <button
                          type="button"
                          aria-label={t("assistant:history.delete")}
                          title={t("assistant:history.delete")}
                          onClick={() => setConfirmDelete(c)}
                          className="rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-500/10 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                    {convPagination?.hasNextPage && (
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={loadingMore}
                        className="w-full"
                        onClick={() => void loadMoreConversations()}
                      >
                        {t("assistant:history.loadMore")}
                      </Button>
                    )}
                  </>
                )}
              </div>
            ) : (
              <div
                ref={bodyRef}
                className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4"
              >
                {loadingConversation ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-slate-500">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("assistant:history.loadingConversation")}
                  </div>
                ) : messages.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center px-2 py-4 text-center">
                    <span className="falvex-assistant-eyt block">
                      <EyeTracker idle size={82} eyeScale={1.05} />
                    </span>
                    <p className="mt-3 text-base font-semibold text-white">
                      {t("assistant:welcome.title")}
                    </p>
                    <p className="mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
                      {hasLiveContext
                        ? t("assistant:welcome.description")
                        : t("assistant:welcome.limitedDescription")}
                    </p>
                    <div className="mt-4 flex flex-wrap justify-center gap-2">
                      {suggestions.map((s) => (
                        <button
                          key={s}
                          type="button"
                          onClick={() => void send(s)}
                          className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-1.5 text-start text-[11px] text-slate-300 transition hover:border-cyan-400/30 hover:text-cyan-200"
                        >
                          {s}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  messages.map((m) => {
                    const line = usageText(m.usage);
                    return (
                      <div
                        key={m.id}
                        className={cn(
                          "falvex-anim-fade-up flex gap-2.5",
                          m.role === "USER" && "flex-row-reverse",
                        )}
                      >
                        {m.role === "ASSISTANT" ? (
                          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-ink-950/70">
                            <span className="falvex-assistant-eyt pointer-events-none block">
                              <EyeTracker
                                idle
                                size={22}
                                eyeScale={1.2}
                                eyeWidth={1.05}
                              />
                            </span>
                          </div>
                        ) : (
                          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-300">
                            <User className="h-3.5 w-3.5" />
                          </div>
                        )}

                        <div
                          className={cn(
                            "min-w-0 max-w-[85%] space-y-1.5",
                            m.role === "USER" && "flex flex-col items-end",
                          )}
                        >
                          <div
                            className={cn(
                              "rounded-2xl px-3.5 py-2.5",
                              m.role === "USER"
                                ? "bg-indigo-500/14 text-sm text-slate-100"
                                : "border border-white/8 bg-white/[0.03]",
                            )}
                          >
                            {m.role === "USER" ? (
                              <p
                                dir="auto"
                                className="whitespace-pre-wrap break-words text-[13px] leading-relaxed"
                              >
                                {m.content}
                              </p>
                            ) : (
                              <>
                                {m.content ? (
                                  <div className="min-w-0 break-words text-[13px]">
                                    <Markdown source={m.content} />
                                    {m.streaming && (
                                      <span className="ms-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-cyan-300 align-middle" />
                                    )}
                                  </div>
                                ) : m.streaming ? (
                                  <div className="flex items-center gap-2 text-xs text-slate-400">
                                    <span className="flex gap-1">
                                      {[0, 1, 2].map((d) => (
                                        <span
                                          key={d}
                                          className="h-1.5 w-1.5 animate-bounce rounded-full bg-cyan-300"
                                          style={{
                                            animationDelay: `${d * 130}ms`,
                                          }}
                                        />
                                      ))}
                                    </span>
                                    {t("assistant:chat.thinking")}
                                  </div>
                                ) : null}
                              </>
                            )}

                            {m.cancelled && (
                              <p className="mt-1.5 text-[11px] text-slate-500">
                                {t("assistant:chat.stopped")}
                              </p>
                            )}

                            {m.errorCode && (
                              <div
                                role="alert"
                                dir="auto"
                                className="mt-2 flex items-start gap-1.5 rounded-xl border border-rose-500/25 bg-rose-500/8 px-2.5 py-2 text-[11px] leading-relaxed text-rose-200"
                              >
                                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>
                                  {m.errorMessage ||
                                    describeError(
                                      new AssistantApiError(
                                        m.errorCode,
                                        "",
                                      ),
                                    )}
                                </span>
                              </div>
                            )}
                          </div>

                          {m.role === "ASSISTANT" && !m.streaming && (
                            <div className="flex flex-wrap items-center gap-2 px-1 text-[10px] text-slate-500">
                              {line && (
                                <span className="font-mono">{line}</span>
                              )}
                              {m.content && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copyMessage(m.content, m.id)
                                  }
                                  className="inline-flex items-center gap-1 text-slate-500 transition hover:text-cyan-300"
                                >
                                  {copiedId === m.id ? (
                                    <Check className="h-3 w-3 text-emerald-400" />
                                  ) : (
                                    <Copy className="h-3 w-3" />
                                  )}
                                  {copiedId === m.id
                                    ? t("assistant:actions.copied")
                                    : t("assistant:actions.copy")}
                                </button>
                              )}
                              {m.serverId && !m.errorCode && (
                                <>
                                  <button
                                    type="button"
                                    disabled={feedbackBusyId === m.id}
                                    aria-label={t(
                                      "assistant:chat.feedbackHelpful",
                                    )}
                                    title={t(
                                      "assistant:chat.feedbackHelpful",
                                    )}
                                    onClick={() =>
                                      void sendFeedback(m, "helpful")
                                    }
                                    className={cn(
                                      "rounded-md p-1 transition hover:bg-white/5 disabled:opacity-40",
                                      m.feedback === "helpful"
                                        ? "text-emerald-400"
                                        : "text-slate-500 hover:text-emerald-300",
                                    )}
                                  >
                                    <ThumbsUp className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={feedbackBusyId === m.id}
                                    aria-label={t(
                                      "assistant:chat.feedbackNotHelpful",
                                    )}
                                    title={t(
                                      "assistant:chat.feedbackNotHelpful",
                                    )}
                                    onClick={() =>
                                      void sendFeedback(m, "not_helpful")
                                    }
                                    className={cn(
                                      "rounded-md p-1 transition hover:bg-white/5 disabled:opacity-40",
                                      m.feedback === "not_helpful"
                                        ? "text-rose-400"
                                        : "text-slate-500 hover:text-rose-300",
                                    )}
                                  >
                                    <ThumbsDown className="h-3 w-3" />
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* ---------- Composer ---------- */}
            {!showHistory && (
              <div className="shrink-0 border-t border-white/8 bg-white/[0.015] p-3">
                {error && (
                  <div
                    role="alert"
                    dir="auto"
                    className="mb-2 flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/8 px-3 py-2 text-[11px] leading-relaxed text-rose-200"
                  >
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="flex-1">{error}</span>
                    <button
                      type="button"
                      aria-label={t("assistant:actions.close")}
                      onClick={() => setError(null)}
                      className="rounded p-0.5 text-rose-300/70 hover:text-rose-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}
                <div className="flex items-end gap-2">
                  <textarea
                    value={input}
                    rows={1}
                    dir="auto"
                    disabled={loadingConversation}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        !e.nativeEvent.isComposing
                      ) {
                        e.preventDefault();
                        void send(input);
                      }
                    }}
                    placeholder={t("assistant:composer.placeholder")}
                    className="max-h-32 min-h-11 flex-1 resize-none rounded-2xl border border-white/10 bg-ink-950/60 px-3.5 py-2.5 text-[13px] text-white outline-none placeholder:text-slate-600 focus:border-cyan-400/50 focus:ring-2 focus:ring-cyan-400/15 disabled:opacity-50"
                  />
                  {sending ? (
                    <button
                      type="button"
                      onClick={stopStreaming}
                      aria-label={t("assistant:actions.stop")}
                      title={t("assistant:actions.stop")}
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-200 transition hover:bg-rose-500/20"
                    >
                      <Square className="h-4 w-4 fill-current" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void send(input)}
                      disabled={
                        !input.trim() || inputTooLong || loadingConversation
                      }
                      aria-label={t("assistant:actions.send")}
                      title={t("assistant:actions.send")}
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-cyan-400/40 bg-cyan-500/15 text-cyan-100 transition hover:border-cyan-400/60 hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-white/3 disabled:text-slate-600"
                    >
                      <Send className="h-4 w-4 rtl:-scale-x-100" />
                    </button>
                  )}
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-slate-600">
                  <span className="truncate">
                    {t("assistant:composer.hint")}
                  </span>
                  <span
                    className={cn(
                      "font-mono",
                      input.length > MAX_INPUT && "text-rose-400",
                    )}
                  >
                    {input.length}/{MAX_INPUT}
                  </span>
                </div>
              </div>
            )}
          </section>
        )}

        {/* ---------- Floating launcher ---------- */}
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-label={
            open ? t("assistant:launcher.close") : t("assistant:launcher.open")
          }
          title={
            open ? t("assistant:launcher.close") : t("assistant:launcher.open")
          }
          className="pointer-events-auto relative flex h-16 w-16 items-center justify-center rounded-full border border-white/12 bg-ink-900/90 text-white shadow-2xl shadow-black/50 backdrop-blur-xl transition hover:border-cyan-400/40 hover:bg-ink-800 active:scale-95"
        >
          <span className="falvex-assistant-eyt pointer-events-none block">
            <EyeTracker idle size={46} eyeScale={1.12} />
          </span>
          {sending && !open && (
            <span className="absolute -right-0.5 -top-0.5 flex h-3.5 w-3.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-60" />
              <span className="relative inline-flex h-3.5 w-3.5 rounded-full bg-cyan-400" />
            </span>
          )}
        </button>
      </div>

      {/* تأكيد حذف المحادثة */}
      <Modal
        open={confirmDelete !== null}
        onClose={deleting ? () => {} : () => setConfirmDelete(null)}
        title={t("assistant:history.deleteTitle")}
        description={t("assistant:history.deleteDesc")}
        icon={Trash2}
        tone="rose"
        footer={
          <>
            <Button
              variant="ghost"
              disabled={deleting}
              onClick={() => setConfirmDelete(null)}
            >
              {t("assistant:delete.cancel")}
            </Button>
            <Button
              variant="danger"
              loading={deleting}
              onClick={() => void confirmDeleteConversation()}
            >
              {t("assistant:delete.confirm")}
            </Button>
          </>
        }
      >
        {confirmDelete?.lastMessagePreview && (
          <p
            dir="auto"
            className="rounded-xl border border-white/8 bg-white/3 px-3 py-2 text-xs text-slate-300"
          >
            {confirmDelete.lastMessagePreview}
          </p>
        )}
      </Modal>
    </>
  );
}
