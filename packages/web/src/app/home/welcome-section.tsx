/* eslint-disable @typescript-eslint/explicit-function-return-type */
// 首页无项目时的欢迎面板展示组件。
'use client';

import { LayoutGrid, Search, FolderOpen, Command, PanelTop } from 'lucide-react';

import { Button } from '@/components/ui/button';

const DESKTOP_WIDGETS = [
  { label: '工作区', value: 'Workspace', icon: FolderOpen },
  { label: '快捷指令', value: 'Command K', icon: Command },
];

export function WelcomeSection({ onCreateProject }: {
  onCreateProject: () => void;
}) {
  return (
    <div className="workspace-panel overflow-hidden p-8 text-center md:p-12">
      <div className="mx-auto flex max-w-4xl flex-col items-center justify-center">
        <div className="mb-7 flex h-12 w-12 items-center justify-center rounded-lg bg-secondary text-primary">
          <PanelTop className="h-5 w-5" />
        </div>

        <h1 className="mb-3 text-4xl font-semibold tracking-tight text-foreground md:text-5xl">
          欢迎进入 OriginOS
        </h1>
        <p className="mb-8 max-w-2xl text-lg text-muted-foreground md:text-xl">
          在这里组织项目、打开工具，并持续推进日常工作。先创建一个项目，或者直接从应用页进入工作流。
        </p>

        <div className="mb-10 flex flex-wrap items-center justify-center gap-4">
          <Button
            size="lg"
            onClick={onCreateProject}
            className="gap-2 rounded-lg bg-primary px-6 text-primary-foreground hover:bg-primary/90"
          >
            <FolderOpen className="h-4 w-4" />
            创建项目
          </Button>
          <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-secondary/60 px-4 py-3 text-sm text-muted-foreground">
            <Search className="h-4 w-4" />
            按下 Command/Ctrl + K 打开 Spotlight
          </div>
        </div>

        <div className="mx-auto mb-8 grid w-full max-w-2xl grid-cols-1 gap-3 md:grid-cols-2">
          {DESKTOP_WIDGETS.map((widget) => (
            <div key={widget.label} className="rounded-lg border border-border bg-secondary/40 px-4 py-4 text-left">
              <widget.icon className="mb-3 h-5 w-5 text-primary" />
              <div className="text-xs font-medium text-muted-foreground">{widget.label}</div>
              <div className="mt-1 text-base font-semibold text-foreground">{widget.value}</div>
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={() => {
            document.querySelector('[data-tour="apps-section"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
          className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
        >
          <LayoutGrid className="h-4 w-4 text-primary" />
          打开应用启动器
        </button>
      </div>
    </div>
  );
}
