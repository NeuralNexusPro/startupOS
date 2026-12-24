import { create } from 'zustand';
import {
  buildSessionPresentationIdempotencyKey,
  rememberSessionPresentationAction,
  type SessionPresentationAction,
  type SessionPresentationView,
} from '@originos/core/lib/features/agent/presentation';

const MAX_VIEWS_PER_SESSION = 12;
const MIN_WORKBENCH_WIDTH = 240;
const MAX_WORKBENCH_WIDTH = 1200;

export interface ConversationWorkbenchSessionState {
  isOpen: boolean;
  width: number;
  activeViewId?: string;
  views: SessionPresentationView[];
  handledActionKeys: string[];
}

interface ConversationWorkbenchStore {
  sessions: Record<string, ConversationWorkbenchSessionState>;
  acceptAction: (action: SessionPresentationAction) => 'opened' | 'focused';
  openWorkspace: (sessionId: string, view: SessionPresentationView) => void;
  open: (sessionId: string) => void;
  close: (sessionId: string) => void;
  setActiveView: (sessionId: string, viewId: string) => void;
  setWidth: (sessionId: string, width: number) => void;
  closeView: (sessionId: string, viewId: string, keepOpenWhenEmpty?: boolean) => void;
  clearSession: (sessionId: string) => void;
  resetAll: () => void;
}

function emptySession(): ConversationWorkbenchSessionState {
  return { isOpen: false, width: 420, views: [], handledActionKeys: [] };
}

function clampWidth(width: number): number {
  return Math.max(MIN_WORKBENCH_WIDTH, Math.min(MAX_WORKBENCH_WIDTH, Math.round(width)));
}

export const useConversationWorkbenchStore = create<ConversationWorkbenchStore>((set, get) => ({
  sessions: {},

  acceptAction: (action) => {
    const sessionId = action.source.sessionId;
    const current = get().sessions[sessionId] ?? emptySession();
    const key = buildSessionPresentationIdempotencyKey(action);
    const remembered = rememberSessionPresentationAction(current.handledActionKeys, key);
    const existing = current.views.find((view) => view.viewId === action.view.viewId);
    if (remembered.duplicate) {
      set((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...current,
            isOpen: true,
            activeViewId: existing?.viewId ?? current.activeViewId,
          },
        },
      }));
      return 'focused';
    }
    const views = existing
      ? current.views.map((view) => view.viewId === action.view.viewId ? action.view : view)
      : [...current.views, action.view].slice(-MAX_VIEWS_PER_SESSION);
    set((state) => ({
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...current,
          isOpen: true,
          activeViewId: action.view.viewId,
          views,
          handledActionKeys: remembered.keys,
        },
      },
    }));
    return existing ? 'focused' : 'opened';
  },

  openWorkspace: (sessionId, view) => set((state) => {
    const current = state.sessions[sessionId] ?? emptySession();
    const existing = current.views.some((candidate) => candidate.viewId === view.viewId);
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...current,
          isOpen: true,
          activeViewId: view.viewId,
          views: existing
            ? current.views.map((candidate) => candidate.viewId === view.viewId ? view : candidate)
            : [...current.views, view].slice(-MAX_VIEWS_PER_SESSION),
        },
      },
    };
  }),

  open: (sessionId) => set((state) => ({
    sessions: {
      ...state.sessions,
      [sessionId]: { ...(state.sessions[sessionId] ?? emptySession()), isOpen: true },
    },
  })),

  close: (sessionId) => set((state) => {
    const current = state.sessions[sessionId];
    if (!current) return state;
    return { sessions: { ...state.sessions, [sessionId]: { ...current, isOpen: false } } };
  }),

  setActiveView: (sessionId, viewId) => set((state) => {
    const current = state.sessions[sessionId];
    if (!current || !current.views.some((view) => view.viewId === viewId)) return state;
    return { sessions: { ...state.sessions, [sessionId]: { ...current, activeViewId: viewId, isOpen: true } } };
  }),

  setWidth: (sessionId, width) => set((state) => ({
    sessions: {
      ...state.sessions,
      [sessionId]: { ...(state.sessions[sessionId] ?? emptySession()), width: clampWidth(width) },
    },
  })),

  closeView: (sessionId, viewId, keepOpenWhenEmpty = false) => set((state) => {
    const current = state.sessions[sessionId];
    if (!current) return state;
    const views = current.views.filter((view) => view.viewId !== viewId);
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...current,
          views,
          isOpen: current.isOpen && (views.length > 0 || keepOpenWhenEmpty),
          activeViewId: current.activeViewId === viewId ? views.at(-1)?.viewId : current.activeViewId,
        },
      },
    };
  }),

  clearSession: (sessionId) => set((state) => {
    const sessions = { ...state.sessions };
    delete sessions[sessionId];
    return { sessions };
  }),

  resetAll: () => set({ sessions: {} }),
}));
