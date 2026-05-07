import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { MOCK_USERS, type TrainingUser } from "@/lib/trainingData";
import type { Checklist } from "@/lib/checklistStorage";
import { listAllChecklists } from "@/lib/checklistService";
import { isSupabaseConfigured } from "@/lib/supabase";
import { fetchSessions, saveSession } from "@/lib/sessionService";
import { useAuth } from "@/contexts/AuthContext";
import { useRealtime } from "@/contexts/RealtimeContext";
import type { IncomingInvite, SessionSyncState } from "@/lib/realtimeStateManager";
import {
  createOrGetMultiplayerSession,
  getActiveSessionForUser,
  updateMultiplayerSession,
  finishMultiplayerSession,
  abandonMultiplayerSession,
  cleanupOrphanSessions,
} from "@/lib/multiplayerSessionService";
import { fetchProfile } from "@/lib/profileService";
import { trackEvent } from "@/lib/analyticsService";
import { useSessionHeartbeat } from "@/hooks/useSessionHeartbeat";

export type { IncomingInvite };

// ── Types ──────────────────────────────────────────────────────────────────────

export type Role = "medico" | "paciente";
export type PepResposta = "adequado" | "parcial" | "inadequado";
export type SessionStatus =
  | "idle"
  | "matchmaking"
  | "role-select"
  | "config"
  | "waiting"
  | "running"
  | "ended";

export type ConnectionState =
  | "connected"
  | "partner_disconnected"
  | "self_reconnecting"
  | "restoring_session";

export type StationConfig = {
  tempoMin: 8 | 9 | 10;
  checklistId: string;
};

export type SavedSession = {
  id: string;
  partnerName: string;
  role: Role;
  checklistId: string;
  checklistTitle: string;
  tempoMin: number;
  notaTotal: number;
  notaMaxima: number;
  endedAt: string;
};

type TrainingState = {
  users: TrainingUser[];
  search: string;
  setSearch: (v: string) => void;

  partnerId: string | null;
  partnerName: string | null;

  role: Role | null;
  status: SessionStatus;
  config: StationConfig | null;

  startedAt: number | null;
  endedAt: number | null;
  remainingSec: number;

  impressosLiberados: string[];
  pepRespostas: Record<string, PepResposta>;

  pendingInvite: IncomingInvite | null;
  outgoingInviteName: string | null;
  matchmakingActive: boolean;

  /**
   * Estado de sessão sincronizado em tempo real.
   * Útil para componentes que precisam saber se papéis foram atribuídos.
   */
  sessionSync: SessionSyncState;

  history: SavedSession[];
  isLoadingHistory: boolean;
  reloadHistory: () => Promise<void>;

  /** Resiliência multiplayer */
  activeSessionId: string | null;
  isHost: boolean;
  partnerDisconnected: boolean;
  disconnectCountdown: number;
  connectionState: ConnectionState;
  /** Rota para qual o app deve navegar após recovery automático. */
  recoveryRoute: string | null;
  clearRecoveryRoute: () => void;

  /** Modo solo (sem parceiro) */
  isSolo: boolean;
  startSolo: () => void;
  startSoloStation: (cfg: StationConfig, role: Role) => void;

  toggleFavorito: (userId: string) => void;
  sendInvite: (userId: string) => void;
  cancelOutgoingInvite: () => void;
  acceptInvite: () => void;
  declineInvite: () => void;
  startInstaCheck: () => void;
  cancelInstaCheck: () => void;

  selectRole: (role: Role | "aleatorio") => void;
  setStationConfig: (config: StationConfig) => void;
  startStation: () => void;

  liberarImpresso: (impressoId: string) => void;
  marcarPep: (pepId: string, resposta: PepResposta) => void;
  encerrarEstacao: () => void;
  salvarEstacao: () => void;
  exitTraining: () => void;

  repeatStation: (checklistId: string, role: Role, tempoMin: 8 | 9 | 10) => boolean;

  getActiveChecklist: () => Checklist | null;
};

const TrainingCtx = createContext<TrainingState | null>(null);

// ── Constants ──────────────────────────────────────────────────────────────────

const FAVORITES_KEY = "revalida.training.favorites";
const DISCONNECT_GRACE_SECONDS = 120;

// ── Helpers ────────────────────────────────────────────────────────────────────

function loadFavorites(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveFavorites(map: Record<string, boolean>) {
  localStorage.setItem(FAVORITES_KEY, JSON.stringify(map));
}

function pickRandomOnlineUser(exclude?: string | null): TrainingUser | null {
  const candidates = MOCK_USERS.filter((u) => u.online && u.id !== exclude);
  if (candidates.length === 0) return null;
  return candidates[Math.floor(Math.random() * candidates.length)];
}

/** true quando o parceiro é um usuário Supabase real (IDs mock começam com "u-"; solo usa "__solo__"). */
function isRealPartnerId(id: string | null): boolean {
  return id !== null && !id.startsWith("u-") && id !== "__solo__";
}

/** Mapeia fase da sessão no DB para a rota correspondente. */
function phaseToRoute(
  status: string,
  myRole: "medico" | "paciente" | null,
): string {
  switch (status) {
    case "waiting_roles": return "/treino/roles";
    case "configuring_station": return myRole === "paciente" ? "/treino/config" : "/treino/espera";
    case "waiting_start": return "/treino/espera";
    case "running":
    case "paused_disconnect": return "/treino/estacao";
    default: return "/treino/roles";
  }
}

// ── Provider ───────────────────────────────────────────────────────────────────

export function TrainingProvider({ children }: { children: React.ReactNode }) {
  const { user, reloadProfile } = useAuth();
  const userId = user?.id ?? null;

  // ── Realtime (single source of truth for multiplayer) ──
  const { onlineUsers, realtimeState, manager } = useRealtime();

  // Derived multiplayer state
  const pendingInvite = realtimeState.pendingInvite;
  const matchmakingActive = realtimeState.matchmakingActive;
  const [mockOutgoingInviteName, setMockOutgoingInviteName] = useState<string | null>(null);
  const outgoingInviteName = realtimeState.outgoingInviteTargetName ?? mockOutgoingInviteName;

  // ── Checklist cache ──
  const checklistCacheRef = useRef<Checklist[]>([]);
  const [checklistCache, setChecklistCache] = useState<Checklist[]>([]);

  useEffect(() => {
    checklistCacheRef.current = checklistCache;
  }, [checklistCache]);

  useEffect(() => {
    if (!userId || !isSupabaseConfigured) return;
    listAllChecklists()
      .then(setChecklistCache)
      .catch((e) => console.warn("[TrainingContext] loadChecklists error:", e));
  }, [userId]);

  // ── Users list ──
  const [users, setUsers] = useState<TrainingUser[]>(() => {
    const favs = loadFavorites();
    return MOCK_USERS.map((u) => ({ ...u, favorito: favs[u.id] ?? u.favorito }));
  });

  useEffect(() => {
    const favs = loadFavorites();
    if (onlineUsers.length > 0) {
      const realUsers: TrainingUser[] = onlineUsers.map((u) => ({
        id: u.user_id,
        nome: u.name,
        online: u.status !== "in_session",
        nota: 0,
        favorito: favs[u.user_id] ?? false,
        estacoes: 0,
        isReal: true,
        userStatus: u.status,
      }));
      const mockWithFavs = MOCK_USERS.map((u) => ({
        ...u,
        favorito: favs[u.id] ?? u.favorito,
        isReal: false,
      }));
      setUsers([...realUsers, ...mockWithFavs]);
    } else {
      setUsers(
        MOCK_USERS.map((u) => ({ ...u, favorito: favs[u.id] ?? u.favorito, isReal: false })),
      );
    }
  }, [onlineUsers]);

  const [search, setSearch] = useState("");

  // ── Session state ──
  const [partnerId, setPartnerId] = useState<string | null>(null);
  const [partnerName, setPartnerName] = useState<string | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [status, setStatus] = useState<SessionStatus>("idle");
  const [config, setConfig] = useState<StationConfig | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [endedAt, setEndedAt] = useState<number | null>(null);
  const [remainingSec, setRemainingSec] = useState(0);
  const [impressosLiberados, setImpressosLiberados] = useState<string[]>([]);
  const [pepRespostas, setPepRespostas] = useState<Record<string, PepResposta>>({});
  const [history, setHistory] = useState<SavedSession[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);

  // ── Resilience state ──
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isHost, setIsHost] = useState(false);
  const [partnerDisconnected, setPartnerDisconnected] = useState(false);
  const [disconnectCountdown, setDisconnectCountdown] = useState(0);
  const [isRestoringSession, setIsRestoringSession] = useState(false);
  const [recoveryRoute, setRecoveryRoute] = useState<string | null>(null);

  // ── Refs (always current, safe in stale closures) ──
  const configRef = useRef<StationConfig | null>(null);
  configRef.current = config;
  const roleRef = useRef<Role | null>(null);
  roleRef.current = role;
  const partnerIdRef = useRef<string | null>(null);
  partnerIdRef.current = partnerId;
  const statusRef = useRef<SessionStatus>("idle");
  statusRef.current = status;
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const isHostRef = useRef(false);
  isHostRef.current = isHost;
  const partnerDisconnectedRef = useRef(false);
  partnerDisconnectedRef.current = partnerDisconnected;
  const partnerNameRef = useRef<string | null>(null);
  partnerNameRef.current = partnerName;
  const remainingSecRef = useRef(0);
  remainingSecRef.current = remainingSec;
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = userId;

  // ── Timer refs ──
  const tickRef = useRef<number | null>(null);
  const simulatedPacienteTimerRef = useRef<number | null>(null);
  const simulatedMedicoMarksRef = useRef<number | null>(null);
  const mockInviteTimerRef = useRef<number | null>(null);
  const disconnectTimerRef = useRef<number | null>(null);
  const guestSessionPollRef = useRef<number | null>(null);

  const clearSimulatedPacienteTimer = () => {
    if (simulatedPacienteTimerRef.current) {
      window.clearTimeout(simulatedPacienteTimerRef.current);
      simulatedPacienteTimerRef.current = null;
    }
  };
  const clearSimulatedMedicoMarks = () => {
    if (simulatedMedicoMarksRef.current) {
      window.clearInterval(simulatedMedicoMarksRef.current);
      simulatedMedicoMarksRef.current = null;
    }
  };
  const clearMockInviteTimer = () => {
    if (mockInviteTimerRef.current) {
      window.clearTimeout(mockInviteTimerRef.current);
      mockInviteTimerRef.current = null;
    }
  };

  // ── Core timer logic (extracted for sync reuse) ────────────────────────────

  /**
   * Inicia o timer da estação a partir de um timestamp.
   * Usado tanto pelo médico (timestamp local) quanto pelo paciente (timestamp recebido).
   * Compensa automaticamente latência de rede.
   */
  const startTimerAt = useCallback(
    (startedAtTs: number) => {
      const cfg = configRef.current;
      const r = roleRef.current;
      if (!cfg) return;

      const total = cfg.tempoMin * 60;
      // Compensar latência: calcular quanto tempo já passou desde o início real
      const elapsed = Math.max(0, Math.floor((Date.now() - startedAtTs) / 1000));
      const remaining = Math.max(1, total - elapsed);

      setRemainingSec(remaining);
      setStartedAt(startedAtTs);
      setEndedAt(null);
      setImpressosLiberados([]);
      setPepRespostas({});
      setStatus("running");
      manager.setStatus("in_session");

      if (tickRef.current) window.clearInterval(tickRef.current);
      tickRef.current = window.setInterval(() => {
        setRemainingSec((prev) => {
          if (prev <= 1) {
            if (tickRef.current) window.clearInterval(tickRef.current);
            tickRef.current = null;
            setStatus("ended");
            setEndedAt(Date.now());
            clearSimulatedMedicoMarks();
            return 0;
          }
          return prev - 1;
        });
      }, 1000);

      // Simulated PEP marks only for mock multiplayer (not solo — user self-evaluates)
      if (r === "medico" && partnerIdRef.current !== "__solo__") {
        const cl = checklistCacheRef.current.find((c) => c.id === cfg.checklistId);
        if (cl && cl.pepBlocks.length > 0) {
          const pending = [...cl.pepBlocks];
          clearSimulatedMedicoMarks();
          simulatedMedicoMarksRef.current = window.setInterval(() => {
            if (pending.length === 0) return;
            const idx = Math.floor(Math.random() * pending.length);
            const block = pending.splice(idx, 1)[0];
            const rv = Math.random();
            const resposta: PepResposta =
              rv < 0.55 ? "adequado" : rv < 0.85 ? "parcial" : "inadequado";
            setPepRespostas((prev) => ({ ...prev, [block.id]: resposta }));
          }, Math.max(8000, (cfg.tempoMin * 60 * 1000) / Math.max(cl.pepBlocks.length, 1)));
        }
      }
    },
    [manager],
  );

  // Ref para evitar closure stale no callback do manager
  const startTimerAtRef = useRef(startTimerAt);
  startTimerAtRef.current = startTimerAt;

  // ── Session heartbeat (fires while a real multiplayer session is active) ────

  useSessionHeartbeat(
    isRealPartnerId(partnerId) ? activeSessionId : null,
    isHost,
  );

  // ── Session recovery (once per auth, only when idle) ──────────────────────

  useEffect(() => {
    if (!userId || !isSupabaseConfigured) return;
    if (statusRef.current !== "idle") return;

    // Clean up zombie sessions from previous tabs/crashes
    cleanupOrphanSessions(userId);

    setIsRestoringSession(true);
    getActiveSessionForUser(userId)
      .then(async (session) => {
        setIsRestoringSession(false);
        if (!session) return;
        // Safety: don't overwrite an active local session
        if (statusRef.current !== "idle") return;

        const amHost = session.host_user_id === userId;
        const partnerId = amHost ? session.guest_user_id : session.host_user_id;
        if (!partnerId) return;

        // Resolve partner name
        const partnerProfile = await fetchProfile(partnerId);
        const resolvedName =
          partnerProfile?.display_name || partnerProfile?.name || "Parceiro";

        const myRole = (amHost ? session.host_role : session.guest_role) as Role | null;

        // Restore state
        setActiveSessionId(session.id);
        setIsHost(amHost);
        setPartnerId(partnerId);
        setPartnerName(resolvedName);

        if (session.checklist_id && session.duration_minutes) {
          setConfig({
            checklistId: session.checklist_id,
            tempoMin: session.duration_minutes as 8 | 9 | 10,
          });
        }

        if (myRole) setRole(myRole);

        // Re-open Realtime session tracking
        if (isRealPartnerId(partnerId)) {
          manager.openSession(partnerId);
        }

        // Restore to correct route
        const target = phaseToRoute(session.status, myRole);

        switch (session.status) {
          case "waiting_roles":
            setStatus("role-select");
            break;
          case "configuring_station":
            setStatus(myRole === "paciente" ? "config" : "waiting");
            break;
          case "waiting_start":
            setStatus("waiting");
            break;
          case "running":
          case "paused_disconnect":
            if (session.timer_started_at) {
              startTimerAtRef.current(new Date(session.timer_started_at).getTime());
            } else {
              setStatus("running");
            }
            break;
          default:
            return; // finished / abandoned — don't restore
        }

        setRecoveryRoute(target);
        trackEvent(userId, "session_recovered_after_refresh", session.status, {
          session_id: session.id,
        });
        toast.info("Sessão recuperada", {
          description: `Voltando para a sessão com ${resolvedName}`,
        });
      })
      .catch(() => setIsRestoringSession(false));
  }, [userId, manager]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Disconnect countdown timer ─────────────────────────────────────────────

  useEffect(() => {
    if (!partnerDisconnected) {
      if (disconnectTimerRef.current) {
        window.clearInterval(disconnectTimerRef.current);
        disconnectTimerRef.current = null;
      }
      setDisconnectCountdown(0);
      return;
    }

    setDisconnectCountdown(DISCONNECT_GRACE_SECONDS);

    if (disconnectTimerRef.current) return;
    disconnectTimerRef.current = window.setInterval(() => {
      setDisconnectCountdown((prev) => {
        if (prev <= 1) {
          if (disconnectTimerRef.current) {
            window.clearInterval(disconnectTimerRef.current);
            disconnectTimerRef.current = null;
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (disconnectTimerRef.current) {
        window.clearInterval(disconnectTimerRef.current);
        disconnectTimerRef.current = null;
      }
    };
  }, [partnerDisconnected]);

  // ── Register manager callbacks (once on mount) ─────────────────────────────

  useEffect(() => {
    // Convite rejeitado
    manager.onInviteRejected((name) => {
      toast.info(`${name} recusou o convite`);
    });

    // Convite expirou sem resposta
    manager.onInviteExpired(() => {
      toast.info("O convite expirou sem resposta");
    });

    // Matchmaking expirou — fallback para usuário mock
    manager.onMatchmakingTimeout(() => {
      const partner = pickRandomOnlineUser(null);
      if (partner) {
        setPartnerId(partner.id);
        setPartnerName(partner.nome);
        setStatus("role-select");
        toast.success(`Parceiro encontrado: ${partner.nome}!`);
      } else {
        toast.info("Nenhum colega disponível no momento. Tente novamente.");
      }
    });

    // Ambos os papéis atribuídos — avançar para a próxima fase
    manager.onRolesComplete((myRole) => {
      setRole(myRole);
      if (myRole === "paciente") {
        setStatus("config");
      } else {
        setStatus("waiting");
      }
      // Persist roles in DB
      const sid = activeSessionIdRef.current;
      if (sid) {
        const partnerRole: "medico" | "paciente" = myRole === "medico" ? "paciente" : "medico";
        if (isHostRef.current) {
          updateMultiplayerSession(sid, {
            status: "configuring_station",
            current_phase: "configuring_station",
            host_role: myRole,
            guest_role: partnerRole,
          });
        } else {
          updateMultiplayerSession(sid, {
            status: "configuring_station",
            current_phase: "configuring_station",
            guest_role: myRole,
            host_role: partnerRole,
          });
        }
      }
    });

    // Paciente enviou configuração — médico recebe e pode iniciar
    manager.onPartnerConfigured((cfg) => {
      setConfig({ checklistId: cfg.checklistId, tempoMin: cfg.tempoMin });
      // Persist checklist info for recovery
      const sid = activeSessionIdRef.current;
      if (sid) {
        updateMultiplayerSession(sid, {
          checklist_id: cfg.checklistId,
          duration_minutes: cfg.tempoMin,
        });
      }
    });

    // Médico iniciou a estação — paciente recebe e inicia com mesmo timestamp
    manager.onPartnerStartedSession((startedAtTs) => {
      startTimerAtRef.current(startedAtTs);
      // Sync timer start in DB
      const sid = activeSessionIdRef.current;
      if (sid) {
        updateMultiplayerSession(sid, {
          status: "running",
          current_phase: "running",
          timer_started_at: new Date(startedAtTs).toISOString(),
          started_at: new Date(startedAtTs).toISOString(),
        });
      }
    });

    // Paciente liberou um impresso — médico recebe e exibe em tempo real
    manager.onImpressoLiberado((impressoId) => {
      setImpressosLiberados((prev) =>
        prev.includes(impressoId) ? prev : [...prev, impressoId],
      );
    });

    // Parceiro encerrou a estação — encerrar localmente SEM re-broadcast
    manager.onSessionEnded(() => {
      if (statusRef.current === "ended") return;
      if (tickRef.current) {
        window.clearInterval(tickRef.current);
        tickRef.current = null;
      }
      if (simulatedMedicoMarksRef.current) {
        window.clearInterval(simulatedMedicoMarksRef.current);
        simulatedMedicoMarksRef.current = null;
      }
      setStatus("ended");
      setEndedAt(Date.now());
      // Sync finished state in DB (partner side)
      const sid = activeSessionIdRef.current;
      if (sid) {
        finishMultiplayerSession(sid);
      }
    });

    // Paciente marcou bloco PEP — médico sincroniza pepRespostas
    manager.onPepMark((pepId, resposta) => {
      setPepRespostas((prev) => ({ ...prev, [pepId]: resposta as PepResposta }));
    });

    // ── Disconnect / reconnect detection ──

    manager.onPartnerDisconnected(() => {
      // Only act when in an active session phase
      const s = statusRef.current;
      if (s === "idle" || s === "ended") return;
      if (partnerDisconnectedRef.current) return; // already handling

      setPartnerDisconnected(true);

      // Freeze timer during partner disconnect
      if (s === "running" && tickRef.current) {
        window.clearInterval(tickRef.current);
        tickRef.current = null;
      }

      // Only persist disconnect to DB when the timer was running (not during
      // role-select / config phases) — avoids corrupting session phase state.
      const sid = activeSessionIdRef.current;
      if (sid && s === "running") {
        updateMultiplayerSession(sid, {
          status: "paused_disconnect",
          current_phase: "paused_disconnect",
          timer_remaining_seconds: remainingSecRef.current,
        });
      }

      toast.warning(
        `${partnerNameRef.current ?? "Parceiro"} desconectou. Aguardando reconexão…`,
      );
      const uid = userIdRef.current;
      if (uid) {
        trackEvent(uid, "session_disconnected", s, { session_id: sid ?? undefined });
      }
    });

    manager.onPartnerReconnected(() => {
      if (!partnerDisconnectedRef.current) return;

      setPartnerDisconnected(false);

      // Resume timer if session was running
      const s = statusRef.current;
      if (s === "running" && remainingSecRef.current > 0) {
        if (tickRef.current) window.clearInterval(tickRef.current);
        tickRef.current = window.setInterval(() => {
          setRemainingSec((prev) => {
            if (prev <= 1) {
              if (tickRef.current) window.clearInterval(tickRef.current);
              tickRef.current = null;
              setStatus("ended");
              setEndedAt(Date.now());
              clearSimulatedMedicoMarks();
              return 0;
            }
            return prev - 1;
          });
        }, 1000);
      }

      // Restore running status in DB
      const sid = activeSessionIdRef.current;
      if (sid && s === "running") {
        updateMultiplayerSession(sid, {
          status: "running",
          current_phase: "running",
        });
      }

      toast.success(`${partnerNameRef.current ?? "Parceiro"} reconectou!`);
      const uid = userIdRef.current;
      if (uid) {
        trackEvent(uid, "session_reconnected", s ?? undefined, { session_id: sid ?? undefined });
      }
    });
  }, [manager]);

  // ── React to successful match (invite accepted or matchmaking paired) ──────

  useEffect(() => {
    const result = realtimeState.matchResult;
    if (!result) return;

    setPartnerId(result.partnerId);
    setPartnerName(result.partnerName);
    setStatus("role-select");

    if (result.source === "matchmaking") {
      toast.success(`Parceiro encontrado: ${result.partnerName}!`);
    }

    // Se for parceiro real, abre rastreio de sessão no manager
    if (isRealPartnerId(result.partnerId)) {
      manager.openSession(result.partnerId);
    }

    manager.clearMatchResult();

    // ── Persist session in DB (real partners only) ──
    if (userId && isRealPartnerId(result.partnerId)) {
      const ids = [userId, result.partnerId].sort();
      const amHost = userId === ids[0];
      setIsHost(amHost);

      createOrGetMultiplayerSession(userId, result.partnerId)
        .then((session) => {
          if (session) {
            setActiveSessionId(session.id);
            trackEvent(userId, "session_started", "match", { session_id: session.id });
          }
        })
        .catch(() => {
          // Non-critical: session will be created on next phase transition
        });
    }
  }, [realtimeState.matchResult, manager, userId]);

  // ── Presence status sync ───────────────────────────────────────────────────

  useEffect(() => {
    // Manager controla o status durante matchmaking e fluxo de convites
    if (realtimeState.matchmakingActive) return;
    if (realtimeState.pendingInvite) return;
    if (realtimeState.outgoingInviteTargetId) return;

    if (status === "idle") {
      manager.setStatus("available");
    } else if (status === "running") {
      manager.setStatus("in_session");
    } else if (status === "ended") {
      manager.setStatus("available");
    } else {
      manager.setStatus("busy");
    }
  }, [
    status,
    manager,
    realtimeState.matchmakingActive,
    realtimeState.pendingInvite,
    realtimeState.outgoingInviteTargetId,
  ]);

  // ── History ────────────────────────────────────────────────────────────────

  const loadHistory = useCallback(async (uid: string) => {
    if (!isSupabaseConfigured) return;
    setIsLoadingHistory(true);
    try {
      const sessions = await fetchSessions(uid);
      setHistory(sessions);
    } catch (e) {
      console.warn("[TrainingContext] loadHistory error:", e);
    } finally {
      setIsLoadingHistory(false);
    }
  }, []);

  const reloadHistory = useCallback(async () => {
    if (userId) await loadHistory(userId);
  }, [userId, loadHistory]);

  useEffect(() => {
    if (!userId) {
      setHistory([]);
      setIsLoadingHistory(false);
      return;
    }
    loadHistory(userId);
  }, [userId, loadHistory]);

  // ── Checklist helpers ──────────────────────────────────────────────────────

  const getActiveChecklist = (): Checklist | null => {
    if (!config) return null;
    return checklistCacheRef.current.find((c) => c.id === config.checklistId) ?? null;
  };

  // ── Recovery route helper ──────────────────────────────────────────────────

  const clearRecoveryRoute = useCallback(() => setRecoveryRoute(null), []);

  // ── Computed connection state ──────────────────────────────────────────────

  const connectionState = useMemo<ConnectionState>(() => {
    if (isRestoringSession) return "restoring_session";
    if (!realtimeState.isConnected && status !== "idle") return "self_reconnecting";
    if (partnerDisconnected) return "partner_disconnected";
    return "connected";
  }, [isRestoringSession, realtimeState.isConnected, partnerDisconnected, status]);

  const isSolo = partnerId === "__solo__";

  // ── Actions ────────────────────────────────────────────────────────────────

  const toggleFavorito = (uid: string) => {
    setUsers((prev) => {
      const next = prev.map((u) => (u.id === uid ? { ...u, favorito: !u.favorito } : u));
      const favMap: Record<string, boolean> = {};
      for (const u of next) favMap[u.id] = u.favorito;
      saveFavorites(favMap);
      return next;
    });
  };

  const sendInvite = (uid: string) => {
    const u = users.find((x) => x.id === uid);
    if (!u || !u.online) return;

    const isRealUser = onlineUsers.some((ou) => ou.user_id === uid);

    if (isRealUser) {
      manager.sendInvite(uid, u.nome);
    } else {
      clearMockInviteTimer();
      setMockOutgoingInviteName(u.nome);
      mockInviteTimerRef.current = window.setTimeout(() => {
        setMockOutgoingInviteName(null);
        setPartnerId(u.id);
        setPartnerName(u.nome);
        setStatus("role-select");
      }, 1500 + Math.random() * 1500);
    }
  };

  const cancelOutgoingInvite = () => {
    manager.cancelOutgoingInvite();
    clearMockInviteTimer();
    setMockOutgoingInviteName(null);
  };

  const acceptInvite = () => {
    manager.acceptInvite();
  };

  const declineInvite = () => {
    manager.rejectInvite();
  };

  const startInstaCheck = () => {
    manager.joinMatchmaking();
  };

  const cancelInstaCheck = () => {
    manager.leaveMatchmaking();
  };

  const selectRole = (chosen: Role | "aleatorio") => {
    const actual: Role =
      chosen === "aleatorio"
        ? Math.random() < 0.5
          ? "medico"
          : "paciente"
        : chosen;

    if (isRealPartnerId(partnerIdRef.current)) {
      // Sessão real: broadcast do papel; aguardar onRolesComplete para avançar
      // Não muda status nem role aqui — isso é feito pelo callback do manager
      manager.broadcastRole(actual);
    } else {
      // Sessão mock: fluxo local com simulação
      setRole(actual);
      if (actual === "paciente") {
        setStatus("config");
      } else {
        setStatus("waiting");
        clearSimulatedPacienteTimer();
        const partnerSetupDelay = 4000 + Math.random() * 3000;
        simulatedPacienteTimerRef.current = window.setTimeout(() => {
          const latest = checklistCacheRef.current;
          if (latest.length === 0) return;
          const pick = latest[Math.floor(Math.random() * latest.length)];
          const tempos: (8 | 9 | 10)[] = [8, 9, 10];
          const tempo = tempos[Math.floor(Math.random() * tempos.length)];
          setConfig({ checklistId: pick.id, tempoMin: tempo });
        }, partnerSetupDelay);
      }
    }
  };

  const setStationConfig = (cfg: StationConfig) => {
    setConfig(cfg);

    if (isRealPartnerId(partnerIdRef.current) && roleRef.current === "paciente") {
      // Sessão real: paciente transmite configuração ao médico e entra em espera
      manager.broadcastConfig(cfg);
      setStatus("waiting");
      // Persist waiting_start phase in DB
      const sid = activeSessionIdRef.current;
      if (sid) {
        updateMultiplayerSession(sid, {
          status: "waiting_start",
          current_phase: "waiting_start",
          checklist_id: cfg.checklistId,
          duration_minutes: cfg.tempoMin,
        });
      }
    }
    // Sessão mock: config salva localmente, médico inicia quando quiser
  };

  const startStation = () => {
    const cfg = configRef.current;
    if (!cfg) return;
    const ts = Date.now();

    if (isRealPartnerId(partnerIdRef.current) && roleRef.current === "medico") {
      // Sessão real, médico: broadcast SESSION_START com timestamp sincronizado
      manager.startSession(ts);
      // Persist running phase in DB with authoritative timer_started_at
      const sid = activeSessionIdRef.current;
      if (sid) {
        updateMultiplayerSession(sid, {
          status: "running",
          current_phase: "running",
          timer_started_at: new Date(ts).toISOString(),
          started_at: new Date(ts).toISOString(),
        });
      }
    } else {
      // Mock session ou edge cases: apenas atualiza presença
      manager.startSession();
    }

    startTimerAt(ts);
  };

  const liberarImpresso = (impressoId: string) => {
    setImpressosLiberados((prev) =>
      prev.includes(impressoId) ? prev : [...prev, impressoId],
    );
    // Sessão real com parceiro real: transmite ao médico via Realtime
    if (isRealPartnerId(partnerIdRef.current) && roleRef.current === "paciente") {
      manager.broadcastImpresso(impressoId);
    }
  };

  const marcarPep = (pepId: string, resposta: PepResposta) => {
    setPepRespostas((prev) => ({ ...prev, [pepId]: resposta }));
    // Paciente transmite marcação ao médico em sessão real
    if (isRealPartnerId(partnerIdRef.current) && roleRef.current === "paciente") {
      manager.broadcastPepMark(pepId, resposta);
    }
  };

  const encerrarEstacao = () => {
    if (statusRef.current === "ended") return;
    if (tickRef.current) {
      window.clearInterval(tickRef.current);
      tickRef.current = null;
    }
    clearSimulatedMedicoMarks();
    setStatus("ended");
    setEndedAt(Date.now());
    // Broadcast ao parceiro real para encerrar simultaneamente
    if (isRealPartnerId(partnerIdRef.current)) {
      manager.endSession();
    }
    // Persist finish in DB
    const sid = activeSessionIdRef.current;
    if (sid) {
      finishMultiplayerSession(sid);
    }
    // Clear disconnect state if it was active
    if (partnerDisconnectedRef.current) {
      setPartnerDisconnected(false);
    }
    if (userIdRef.current && sid) {
      trackEvent(userIdRef.current, "session_completed", "estação", { session_id: sid });
    }
  };

  const salvarEstacao = () => {
    const cl = getActiveChecklist();
    if (!cl || !config || !partnerName || !role) return;
    let total = 0;
    let max = 0;
    for (const block of cl.pepBlocks) {
      max += Math.max(block.scoreAdequado, block.scoreParcial, 0);
      const r = pepRespostas[block.id];
      if (r === "adequado") total += block.scoreAdequado;
      else if (r === "parcial") total += block.scoreParcial;
    }
    const entry: SavedSession = {
      id:
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : Math.random().toString(36).slice(2),
      partnerName,
      role,
      checklistId: cl.id,
      checklistTitle: cl.title,
      tempoMin: config.tempoMin,
      notaTotal: Math.round(total * 100) / 100,
      notaMaxima: Math.round(max * 100) / 100,
      endedAt: new Date().toISOString(),
    };

    setHistory((prev) => [entry, ...prev].slice(0, 200));

    if (userId) {
      saveSession(entry, userId)
        .then(() => { reloadProfile(); })
        .catch((e) => {
          console.warn("[TrainingContext] Error saving session to Supabase:", e);
        });
    }
  };

  const repeatStation = (checklistId: string, chosenRole: Role, tempoMin: 8 | 9 | 10): boolean => {
    const cl = checklistCacheRef.current.find((c) => c.id === checklistId);
    if (!cl) return false;

    if (tickRef.current) {
      window.clearInterval(tickRef.current);
      tickRef.current = null;
    }
    clearSimulatedPacienteTimer();
    clearSimulatedMedicoMarks();
    clearMockInviteTimer();

    manager.resetMultiplayerState();
    setMockOutgoingInviteName(null);

    setPartnerId(null);
    setPartnerName("Treino solo");
    setRole(chosenRole);
    setConfig({ checklistId, tempoMin });
    setEndedAt(null);
    setImpressosLiberados([]);
    setPepRespostas({});
    setActiveSessionId(null);
    setIsHost(false);
    setPartnerDisconnected(false);

    const ts = Date.now();
    setRemainingSec(tempoMin * 60);
    setStartedAt(ts);
    setStatus("running");
    manager.setStatus("in_session");

    tickRef.current = window.setInterval(() => {
      setRemainingSec((prev) => {
        if (prev <= 1) {
          if (tickRef.current) window.clearInterval(tickRef.current);
          tickRef.current = null;
          setStatus("ended");
          setEndedAt(Date.now());
          clearSimulatedMedicoMarks();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    if (chosenRole === "medico" && cl.pepBlocks.length > 0) {
      const pending = [...cl.pepBlocks];
      simulatedMedicoMarksRef.current = window.setInterval(() => {
        if (pending.length === 0) return;
        const idx = Math.floor(Math.random() * pending.length);
        const block = pending.splice(idx, 1)[0];
        const rv = Math.random();
        const resposta: PepResposta =
          rv < 0.55 ? "adequado" : rv < 0.85 ? "parcial" : "inadequado";
        setPepRespostas((prev) => ({ ...prev, [block.id]: resposta }));
      }, Math.max(8000, (tempoMin * 60 * 1000) / Math.max(cl.pepBlocks.length, 1)));
    }

    return true;
  };

  // ── Solo mode actions ─────────────────────────────────────────────────────

  const startSolo = () => {
    if (tickRef.current) { window.clearInterval(tickRef.current); tickRef.current = null; }
    clearSimulatedPacienteTimer();
    clearSimulatedMedicoMarks();
    clearMockInviteTimer();
    manager.resetMultiplayerState();
    setMockOutgoingInviteName(null);
    setPartnerId("__solo__");
    setPartnerName("Modo Solo");
    setRole(null);
    setConfig(null);
    setStartedAt(null);
    setEndedAt(null);
    setRemainingSec(0);
    setImpressosLiberados([]);
    setPepRespostas({});
    setActiveSessionId(null);
    setIsHost(false);
    setPartnerDisconnected(false);
    setDisconnectCountdown(0);
    setStatus("config");
  };

  const startSoloStation = (cfg: StationConfig, soloRole: Role) => {
    if (partnerIdRef.current !== "__solo__") return;
    setConfig(cfg);
    configRef.current = cfg;
    setRole(soloRole);
    roleRef.current = soloRole;
    startTimerAt(Date.now());
  };

  const exitTraining = () => {
    // Abandon DB session if it was active and not yet ended
    const sid = activeSessionIdRef.current;
    const s = statusRef.current;
    if (sid && s !== "ended" && s !== "idle") {
      abandonMultiplayerSession(sid);
      const uid = userIdRef.current;
      if (uid) {
        trackEvent(uid, "session_abandoned", s, { session_id: sid });
      }
    }

    if (tickRef.current) {
      window.clearInterval(tickRef.current);
      tickRef.current = null;
    }
    clearSimulatedPacienteTimer();
    clearSimulatedMedicoMarks();
    clearMockInviteTimer();
    if (disconnectTimerRef.current) {
      window.clearInterval(disconnectTimerRef.current);
      disconnectTimerRef.current = null;
    }
    if (guestSessionPollRef.current) {
      window.clearTimeout(guestSessionPollRef.current);
      guestSessionPollRef.current = null;
    }

    manager.endSession();
    setMockOutgoingInviteName(null);

    setPartnerId(null);
    setPartnerName(null);
    setRole(null);
    setConfig(null);
    setStartedAt(null);
    setEndedAt(null);
    setRemainingSec(0);
    setImpressosLiberados([]);
    setPepRespostas({});
    setStatus("idle");
    setActiveSessionId(null);
    setIsHost(false);
    setPartnerDisconnected(false);
    setDisconnectCountdown(0);
  };

  useEffect(() => {
    return () => {
      if (tickRef.current) window.clearInterval(tickRef.current);
      clearSimulatedPacienteTimer();
      clearSimulatedMedicoMarks();
      clearMockInviteTimer();
      if (disconnectTimerRef.current) window.clearInterval(disconnectTimerRef.current);
      if (guestSessionPollRef.current) window.clearTimeout(guestSessionPollRef.current);
    };
  }, []);

  // ── Context value ──────────────────────────────────────────────────────────

  const value = useMemo<TrainingState>(
    () => ({
      users,
      search,
      setSearch,
      partnerId,
      partnerName,
      role,
      status,
      config,
      startedAt,
      endedAt,
      remainingSec,
      impressosLiberados,
      pepRespostas,
      pendingInvite,
      outgoingInviteName,
      matchmakingActive,
      sessionSync: realtimeState.session,
      history,
      isLoadingHistory,
      reloadHistory,
      activeSessionId,
      isHost,
      partnerDisconnected,
      disconnectCountdown,
      connectionState,
      recoveryRoute,
      clearRecoveryRoute,
      isSolo,
      startSolo,
      startSoloStation,
      toggleFavorito,
      sendInvite,
      cancelOutgoingInvite,
      acceptInvite,
      declineInvite,
      startInstaCheck,
      cancelInstaCheck,
      selectRole,
      setStationConfig,
      startStation,
      liberarImpresso,
      marcarPep,
      encerrarEstacao,
      salvarEstacao,
      exitTraining,
      repeatStation,
      getActiveChecklist,
    }),
    [
      users,
      search,
      partnerId,
      partnerName,
      role,
      status,
      config,
      startedAt,
      endedAt,
      remainingSec,
      impressosLiberados,
      pepRespostas,
      pendingInvite,
      outgoingInviteName,
      matchmakingActive,
      realtimeState.session,
      history,
      isLoadingHistory,
      reloadHistory,
      startTimerAt,
      activeSessionId,
      isHost,
      partnerDisconnected,
      disconnectCountdown,
      connectionState,
      recoveryRoute,
      clearRecoveryRoute,
      isSolo,
    ],
  );

  return <TrainingCtx.Provider value={value}>{children}</TrainingCtx.Provider>;
}

export function useTraining() {
  const ctx = useContext(TrainingCtx);
  if (!ctx) throw new Error("useTraining must be used within TrainingProvider");
  return ctx;
}
