import type { SessionPresentationArtifactView } from '@originos/core/lib/features/agent/presentation';

export interface WorkbenchRendererResource {
  /** A previously policy-validated, same-origin URL. Renderers cannot inject code/components. */
  url: string;
  title?: string;
  dispose?: () => void;
}

export type WorkbenchArtifactRendererFactory = (
  view: SessionPresentationArtifactView,
) => WorkbenchRendererResource;

const renderers = new Map<string, WorkbenchArtifactRendererFactory>();
export function registerWorkbenchArtifactRenderer(
  mediaType: string,
  factory: WorkbenchArtifactRendererFactory,
): () => void {
  renderers.set(mediaType, factory);
  return () => {
    if (renderers.get(mediaType) === factory) renderers.delete(mediaType);
  };
}

export function getWorkbenchArtifactRenderer(mediaType: string): WorkbenchArtifactRendererFactory | undefined {
  return renderers.get(mediaType);
}

export function clearWorkbenchArtifactRenderers(): void {
  renderers.clear();
}
