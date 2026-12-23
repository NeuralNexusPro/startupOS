import { createContext } from 'react';

/** Native windows have their own renderer and are closed by the host. */
export const AppWindowIdContext = createContext<string | null>(null);
