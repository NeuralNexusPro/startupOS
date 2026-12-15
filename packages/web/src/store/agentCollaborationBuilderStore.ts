import { createStore } from 'zustand/vanilla';

import { definitions, DefinitionError } from '@/services/agent-collaboration/definitions';

import type { AgentCollaborationDefinition as Definition, CollaborationValidationIssue } from '@originos/core/lib/features/agent-collaboration/types';

function blank(): Definition {
  return {
    id: `collab-${crypto.randomUUID()}`, name: '', goal: '', finalDeliverable: '', deliveries: [],
    version: 1, status: 'draft', createdAt: '', updatedAt: '',
  };
}

type Operation = 'save' | 'publish' | 'revise';
interface BuilderState {
  definition: Definition;
  baseline: Definition;
  items: Definition[];
  initialized: boolean;
  past: Definition[];
  future: Definition[];
  pending: Operation | null;
  error: string;
  serverIssues: CollaborationValidationIssue[];
  load: (signal: AbortSignal) => Promise<void>;
  select: (item?: Definition) => void;
  change: (patch: Partial<Definition>, group?: string, ephemeral?: boolean) => void;
  history: (direction: 'undo' | 'redo') => void;
  write: (operation: Operation) => Promise<boolean>;
}

function reset(definition: Definition) {
  return { definition, baseline: definition, past: [], future: [], error: '', serverIssues: [] };
}

export function createBuilderStore() {
  let lastGroup: string | undefined;
  let lastChange = 0;
  let listRequest = 0;
  return createStore<BuilderState>((set, get) => ({
    ...reset(blank()), items: [], initialized: false, pending: null,
    async load(signal) {
      const request = ++listRequest;
      const previous = new Set(get().items);
      const listed = await definitions.list(signal);
      if (signal.aborted || request !== listRequest) {return;}
      // Writes completed during this request take priority over the older server snapshot.
      const { initialized, items } = get();
      const saved = items.filter(item => !previous.has(item));
      const savedIds = new Set(saved.map(item => item.id));
      set({
        ...(!initialized && listed[0] ? reset(listed[0]) : {}),
        initialized: true,
        items: [...saved, ...listed.filter(item => !savedIds.has(item.id))],
      });
    },
    select(item) {
      if (get().pending) {return;}
      lastGroup = undefined;
      set({ ...reset(item ?? blank()), initialized: true });
    },
    change(patch, group, ephemeral = false) {
      const { definition, past, future, pending } = get();
      if (pending || definition.status === 'published') {return;}
      const now = Date.now();
      const continued = group && group === lastGroup && now - lastChange < 800;
      lastGroup = group;
      lastChange = now;
      set({
        initialized: true, definition: { ...definition, ...patch },
        past: continued || ephemeral ? past : [...past.slice(-99), definition],
        future: ephemeral ? future : [], error: '', serverIssues: [],
      });
    },
    history(direction) {
      const { definition, past, future, pending } = get();
      const undo = direction === 'undo';
      const stack = undo ? past : future;
      const next = stack[stack.length - 1];
      if (!next || pending || definition.status === 'published') {return;}
      lastGroup = undefined;
      set({
        definition: next, error: '', serverIssues: [],
        past: undo ? past.slice(0, -1) : [...past, definition],
        future: undo ? [...future, definition] : future.slice(0, -1),
      });
    },
    async write(operation) {
      const { pending, definition } = get();
      if (pending || (operation === 'revise') !== (definition.status === 'published')) {return false;}
      lastGroup = undefined;
      set({ initialized: true, pending: operation, error: '', serverIssues: [] });
      const accept = (saved: Definition, versionChanged: boolean) => {
        set(({ items }) => ({
          ...(versionChanged ? reset(saved) : { definition: saved, baseline: saved }),
          items: [saved, ...items.filter(item => item.id !== saved.id)],
        }));
      };
      try {
        if (operation !== 'revise') {accept(await definitions.save(definition), false);}
        if (operation !== 'save') {accept(await definitions.version(get().definition.id, operation), true);}
        return true;
      } catch (reason) {
        set({
          error: reason instanceof Error ? reason.message : '写入失败，请重试',
          serverIssues: reason instanceof DefinitionError ? reason.issues : [],
        });
        return false;
      } finally {
        set({ pending: null });
      }
    },
  }));
}
