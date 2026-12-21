// frontend/src/pages/servers/TunnelModal.tsx
// ==================================================================
// مودال تفعيل النفق / تثبيت الـ Agent (GUARD فقط)
//  - يدعم Linux و Windows فقط (macOS غير مدعوم حاليًا في الـ Installer)
//  - POST /servers/:serverId/enable-tunnel  { preferOs, preferArch, originHealthUrl? }
//  - POST /servers/:serverId/rotate-agent-token (بدون Body)
//  - يعرض command (Linux) و windowsCommand (Windows) و agentToken بشكل آمن
//  - لا يخزن التوكن في localStorage ولا يطبعه في console
// ==================================================================

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Key,
  Loader2,
  RotateCcw,
  Shield,
  Terminal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  Button,
  Field,
  Modal,
  SelectInput,
  TextInput,
} from "../../components/ui/kit";
import {
  enableTunnel,
  getApiErrorInfo,
  getApiErrorText,
  rotateAgentToken,
  type AgentArch,
  type EnableTunnelResult,
  type Server,
} from "../../services/serversService";
import { useToast } from "../../components/ui/Toast";

type SupportedOs = "LINUX" | "WINDOWS";

export function TunnelModal({
  open,
  server,
  initialData,
  onClose,
  onEnabled,
}: {
  open: boolean;
  server: Server | null;
  initialData?: EnableTunnelResult | null;
  onClose: () => void;
  onEnabled?: () => void;
}) {
  const toast = useToast();
  const { t } = useTranslation(["servers", "common"]);
  const [data, setData] = useState<EnableTunnelResult | null>(
    initialData ?? null,
  );
  const [preferOs, setPreferOs] = useState<SupportedOs>("LINUX");
  const [preferArch, setPreferArch] = useState<AgentArch>("amd64");
  const [originHealthUrl, setOriginHealthUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [copiedWhich, setCopiedWhich] = useState<
    "linux" | "windows" | "token" | null
  >(null);
  const [showToken, setShowToken] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);

  useEffect(() => {
    if (!open) return;
    setData(initialData ?? null);
    setPreferOs(
      initialData?.install.preferOs === "WINDOWS" ? "WINDOWS" : "LINUX",
    );
    setOriginHealthUrl(initialData?.install.originHealthUrl ?? "");
    setCopiedWhich(null);
    setShowToken(false);
    setConfirmRotate(false);
  }, [open, server?.id, initialData]);

  if (!server) return null;

  const copyText = async (
    text: string,
    which: "linux" | "windows" | "token",
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedWhich(which);
      toast.success(t("tunnel.copiedTitle"), t("tunnel.copiedDesc"));
      setTimeout(
        () => setCopiedWhich((cur) => (cur === which ? null : cur)),
        2500,
      );
    } catch {
      toast.error(t("tunnel.copyFailed"));
    }
  };

  const handleEnable = async () => {
    setBusy(true);
    try {
      const res = await enableTunnel(server.id, {
        tunnelEnabled: true,
        preferOs,
        preferArch,
        ...(originHealthUrl.trim()
          ? { originHealthUrl: originHealthUrl.trim() }
          : {}),
      });
      setData(res);
      onEnabled?.();
    } catch (err: unknown) {
      if (getApiErrorInfo(err).code === "AGENT_TOKEN_ALREADY_ISSUED") {
        toast.warning(t("tunnel.alreadyIssued"), t("tunnel.needRotate"));
      } else {
        toast.error(t("tunnel.enableFailed"), getApiErrorText(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRotate = async () => {
    setBusy(true);
    try {
      const res = await rotateAgentToken(server.id);
      setData(res);
      setConfirmRotate(false);
      setShowToken(false);
      toast.success(t("tunnel.rotatedTitle"), t("tunnel.rotatedDesc"));
      onEnabled?.();
    } catch (err) {
      toast.error(t("tunnel.rotateFailed"), getApiErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const activeCommand =
    preferOs === "WINDOWS" && data?.install.windowsCommand
      ? data.install.windowsCommand
      : data?.install.command;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("tunnel.modalTitle")}
      description={`${server.domain} — ${t("tunnel.modalSubtitle")}`}
      icon={Shield}
      tone="cyan"
      width="max-w-2xl"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {!confirmRotate ? (
              <Button
                variant="ghost"
                size="sm"
                icon={RotateCcw}
                disabled={busy}
                onClick={() => setConfirmRotate(true)}
              >
                {t("tunnel.rotateBtn")}
              </Button>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-amber-400/25 bg-amber-500/10 p-1.5 text-xs">
                <span className="px-1 text-amber-200">
                  {t("tunnel.confirmRotateWarn")}
                </span>
                <Button
                  variant="danger"
                  size="sm"
                  loading={busy}
                  onClick={() => void handleRotate()}
                >
                  {t("tunnel.yesRotate")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setConfirmRotate(false)}
                >
                  {t("actions.cancel", { ns: "common" })}
                </Button>
              </div>
            )}
          </div>
          <Button variant="primary" onClick={onClose}>
            {t("tunnel.done")}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Warning */}
        <div className="flex items-start gap-3 rounded-xl border border-amber-400/25 bg-amber-500/8 p-3.5 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <p className="font-semibold">{t("tunnel.warningTitle")}</p>
            <p className="mt-0.5 text-amber-200/80">
              {data?.install.tokenHint ?? t("tunnel.warningDesc")}
            </p>
          </div>
        </div>

        {/* OS & Arch selection (Linux & Windows only) */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">
              {t("tunnel.osLabel")}
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(["LINUX", "WINDOWS"] as const).map((os) => (
                <button
                  key={os}
                  type="button"
                  disabled={busy}
                  onClick={() => setPreferOs(os)}
                  className={`flex items-center justify-center gap-1.5 rounded-xl border p-2.5 text-xs font-medium transition ${
                    preferOs === os
                      ? "border-cyan-400/50 bg-cyan-500/10 text-cyan-200"
                      : "border-white/8 bg-white/3 text-slate-400 hover:border-white/15 hover:text-white"
                  }`}
                >
                  <Terminal className="h-3.5 w-3.5" />
                  {os === "LINUX" ? "Linux" : "Windows"}
                </button>
              ))}
            </div>
          </div>

          <Field label={t("tunnel.archLabel")}>
            <SelectInput
              value={preferArch}
              disabled={busy}
              onChange={(e) => setPreferArch(e.target.value as AgentArch)}
            >
              <option value="amd64">amd64</option>
              <option value="arm64">arm64</option>
              <option value="x86_64">x86_64</option>
              <option value="aarch64">aarch64</option>
            </SelectInput>
          </Field>
        </div>

        {!data && (
          <Field
            label={t("tunnel.originHealthUrlLabel")}
            hint={t("tunnel.originHealthUrlHint")}
          >
            <div className="flex gap-2">
              <TextInput
                dir="ltr"
                value={originHealthUrl}
                disabled={busy}
                placeholder={`https://${server.domain}/health`}
                onChange={(e) => setOriginHealthUrl(e.target.value)}
              />
              <Button
                variant="primary"
                loading={busy}
                onClick={() => void handleEnable()}
              >
                {t("tunnel.generateBtn")}
              </Button>
            </div>
          </Field>
        )}

        {/* Command Box */}
        {activeCommand ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-300">
                  {preferOs === "WINDOWS"
                    ? t("tunnel.windowsCommandLabel")
                    : t("tunnel.linuxCommandLabel")}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      activeCommand,
                      preferOs === "WINDOWS" ? "windows" : "linux",
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:bg-white/10 hover:text-white"
                >
                  {copiedWhich ===
                  (preferOs === "WINDOWS" ? "windows" : "linux") ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      <span className="text-emerald-400">
                        {t("tunnel.copied")}
                      </span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>{t("tunnel.copy")}</span>
                    </>
                  )}
                </button>
              </div>
              <div
                dir="ltr"
                className="rounded-xl border border-white/10 bg-[#040705] p-3.5 text-start"
              >
                <pre className="max-h-36 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-cyan-300 select-all">
                  {activeCommand}
                </pre>
              </div>
            </div>

            {/* Raw Agent Token (from install.agentToken only) */}
            {data?.install.agentToken && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-300">
                    {t("tunnel.agentTokenLabel")}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowToken((v) => !v)}
                      className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-white"
                    >
                      {showToken ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                      {showToken
                        ? t("tunnel.hideToken")
                        : t("tunnel.showToken")}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void copyText(data.install.agentToken, "token")
                      }
                      className="inline-flex items-center gap-1 text-xs text-cyan-300 hover:text-cyan-200"
                    >
                      {copiedWhich === "token" ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copiedWhich === "token"
                        ? t("tunnel.copied")
                        : t("tunnel.copy")}
                    </button>
                  </div>
                </div>
                <div
                  dir="ltr"
                  className="rounded-xl border border-white/10 bg-[#040705] px-3 py-2 font-mono text-xs text-emerald-300"
                >
                  {showToken
                    ? data.install.agentToken
                    : "••••••••••••••••••••••••••••••••"}
                </div>
              </div>
            )}

            {data?.install.registrationNote && (
              <p className="text-xs text-slate-400">
                {data.install.registrationNote}
              </p>
            )}

            {/* Waiting for First Heartbeat */}
            <div className="flex items-center gap-2.5 rounded-xl border border-cyan-500/20 bg-cyan-500/5 px-3.5 py-2.5 text-xs text-cyan-200">
              {server.lastAgentAt ? (
                <>
                  <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>{t("tunnel.heartbeatReceived")}</span>
                </>
              ) : (
                <>
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-cyan-400" />
                  <span>{t("tunnel.waitingHeartbeat")}</span>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/10 p-5 text-center text-xs text-slate-400">
            <Key className="mb-2 h-6 w-6 text-slate-500" />
            <p>{t("tunnel.noTokenCached")}</p>
          </div>
        )}

        {data?.install.docsUrl && (
          <a
            href={data.install.docsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-xs text-cyan-400 hover:underline"
          >
            <span>{t("tunnel.docsLink")}</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
      </div>
    </Modal>
  );
}
