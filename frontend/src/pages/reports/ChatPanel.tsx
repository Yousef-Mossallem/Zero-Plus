// frontend/src/pages/reports/ChatPanel.tsx
// ==================================================================
// شات التقارير (مساعد Gemini) → POST /reports/chat
// مطوّر بأسلوب OrbUI (AiOrb) + affectUI (thinking shimmer, streaming reveal,
// context source chips, model/tokens metadata, copy reply)
//
// يدعم وضعين:
//   - شات عام عن نشاط المؤسسة (بدون reportId)
//   - شات مرتبط بتقرير محدد (reportId) — محتوى التقرير مصدر أساسي للإجابة
// التاريخ يُرسل في الطلب التالي، والرسالة الحالية تُرسل في message فقط.
// ==================================================================

import { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Database,
  FileText,
  Send,
  Trash2,
  User,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { useToast } from "../../components/ui/Toast";
import AiOrb, { type AiOrbState } from "../../components/ui/AiOrb";
import { Button, Card, SelectInput, Toggle } from "../../components/ui/kit";
import { parseApiError } from "../../services/apiError";
import {
  chatWithReports,
  type ChatMessage,
} from "../../services/reportsService";
import type { Server } from "../../services/serversService";
import { cn } from "../../utils/format";
import Markdown from "./Markdown";

const MAX_MESSAGE = 4000;
const MAX_HISTORY = 40;
const MAX_HISTORY_CHARS = 48_000;

const THINKING_STEPS_EN = [
  "Analyzing security context…",
  "Reviewing traffic patterns…",
  "Synthesizing insights…",
];
const THINKING_STEPS_AR = [
  "جاري تحليل السياق الأمني…",
  "مراجعة أنماط حركة المرور…",
  "صياغة الإجابة والتوصيات…",
];

interface RichMessage extends ChatMessage {
  meta?: {
    model?: string;
    tokensUsed?: number;
    contextUsed?: boolean;
    serverLabel?: string;
    reportTitle?: string;
  };
}

function trimHistory(history: ChatMessage[]): ChatMessage[] {
  let out = history.slice(-MAX_HISTORY);
  let chars = out.reduce((n, m) => n + m.content.length, 0);
  while (chars > MAX_HISTORY_CHARS && out.length > 0) {
    chars -= out[0]?.content.length ?? 0;
    out = out.slice(1);
  }
  return out;
}

export default function ChatPanel({
  servers,
  reportId = null,
  reportTitle = null,
}: {
  servers: Server[];
  /** ربط المحادثة بتقرير محدد — يُرسل كـ reportId للـ Backend */
  reportId?: string | null;
  reportTitle?: string | null;
}) {
  const { t, i18n } = useTranslation(["reports", "common"]);
  const isAr = i18n.language?.startsWith("ar");
  const toast = useToast();

  const [messages, setMessages] = useState<RichMessage[]>([]);
  const [input, setInput] = useState("");
  const [includeContext, setIncludeContext] = useState(true);
  const [serverId, setServerId] = useState("");
  const [sending, setSending] = useState(false);
  const [thinkingIdx, setThinkingIdx] = useState(0);
  const [streamingIdx, setStreamingIdx] = useState<number | null>(null);
  const [streamText, setStreamText] = useState("");
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const SUGGESTIONS = reportId
    ? [
        t(
          "reports:chat.reportSuggestions.summary",
          "Summarize the key findings of this report",
        ),
        t(
          "reports:chat.reportSuggestions.risks",
          "What are the most important risks in this report?",
        ),
        t(
          "reports:chat.reportSuggestions.actions",
          "What actions do you recommend based on this report?",
        ),
      ]
    : [
        t(
          "reports:chat.suggestions.weekly",
          "Summarize the attacks I faced this week",
        ),
        t(
          "reports:chat.suggestions.paths",
          "Which paths are targeted the most?",
        ),
        t(
          "reports:chat.suggestions.policies",
          "What policy changes do you recommend?",
        ),
      ];

  const thinkingSteps = isAr ? THINKING_STEPS_AR : THINKING_STEPS_EN;
  const orbState: AiOrbState = sending
    ? "thinking"
    : streamingIdx !== null
      ? "responding"
      : "idle";

  useEffect(() => {
    if (!sending) {
      setThinkingIdx(0);
      return;
    }
    const id = setInterval(
      () => setThinkingIdx((i) => (i + 1) % thinkingSteps.length),
      1600,
    );
    return () => clearInterval(id);
  }, [sending, thinkingSteps.length]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, sending, streamText]);

  // affectUI-style smooth reveal for the latest assistant reply
  const revealReply = (fullText: string, index: number) => {
    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (reduced || fullText.length > 2600) {
      setStreamingIdx(null);
      setStreamText("");
      return;
    }
    setStreamingIdx(index);
    setStreamText("");
    let pos = 0;
    const stepSize = Math.max(4, Math.ceil(fullText.length / 80));
    const id = setInterval(() => {
      pos += stepSize;
      if (pos >= fullText.length) {
        setStreamText(fullText);
        setStreamingIdx(null);
        clearInterval(id);
      } else {
        setStreamText(fullText.slice(0, pos));
      }
    }, 18);
  };

  const copyMessage = async (text: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((c) => (c === idx ? null : c)), 1800);
    } catch {
      /* ignore */
    }
  };

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || sending) return;
    if (message.length > MAX_MESSAGE) {
      setError(
        t("reports:validation.messageTooLong", {
          max: MAX_MESSAGE,
          defaultValue: "The message is longer than {{max}} characters",
        }),
      );
      return;
    }

    setError(null);
    setInput("");
    setStreamingIdx(null);
    // التاريخ = الرسائل السابقة فقط؛ الرسالة الحالية تُرسل في message
    const history = trimHistory(
      messages.map(({ role, content }) => ({ role, content })),
    );
    const selectedDomain = serverId
      ? servers.find((s) => s.id === serverId)?.domain
      : undefined;
    const assistantIndex = messages.length + 1;

    setMessages((m) => [...m, { role: "user", content: message }]);
    setSending(true);

    try {
      const res = await chatWithReports({
        message,
        messages: history,
        includeContext,
        ...(serverId && { serverId }),
        ...(reportId && { reportId }),
      });
      const assistantMsg: RichMessage = {
        role: "assistant",
        content: res.reply,
        meta: {
          model: res.model,
          tokensUsed: res.tokensUsed ?? undefined,
          contextUsed: includeContext,
          serverLabel: selectedDomain,
          reportTitle: reportId && reportTitle ? reportTitle : undefined,
        },
      };
      setMessages((m) => [...m, assistantMsg]);
      revealReply(res.reply, assistantIndex);
    } catch (err) {
      const parsed = parseApiError(err);
      let messageText = parsed.message;
      if (parsed.code === "REPORT_NOT_READY") {
        messageText = t(
          "reports:errors.reportNotReady",
          "This report is not ready yet. Open it again after generation completes.",
        );
      } else if (
        parsed.code === "RATE_LIMITED" ||
        parsed.status === 429
      ) {
        messageText = t(
          "reports:errors.rateLimited",
          "The assistant is busy right now. Please try again in a moment.",
        );
      } else if (parsed.code === "TIMEOUT") {
        messageText = t(
          "reports:errors.timeout",
          "The assistant request timed out. Please try again.",
        );
      }
      setError(messageText);
      toast.error(
        t("reports:toast.chatFailed", "The assistant could not answer"),
        messageText,
      );
      // نحافظ على كل الرسائل السابقة ونرجّع الرسالة الفاشلة للإدخال
      setMessages((m) => m.slice(0, -1));
      setInput(message);
    } finally {
      setSending(false);
    }
  };

  return (
    <Card
      className="falvex-beam-line flex h-[660px] max-h-[calc(100dvh-12rem)] min-h-[420px] flex-col overflow-hidden"
      accent
    >
      {/* ---------- Header ---------- */}
      <div className="flex flex-wrap items-center gap-3 border-b border-white/6 bg-white/[0.015] px-5 py-3.5">
        <div className="flex items-center gap-3">
          <AiOrb state={orbState} size="sm" />
          <div>
            <p className="text-sm font-semibold text-white">
              {reportId
                ? t("reports:chat.reportChatTitle", "Ask about this report")
                : t("reports:chat.title", "Security assistant")}
            </p>
            <p className="text-[11px] text-slate-500">
              {sending
                ? thinkingSteps[thinkingIdx]
                : t(
                    "reports:chat.subtitle",
                    "Ask about your traffic, attacks and policies",
                  )}
            </p>
          </div>
        </div>
        <div className="ms-auto flex flex-wrap items-center gap-3">
          <SelectInput
            value={serverId}
            onChange={(e) => setServerId(e.target.value)}
            className="w-40 py-1.5 text-xs"
          >
            <option value="">
              {t("reports:page.allServers", "All servers")}
            </option>
            {servers.map((s) => (
              <option key={s.id} value={s.id} className="bg-[#0D1013]">
                {s.domain}
              </option>
            ))}
          </SelectInput>
          <label
            className="flex items-center gap-2 text-xs text-slate-400"
            title={t(
              "reports:chat.useMyDataTip",
              "Send 7-day statistics to the assistant (no origin IPs or secrets)",
            )}
          >
            {t("reports:chat.useMyData", "Use my data")}
            <Toggle
              checked={includeContext}
              onChange={setIncludeContext}
              label={t("reports:chat.includeContext", "Include context")}
            />
          </label>
          {messages.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon={Trash2}
              onClick={() => {
                setMessages([]);
                setStreamingIdx(null);
                setError(null);
              }}
            >
              {t("reports:chat.clear", "Clear")}
            </Button>
          )}
        </div>
      </div>

      {reportId && (
        <div className="flex flex-wrap items-center gap-2 border-b border-white/6 bg-cyan-500/[0.03] px-5 py-2 text-[11px] text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-500/25 bg-cyan-500/10 px-2 py-0.5 text-cyan-200">
            <FileText className="h-3 w-3" />
            {reportTitle || t("reports:chat.reportContext", "Report")}
          </span>
          <span>
            {t(
              "reports:chat.reportContextAlways",
              "The report content is always used as the primary source. The toggle only controls extra 7-day statistics.",
            )}
          </span>
        </div>
      )}

      {/* ---------- Messages ---------- */}
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-5">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <AiOrb state="idle" size="lg" />
            <p className="mt-5 text-base font-semibold text-white">
              {t("reports:chat.welcomeTitle", "How can I help?")}
            </p>
            <p className="mt-1 max-w-sm text-sm text-slate-500">
              {reportTitle
                ? t(
                    "reports:chat.reportWelcomeDesc",
                    "Ask anything about “{{title}}”.",
                    { title: reportTitle },
                  )
                : t(
                    "reports:chat.welcomeDesc",
                    "Pick a question or write your own.",
                  )}
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void send(s)}
                  className="falvex-card-interactive rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs text-slate-300 hover:text-cyan-200"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m, i) => {
            const isStreamingThis = streamingIdx === i;
            const shownContent = isStreamingThis ? streamText : m.content;
            return (
              <div
                key={i}
                className={cn(
                  "falvex-anim-fade-up flex gap-3",
                  m.role === "user" && "flex-row-reverse",
                )}
              >
                {m.role === "user" ? (
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-indigo-500/15 text-indigo-300">
                    <User className="h-4 w-4" />
                  </span>
                ) : (
                  <AiOrb
                    state={isStreamingThis ? "responding" : "idle"}
                    size="sm"
                  />
                )}

                <div
                  className={cn(
                    "max-w-[85%] space-y-1.5",
                    m.role === "user" && "items-end",
                  )}
                >
                  <div
                    className={cn(
                      "rounded-2xl px-4 py-2.5",
                      m.role === "user"
                        ? "bg-indigo-500/14 text-sm text-slate-100"
                        : "border border-white/8 bg-white/[0.03]",
                    )}
                  >
                    {m.role === "user" ? (
                      <p dir="auto" className="whitespace-pre-wrap text-sm">
                        {m.content}
                      </p>
                    ) : (
                      <>
                        <Markdown source={shownContent} />
                        {isStreamingThis && (
                          <span className="ms-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-cyan-300 align-middle" />
                        )}
                      </>
                    )}
                  </div>

                  {/* affectUI context sources & copy action */}
                  {m.role === "assistant" && !isStreamingThis && (
                    <div className="flex flex-wrap items-center gap-2 px-1 text-[10px] text-slate-500">
                      {m.meta?.reportTitle && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-indigo-500/25 bg-indigo-500/8 px-2 py-0.5 text-indigo-300/90">
                          <FileText className="h-2.5 w-2.5" />
                          {m.meta.reportTitle}
                        </span>
                      )}
                      {m.meta?.contextUsed && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-cyan-500/20 bg-cyan-500/8 px-2 py-0.5 text-cyan-300/90">
                          <Database className="h-2.5 w-2.5" />
                          {m.meta.serverLabel
                            ? `${m.meta.serverLabel} · 7d`
                            : "7d stats"}
                        </span>
                      )}
                      {m.meta?.model && (
                        <span className="font-mono">{m.meta.model}</span>
                      )}
                      {typeof m.meta?.tokensUsed === "number" && (
                        <span className="font-mono">
                          {m.meta.tokensUsed} tok
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void copyMessage(m.content, i)}
                        className="inline-flex items-center gap-1 text-slate-400 transition hover:text-cyan-300"
                      >
                        {copiedIdx === i ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedIdx === i
                          ? isAr
                            ? "تم النسخ"
                            : "Copied"
                          : isAr
                            ? "نسخ"
                            : "Copy"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}

        {/* affectUI Thinking State */}
        {sending && (
          <div className="falvex-anim-fade-up flex items-center gap-3">
            <AiOrb state="thinking" size="sm" />
            <div className="flex items-center gap-3 rounded-2xl border border-cyan-500/20 bg-cyan-500/[0.05] px-4 py-2.5">
              <span className="falvex-thinking-shimmer text-xs font-medium">
                {thinkingSteps[thinkingIdx]}
              </span>
              <div className="flex gap-1">
                {[0, 1, 2].map((d) => (
                  <span
                    key={d}
                    className="h-1.5 w-1.5 animate-bounce rounded-full bg-cyan-300"
                    style={{ animationDelay: `${d * 130}ms` }}
                  />
                ))}
              </div>
            </div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* ---------- Input ---------- */}
      <div className="border-t border-white/6 bg-white/[0.015] p-4">
        {error && (
          <p dir="auto" role="alert" className="mb-2 text-xs text-rose-400">
            {error}
          </p>
        )}
        <div className="flex items-end gap-3">
          <textarea
            value={input}
            rows={1}
            maxLength={MAX_MESSAGE}
            disabled={sending}
            dir="auto"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(input);
              }
            }}
            placeholder={
              reportId
                ? t(
                    "reports:chat.reportInputPlaceholder",
                    "Ask about this report…",
                  )
                : t(
                    "reports:chat.inputPlaceholder",
                    "Ask anything about your traffic, attacks, IPs or policies…",
                  )
            }
            className="max-h-32 min-h-11 flex-1 resize-none rounded-xl border border-white/10 bg-white/3 px-4 py-2.5 text-sm text-white outline-none placeholder:text-slate-600 focus:border-cyan-500/50 focus:ring-2 focus:ring-cyan-500/20"
          />
          <Button
            variant="primary"
            icon={Send}
            loading={sending}
            disabled={!input.trim()}
            onClick={() => void send(input)}
          >
            {t("reports:chat.send", "Send")}
          </Button>
        </div>
        <p className="mt-1.5 text-end text-[11px] text-slate-600">
          {input.length}/{MAX_MESSAGE}
        </p>
      </div>
    </Card>
  );
}
