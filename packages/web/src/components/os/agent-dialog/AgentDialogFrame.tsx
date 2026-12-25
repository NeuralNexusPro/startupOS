import type { ReactNode, RefObject } from 'react';

import { cn } from '@originos/core/lib/utils';

interface AgentDialogFrameProps {
  hostRef?: RefObject<HTMLDivElement>;
  compact?: boolean;
  readOnly?: boolean;
  navigation: ReactNode;
  icon: ReactNode;
  name: string;
  status?: ReactNode;
  title: string;
  actions: ReactNode;
  children: ReactNode;
}

/** Shared window chrome. Opening a read-only transcript never mounts the live session controller. */
export const AgentDialogFrame = ({
  hostRef, compact, readOnly, navigation, icon, name, status, title, actions, children,
}: AgentDialogFrameProps): JSX.Element => {
  return (
    <div ref={hostRef} className={cn('relative flex h-full min-h-0 min-w-0 flex-col',
      readOnly ? 'native-no-drag w-full overflow-hidden bg-background text-foreground' : 'text-gray-800 dark:text-gray-200')}>
      <header className={cn('relative z-50 flex shrink-0 items-center whitespace-nowrap border-b backdrop-blur-acrylic',
        readOnly ? 'min-h-12 border-border bg-card py-2 text-card-foreground'
          : 'native-drag-region h-12 border-black/5 bg-white/30 dark:border-white/10 dark:bg-gray-900/30',
        compact ? 'gap-1 px-2' : 'gap-2 px-3')}>
        {navigation}
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
        <span aria-hidden="true" className="shrink-0 text-xl">{icon}</span>
        <h2 className={cn('min-w-0 max-w-56 truncate text-sm font-bold',
          readOnly ? 'max-w-[25%]' : 'text-gray-900 dark:text-white')} title={name}>{name}</h2>
        {status}
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
        <span className={cn('min-w-0 flex-1 text-sm', readOnly
          ? 'line-clamp-2 whitespace-normal font-medium [overflow-wrap:anywhere]'
          : 'truncate text-gray-600 dark:text-gray-300')} title={title}>{title}</span>
        {actions}
      </header>
      <div className="relative flex min-h-0 flex-1">{children}</div>
    </div>
  );
};
