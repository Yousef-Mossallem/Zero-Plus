// frontend/src/pages/servers/useServerSocket.ts
// ==================================================================
// الاستماع لأحداث Socket.IO الخاصة بالسيرفرات:
//   1. server:status  → created / updated / status_changed / verified / deleted
//   2. server:metrics → Partial Update مع كل Heartbeat (ندمجه بدون استبدال الكائن بالكامل)
// ==================================================================

import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";

import {
  mergeServerMetricsEvent,
  mergeServerStatusEvent,
  type Server,
  type ServerMetricsEvent,
  type ServerStatusEvent,
} from "../../services/serversService";
import { SocketEvents, getSocket } from "../../services/socket";

export function useServerSocket({
  setServers,
  setDetailId,
  reload,
}: {
  setServers: Dispatch<SetStateAction<Server[]>>;
  setDetailId: Dispatch<SetStateAction<string | null>>;
  reload: () => void;
}) {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    const socket = getSocket();

    const onStatus = (raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return;
      const p = raw as ServerStatusEvent;
      if (typeof p.id !== "string") return;

      if (p.action === "deleted") {
        setServers((prev) => prev.filter((s) => s.id !== p.id));
        setDetailId((cur) => (cur === p.id ? null : cur));
        reloadRef.current();
        return;
      }
      if (p.action === "created") {
        reloadRef.current();
        return;
      }

      setServers((prev) =>
        prev.map((s) => (s.id === p.id ? mergeServerStatusEvent(s, p) : s)),
      );

      if (p.action === "status_changed" || p.action === "verified") {
        reloadRef.current();
      }
    };

    const onMetrics = (raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return;
      const p = raw as ServerMetricsEvent;
      if (typeof p.serverId !== "string") return;

      setServers((prev) =>
        prev.map((s) =>
          s.id === p.serverId ? mergeServerMetricsEvent(s, p) : s,
        ),
      );
    };

    socket.on(SocketEvents.SERVER_STATUS, onStatus);
    socket.on(SocketEvents.SERVER_METRICS, onMetrics);
    return () => {
      socket.off(SocketEvents.SERVER_STATUS, onStatus);
      socket.off(SocketEvents.SERVER_METRICS, onMetrics);
    };
  }, [setServers, setDetailId]);
}
