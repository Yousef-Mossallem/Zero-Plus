// frontend/src/pages/landing/ContactPage.tsx
// ==================================================================
// صفحة التواصل. النصوص من قسم contact، ورسائل التحقق بتتخزن كأكواد
// (name.required ...) وبتتترجم وقت العرض، فتتغير فوراً مع اللغة.
// ==================================================================

import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  Mail,
  Phone,
  MapPin,
  Clock,
  Send,
  Loader2,
  AlertCircle,
  CheckCircle2,
} from "lucide-react";

import LandingLayout from "./LandingLayout";
import { GradientText, PageHero, Reveal, cardClass } from "./LandingShared";
import Tilt3DCard from "../../components/ui/Tilt3DCard";
import { SignalTower3D } from "./Floating3DShapes";

interface ContactForm {
  name: string;
  email: string;
  subject: string;
  message: string;
}

/** أكواد أخطاء التحقق = مسارات مفاتيح داخل contact → validation.* */
type ErrorKey =
  | "name.required"
  | "email.required"
  | "email.invalid"
  | "subject.required"
  | "message.tooShort";

type FormErrors = Partial<Record<keyof ContactForm, ErrorKey>>;

const EMPTY_FORM: ContactForm = {
  name: "",
  email: "",
  subject: "",
  message: "",
};

// الإيميل والتليفون ثابتين (LTR)، والعنوان ووقت الرد بيتترجموا
const CONTACT_INFO = [
  { icon: Mail, key: "email", value: "example@example.com" },
  { icon: Phone, key: "phone", value: "+20 000 000 0000" },
  { icon: MapPin, key: "address", valueKey: "addressValue" },
  { icon: Clock, key: "response", valueKey: "responseValue" },
] as const;

const inputClass = (hasError: boolean) => `
  w-full rounded-xl border bg-ink-800 px-4 py-3 text-base text-white sm:text-sm
  placeholder:text-slate-500 outline-none transition-all duration-200
  focus:border-signal-400/70 focus:ring-2 focus:ring-signal-400/20
  disabled:opacity-50
  ${hasError ? "border-signal-600" : "border-white/12 hover:border-white/25"}
`;

export default function ContactPage() {
  const { t } = useTranslation("contact");

  const [form, setForm] = useState<ContactForm>(EMPTY_FORM);
  const [errors, setErrors] = useState<FormErrors>({});
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  const handleChange = (field: keyof ContactForm, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: undefined }));
    if (sent) setSent(false);
  };

  const validate = (): boolean => {
    const next: FormErrors = {};

    if (!form.name.trim()) next.name = "name.required";

    if (!form.email.trim()) {
      next.email = "email.required";
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) {
      next.email = "email.invalid";
    }

    if (!form.subject.trim()) next.subject = "subject.required";

    if (form.message.trim().length < 10) {
      next.message = "message.tooShort";
    }

    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!validate()) return;

    setSending(true);

    // TODO: wire to backend (e.g. POST /contact)
    await new Promise((resolve) => setTimeout(resolve, 800));

    setSending(false);
    setSent(true);
    setForm(EMPTY_FORM);
  };

  return (
    <LandingLayout>
      <PageHero
        title={
          <>
            {t("hero.titleLine")}{" "}
            <GradientText>{t("hero.titleHighlight")}</GradientText>
          </>
        }
        description={t("hero.description")}
      />

      <div className="mx-auto -mt-4 mb-2 flex items-center justify-center">
        <SignalTower3D size={124} />
      </div>

      <section className="mx-auto grid max-w-6xl gap-8 px-6 py-8 lg:grid-cols-5">
        <aside className="space-y-4 lg:col-span-2">
          {CONTACT_INFO.map((item, idx) => {
            const Icon = item.icon;
            const isLtrValue = "value" in item; // الإيميل/التليفون بس
            return (
              <Reveal key={item.key} delay={idx * 70}>
                <Tilt3DCard maxTilt={4} className="rounded-2xl">
                  <div
                    className={`${cardClass} falvex-card-interactive flex items-center gap-3.5 p-5`}
                  >
                    <Icon className="h-4 w-4 shrink-0 text-signal-300" />
                    <div className="min-w-0">
                      <p className="text-xs text-slate-500">
                        {t(`info.${item.key}`)}
                      </p>
                      <p
                        className="truncate text-sm font-medium text-white"
                        dir={isLtrValue ? "ltr" : undefined}
                      >
                        {"value" in item
                          ? item.value
                          : t(`info.${item.valueKey}`)}
                      </p>
                    </div>
                  </div>
                </Tilt3DCard>
              </Reveal>
            );
          })}
        </aside>

        <Reveal delay={120} className="lg:col-span-3">
          <div
            className={`${cardClass} falvex-beam-line relative overflow-hidden p-7`}
          >
            <div className="absolute inset-x-0 top-0 h-px bg-signal-500" />

            <h2 className="mb-6 text-xl font-bold text-white">
              {t("form.title")}
            </h2>

            {sent && (
              <div
                role="status"
                className="mb-6 flex items-start gap-3 rounded-xl border border-emerald-400/25 bg-emerald-600/[0.08] px-4 py-3 text-sm text-emerald-300"
              >
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t("form.success")}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-5" noValidate>
              <div className="grid gap-5 sm:grid-cols-2">
                <Field
                  label={t("form.name.label")}
                  error={errors.name && t(`validation.${errors.name}`)}
                >
                  <input
                    type="text"
                    value={form.name}
                    onChange={(e) => handleChange("name", e.target.value)}
                    placeholder={t("form.name.placeholder")}
                    disabled={sending}
                    autoComplete="name"
                    className={inputClass(!!errors.name)}
                  />
                </Field>

                <Field
                  label={t("form.email.label")}
                  error={errors.email && t(`validation.${errors.email}`)}
                >
                  {/* الإيميل دايماً LTR */}
                  <input
                    type="email"
                    dir="ltr"
                    value={form.email}
                    onChange={(e) => handleChange("email", e.target.value)}
                    placeholder={t("form.email.placeholder")}
                    disabled={sending}
                    autoComplete="email"
                    className={`${inputClass(!!errors.email)} text-left`}
                  />
                </Field>
              </div>

              <Field
                label={t("form.subject.label")}
                error={errors.subject && t(`validation.${errors.subject}`)}
              >
                <input
                  type="text"
                  value={form.subject}
                  onChange={(e) => handleChange("subject", e.target.value)}
                  placeholder={t("form.subject.placeholder")}
                  disabled={sending}
                  className={inputClass(!!errors.subject)}
                />
              </Field>

              <Field
                label={t("form.message.label")}
                error={errors.message && t(`validation.${errors.message}`)}
              >
                <textarea
                  rows={6}
                  value={form.message}
                  onChange={(e) => handleChange("message", e.target.value)}
                  placeholder={t("form.message.placeholder")}
                  disabled={sending}
                  className={`${inputClass(!!errors.message)} resize-none`}
                />
              </Field>

              <button
                type="submit"
                disabled={sending}
                className="flex w-full items-center justify-center gap-2 rounded-full bg-signal-400 px-6 py-3.5 text-[13px] font-semibold text-white transition hover:bg-signal-500 active:translate-y-px disabled:cursor-not-allowed disabled:opacity-55"
              >
                {sending ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("form.sending")}
                  </>
                ) : (
                  <>
                    {t("form.send")}
                    {/* الطيارة الورقية بتتعكس في العربي */}
                    <Send className="h-4 w-4 rtl:-scale-x-100" />
                  </>
                )}
              </button>
            </form>
          </div>
        </Reveal>
      </section>
    </LandingLayout>
  );
}

function Field({
  label,
  error,
  children,
}: {
  label: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-slate-300">{label}</span>
      {children}
      {error && (
        <span className="flex items-center gap-1.5 text-xs text-signal-300">
          <AlertCircle className="h-3.5 w-3.5" />
          {error}
        </span>
      )}
    </label>
  );
}
