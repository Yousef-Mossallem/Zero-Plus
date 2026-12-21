// frontend/src/store/assistantStore.ts
// ==================================================================
// Zero Plus - Assistant UI Store
// حالة فتح المساعد العائم + السياق الاختياري (serverId / reportId).
// الـ Widget mounted في DashboardLayout فبيفضل عايش أثناء التنقل،
// والـ Store ده بيسمح لأي صفحة تفتح المساعد بسياق محدد.
//
// ملاحظة: مفيش أي IDs افتراضية أو عشوائية — القيم بتيجي إما من
// اختيار المستخدم من قوائم حقيقية أو من صفحة بتمرر ID متحقق منه.
// ==================================================================

import { create } from "zustand";

export interface AssistantContextIds {
  serverId: string | null;
  reportId: string | null;
}

interface AssistantUiState {
  open: boolean;
  context: AssistantContextIds;
  /** يزيد مع كل طلب فتح خارجي عشان الـ Widget يعرف يبدأ محادثة جديدة لو مطلوب */
  openRequestId: number;
  /** هل طلب الفتح الحالي يبدأ محادثة جديدة؟ */
  openFresh: boolean;
  setOpen: (open: boolean) => void;
  close: () => void;
  toggle: () => void;
  setContext: (ctx: Partial<AssistantContextIds>) => void;
  clearContext: () => void;
  openAssistant: (
    ctx?: Partial<AssistantContextIds> & { fresh?: boolean },
  ) => void;
}

export const useAssistantStore = create<AssistantUiState>((set, get) => ({
  open: false,
  context: { serverId: null, reportId: null },
  openRequestId: 0,
  openFresh: false,
  setOpen: (open) => set({ open }),
  close: () => set({ open: false }),
  toggle: () => set({ open: !get().open }),
  setContext: (ctx) =>
    set((state) => ({
      context: {
        serverId:
          "serverId" in ctx
            ? (ctx.serverId ?? null)
            : state.context.serverId,
        reportId:
          "reportId" in ctx
            ? (ctx.reportId ?? null)
            : state.context.reportId,
      },
    })),
  clearContext: () => set({ context: { serverId: null, reportId: null } }),
  openAssistant: (ctx) =>
    set((state) => ({
      open: true,
      openRequestId: state.openRequestId + 1,
      openFresh: ctx?.fresh === true,
      context: {
        serverId:
          ctx && "serverId" in ctx
            ? (ctx.serverId ?? null)
            : state.context.serverId,
        reportId:
          ctx && "reportId" in ctx
            ? (ctx.reportId ?? null)
            : state.context.reportId,
      },
    })),
}));
