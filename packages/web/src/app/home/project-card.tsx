/* eslint-disable @typescript-eslint/explicit-function-return-type */
// 首页项目卡片展示组件（含草稿徽标、删除确认、协作/方案入口）。
'use client';

import * as React from 'react';
import { Trash2, Sparkles, Network, FileText, FolderKanban } from 'lucide-react';

import { cn } from '@originos/core/lib/utils';
import { resolveVisualAccentClass } from '@/lib/visual-accent';

export interface ProjectCardProps {
  id: string;
  name: string;
  description: string;
  domain: string;
  lastModified: number;
  ontologySize: number;
  color: string;
  status?: string;
  hasSolution: boolean;
}

export function formatRelativeTime(timestamp: number) {
  const diffMs = Date.now() - timestamp;
  const hours = Math.floor(diffMs / (1000 * 60 * 60));

  if (hours < 1) {
    return '刚刚更新';
  }
  if (hours < 24) {
    return `${hours} 小时前`;
  }

  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

export function ProjectCard({ project, onClick, onDelete, onSolutionDesign, onCollaborate }: {
  project: ProjectCardProps;
  onClick?: () => void;
  onDelete?: (projectId: string) => void;
  onSolutionDesign?: (projectId: string) => void;
  onCollaborate?: (projectId: string) => void;
}) {
  const isDraft = project.status === 'draft';
  const [showDeleteConfirm, setShowDeleteConfirm] = React.useState(false);
  const accentClass = resolveVisualAccentClass(project.color);

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowDeleteConfirm(true);
  };

  const confirmDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    onDelete?.(project.id);
    setShowDeleteConfirm(false);
  };

  const cancelDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowDeleteConfirm(false);
  };

  return (
    <div
      onClick={onClick}
      className={cn(
        'home-card group relative overflow-hidden rounded-2xl border p-5 shadow-sm transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:shadow-md',
        accentClass
      )}
    >
      {/* Draft Badge */}
      {isDraft && (
        <div className="absolute right-3 top-3 rounded-full border border-[#e7cfaa] bg-[#f7efe2] px-2 py-1 text-xs font-medium text-[#8a5c25]">
          访谈中
        </div>
      )}

      {/* Delete Confirmation Overlay */}
      {showDeleteConfirm && (
        <div className="absolute inset-0 bg-black/80 backdrop-blur-sm rounded-xl flex flex-col items-center justify-center gap-3 z-10">
          <p className="text-white text-sm font-medium px-4 text-center">
            确定要删除项目 "{project.name}" 吗？
          </p>
          <div className="flex gap-2">
            <button
              onClick={confirmDelete}
              className="px-4 py-2 rounded-lg bg-red-500 text-white hover:bg-red-600 transition-colors text-sm font-medium"
            >
              删除
            </button>
            <button
              onClick={cancelDelete}
              className="px-4 py-2 rounded-lg bg-white/20 text-white hover:bg-white/30 transition-colors text-sm font-medium"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* App Icon */}
      <div className="mb-4 flex items-start justify-between">
        <div
          className={cn(
            'home-card-accent flex h-12 w-12 items-center justify-center rounded-xl shadow-sm',
            accentClass
          )}
        >
          {isDraft ? <FileText className="h-5 w-5" /> : <FolderKanban className="h-5 w-5" />}
        </div>
        <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
          <button
            onClick={handleDelete}
            className="rounded-lg p-1.5 transition-colors hover:bg-red-500/10"
            title="删除项目"
          >
            <Trash2 className="w-4 h-4 text-red-400" />
          </button>
        </div>
      </div>

      {/* Project Info */}
      <div>
        <h3 className="mb-2 text-lg font-semibold text-foreground transition-colors group-hover:text-primary">
          {project.name}
        </h3>
        <p className="mb-4 min-h-[2.5rem] line-clamp-2 text-sm text-muted-foreground">
          {project.description}
        </p>

        {/* Metadata */}
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <svg className="w-3.5 h-3.5" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor">
              <path d="M21 21l-4.44-4.44M10.07 10.07l1.59 1.59" strokeWidth={1.5} />
              <circle cx="12" cy="12" r="10" strokeWidth={1.5} />
            </svg>
            {project.ontologySize} 节点
          </span>
          <span className="flex items-center gap-1">
            <svg className="w-3.5 h-3.5" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor">
              <rect x="2" y="2" width="20" height="20" rx="2" strokeWidth={1.5} />
              <path d="M12 20v-2M10 14H6m12 4h-6m12-4h-4l-2 2" strokeWidth={1.5} />
            </svg>
            {formatRelativeTime(project.lastModified)}
          </span>
        </div>

        {/* Action Buttons */}
        {(onSolutionDesign || onCollaborate) && (project.ontologySize > 0 || project.hasSolution) && (
          <div className="mt-4 space-y-2 border-t border-border/70 pt-3">
            {onCollaborate && project.hasSolution && (
              <button
                onClick={(e) => { e.stopPropagation(); onCollaborate(project.id); }}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-secondary px-3 py-2 text-xs font-medium text-secondary-foreground transition-colors hover:bg-secondary/75"
              >
                <Network className="w-3.5 h-3.5" />
                多 Agent 协作
              </button>
            )}
            {onSolutionDesign && (
              <button
                onClick={(e) => { e.stopPropagation(); onSolutionDesign(project.id); }}
                className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary text-xs font-medium transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5" />
                AI 解决方案设计
              </button>
            )}
          </div>
        )}
      </div>

    </div>
  );
}
