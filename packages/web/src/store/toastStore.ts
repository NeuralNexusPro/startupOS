import { create } from 'zustand';

interface ToastState {
  message: string | null;
  revision: number;
  duration: number;
  show: (message: string, duration?: number) => void;
  dismiss: () => void;
}

/** Transient UI feedback, scoped to the current browser window. */
export const useToastStore = create<ToastState>((set) => ({
  message: null,
  revision: 0,
  duration: 2500,
  show: (message, duration = 2500) => set((state) => ({
    message,
    duration,
    revision: state.revision + 1,
  })),
  dismiss: () => set({ message: null }),
}));

export function toast(message: string, duration?: number): void {
  useToastStore.getState().show(message, duration);
}
