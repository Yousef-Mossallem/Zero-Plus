// frontend/src/pages/simulation/useSimulationRun.ts
// ==================================================================
// متابعة Run واحد بالـ Polling (لا توجد Socket.IO Events لوحدة Simulations):
//   - GET /simulations/:id كل 3 ثوانٍ أثناء PENDING / RUNNING
//   - GET /simulations/:id/events مع دعم decision filter و pagination
//   - يوقف الـ Polling فورًا عند الوصول لحالة نهائية (STOPPED / COMPLETED / FAILED)
// ==================================================================

import { useCallback, useEffect, useRef, useState } from "react";

import { parseApiError } from "../../services/apiError";
import type { SecurityEvent } from "../../services/eventsService";
import {
  getRunEvents,
  getSimulation,
  isTerminal,
  mergeRun,
  type DecisionFilter,
  type SimulationRun,
  type SimulationsPagination,
} from "../../services/simulationsService";
import { completeTotals, type Snapshot } from "./shared";

const POLL_MS = 3000;
const RETRY_MS = 4000;
const EVENTS_LIMIT = 50;
const MAX_SNAPSHOTS = 600;

export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return now;
}

export function useSimulationRun({
  onFinished,
}: {
  onFinished?: (run: SimulationRun, liveObserved: boolean) => void;
}) {
  const [runId, setRunId] = useState<string | null>(null);
  const [run, setRun] = useState<SimulationRun | null>(null);
  const [loading, setLoading] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);

  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [eventsPagination, setEventsPagination] =
    useState<SimulationsPagination | null>(null);
  const [eventsPage, setEventsPage] = useState(1);
  const [decisionFilter, setDecisionFilter] = useState<DecisionFilter | "">("");
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);

  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const liveHintRef = useRef(false);
  const eventsPageRef = useRef(eventsPage);
  eventsPageRef.current = eventsPage;
  const decisionRef = useRef(decisionFilter);
  decisionRef.current = decisionFilter;

  const pushSnapshot = useCallback((next: SimulationRun) => {
    if (next.totals.sent === undefined) return;
    const snap: Snapshot = {
      ts: Date.now(),
      totals: completeTotals(next.totals),
    };
    setSnapshots((prev) => [...prev, snap].slice(-MAX_SNAPSHOTS));
  }, []);

  const track = useCallback(
    (initial: SimulationRun, opts: { live?: boolean } = {}) => {
      liveHintRef.current =
        opts.live ??
        (initial.status === "RUNNING" || initial.status === "PENDING");
      setRun(initial);
      setEvents([]);
      setEventsPagination(null);
      setEventsPage(1);
      setDecisionFilter("");
      setEventsError(null);
      setEventsLoading(true);
      setSnapshots([]);
      setPollError(null);
      setLoading(true);
      setRunId(initial.id);
    },
    [],
  );

  const clear = useCallback(() => {
    setRunId(null);
    setRun(null);
    setEvents([]);
    setEventsPagination(null);
    setSnapshots([]);
    setPollError(null);
    setEventsError(null);
    setLoading(false);
    setEventsLoading(false);
  }, []);

  const applyPartial = useCallback(
    (partial: unknown) => {
      setRun((prev) => {
        if (!prev) return prev;
        const merged = mergeRun(prev, partial);
        pushSnapshot(merged);
        return merged;
      });
    },
    [pushSnapshot],
  );

  const fetchEvents = useCallback(
    async (
      targetRunId: string,
      page: number,
      decision: DecisionFilter | "",
    ) => {
      setEventsLoading(true);
      try {
        const res = await getRunEvents(targetRunId, {
          page,
          limit: EVENTS_LIMIT,
          ...(decision ? { decision } : {}),
        });
        setEvents(res.events);
        setEventsPagination(res.pagination);
        setEventsError(null);
      } catch (err) {
        setEventsError(parseApiError(err).message);
      } finally {
        setEventsLoading(false);
      }
    },
    [],
  );

  const refreshEvents = useCallback(async () => {
    if (!runId) return;
    await fetchEvents(runId, eventsPageRef.current, decisionRef.current);
  }, [runId, fetchEvents]);

  // إعادة جلب الأحداث عند تغيير صفحة الأحداث أو فلتر الـ Decision
  useEffect(() => {
    if (!runId) return;
    void fetchEvents(runId, eventsPage, decisionFilter);
  }, [runId, eventsPage, decisionFilter, fetchEvents]);

  // Polling على GET /simulations/:id كل 3 ثوانٍ أثناء التشغيل فقط
  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let sawRunning = liveHintRef.current;

    const tick = async () => {
      try {
        const next = await getSimulation(runId);
        if (cancelled) return;
        failures = 0;
        setPollError(null);
        setRun(next);
        setLoading(false);
        pushSnapshot(next);

        if (next.status === "RUNNING") sawRunning = true;

        if (isTerminal(next.status)) {
          await fetchEvents(runId, eventsPageRef.current, decisionRef.current);
          if (!cancelled) onFinishedRef.current?.(next, sawRunning);
          return;
        }
      } catch (err) {
        if (cancelled) return;
        failures += 1;
        const parsed = parseApiError(err);
        setLoading(false);
        setEventsLoading(false);
        setPollError(parsed.message);
        if (parsed.status === 404 || parsed.status === 403) return;
      }

      if (!cancelled) {
        void fetchEvents(runId, eventsPageRef.current, decisionRef.current);
        timer = setTimeout(tick, failures > 0 ? RETRY_MS : POLL_MS);
      }
    };

    void tick();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [runId, pushSnapshot, fetchEvents]);

  return {
    run,
    loading,
    pollError,
    events,
    eventsPagination,
    eventsPage,
    setEventsPage,
    decisionFilter,
    setDecisionFilter: (d: DecisionFilter | "") => {
      setEventsPage(1);
      setDecisionFilter(d);
    },
    eventsLoading,
    eventsError,
    snapshots,
    track,
    clear,
    applyPartial,
    refreshEvents,
  };
}
