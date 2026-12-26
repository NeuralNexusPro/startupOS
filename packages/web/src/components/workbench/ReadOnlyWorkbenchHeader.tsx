import { ArrowLeft } from 'lucide-react';

import { Button } from '@/components/ui/button';

interface Props {
  title: string;
  onBack: () => void;
  backRef?: React.Ref<HTMLButtonElement>;
  children?: React.ReactNode;
}

export const ReadOnlyWorkbenchHeader = ({ title, onBack, backRef, children }: Props): React.ReactElement =>
  <header className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
    <Button ref={backRef} type="button" autoFocus size="sm" variant="ghost" onClick={onBack}>
      <ArrowLeft aria-hidden className="mr-1 size-4" />返回任务详情
    </Button>
    <h2 className="min-w-0 flex-1 truncate text-sm font-bold">{title} · 只读</h2>
    {children}
  </header>;
