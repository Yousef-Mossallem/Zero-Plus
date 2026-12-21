// frontend/src/pages/organizations/useOrganizationAISocket.ts
// ==================================================================
// Hook للاستماع لتحديثات حالة AI Model للمؤسسة عبر Socket.IO
// يربط بغرفة المنظمة: org:{organizationId}
// ==================================================================

import { useEffect, useRef } from "react";
import { SocketEvents, getSocket } from "../../services/socket";
import type { AIModelStatus } from "../../services/organizationsService";

export interface AiModelStatusEventPayload {
  organizationId: string;
  status: AIModelStatus;
  retraining: boolean;
  modelReady: boolean;
  modelVersion: number | null;
  trainedAt: string | null;
  trainingSource: string | null;
  error: string | null;
  at: string;
}

interface UseOrganizationAISocketOptions {
  organizationId: string | null;
  onStatusUpdate: (payload: AiModelStatusEventPayload) => void;
  enabled?: boolean;
}

/**
 * يشترك في أحداث حالة AI Model للمؤسسة المحددة.
 * يجب استدعاؤه بعد تحميل بيانات المؤسسة.
 */
export function useOrganizationAISocket({
  organizationId,
  onStatusUpdate,
  enabled = true,
}: UseOrganizationAISocketOptions) {
  const onStatusUpdateRef = useRef(onStatusUpdate);
  useEffect(() => {
    onStatusUpdateRef.current = onStatusUpdate;
  }, [onStatusUpdate]);

  useEffect(() => {
    if (!enabled || !organizationId) return;

    const socket = getSocket();

    const handler = (payload: unknown) => {
      // التحقق من أن البيانات تخص مؤسستنا
      const typed = payload as AiModelStatusEventPayload | null;
      if (!typed || typed.organizationId !== organizationId) return;
      onStatusUpdateRef.current(typed);
    };

    socket.on(SocketEvents.AI_MODEL_STATUS, handler);

    return () => {
      socket.off(SocketEvents.AI_MODEL_STATUS, handler);
    };
  }, [organizationId, enabled]);
}
