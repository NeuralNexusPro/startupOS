import { parseCollaborationFlow, parseDeliveryExecution, validateDeliveryExecution, validateDeliveryGraph } from '@originos/core/lib/features/agent-collaboration/editor';
import { createStore, type StoreApi } from 'zustand/vanilla';

import { definitions, DefinitionError } from '@/services/agent-collaboration/definitions';

import type {
  AgentCollaborationDefinition as Definition, CollaborationExecutionCapabilities, CollaborationValidationIssue,
  CollaborationFlowData, DeliveryExecution,
} from '@originos/core/lib/features/agent-collaboration/types';

function blank(): Definition {
  return {
    id: `collab-${crypto.randomUUID()}`, name: '', goal: '', finalDeliverable: '', deliveries: [],
    version: 1, status: 'draft', createdAt: '', updatedAt: '',
  };
}

type Operation = 'save' | 'publish' | 'revise';
interface Draft {
  definition: Definition;
  concurrencyInputs: ReadonlyMap<string, string>;
}

interface DraftState extends Draft {
  baseline: Definition;
  past: Draft[];
  future: Draft[];
  error: string;
  serverIssues: CollaborationValidationIssue[];
}

interface BuilderState extends DraftState {
  items: Definition[];
  initialized: boolean;
  executionCapabilities: CollaborationExecutionCapabilities;
  pending: Operation | 'import' | null;
  exportFlow: () => CollaborationFlowData;
  importFlow: (flow: CollaborationFlowData) => Promise<boolean>;
  load: (signal: AbortSignal) => Promise<void>;
  select: (item?: Definition) => void;
  change: (patch: Partial<Definition>, group?: string, ephemeral?: boolean) => void;
  setExecutionCapabilities: (capabilities: CollaborationExecutionCapabilities) => void;
  setExecutionMode: (id: string, mode: DeliveryExecution['mode']) => void;
  setConcurrencyInput: (id: string, value: string) => void;
  blurConcurrencyInput: (id: string) => void;
  history: (direction: 'undo' | 'redo') => void;
  write: (operation: Operation) => Promise<boolean>;
}

function reset(definition: Definition): DraftState {
  return { definition, baseline: definition, concurrencyInputs: new Map(), past: [], future: [], error: '', serverIssues: [] };
}

function snapshot({ definition, concurrencyInputs }: Draft): Draft {
  return { definition, concurrencyInputs };
}

// Reject empty, fractional and exponential input before JS can coerce or round it.
function executionFromInput(value: string): { mode: 'forEach'; maxConcurrency: number | undefined } {
  return { mode: 'forEach', maxConcurrency: /^\d+$/.test(value) ? Number(value) : undefined };
}

// Derive field paths from the current order, including after deletion and undo.
function executionIssues({ definition, concurrencyInputs }: Draft, options: {
  editingId?: string;
  publish?: CollaborationExecutionCapabilities;
} = {}): CollaborationValidationIssue[] {
  return definition.deliveries.flatMap(({ id, execution }, index) => {
    if (id === options.editingId || execution === undefined) {return [];}
    const value = concurrencyInputs.get(id);
    const candidate = value === undefined ? execution : executionFromInput(value);
    if (options.publish) {return validateDeliveryExecution(candidate, index, options.publish);}
    const parsed = parseDeliveryExecution(candidate);
    return 'path' in parsed ? [{ ...parsed, path: `deliveries[${index}].execution.${parsed.path}` }] : [];
  });
}

function withExecution(definition: Definition, id: string, execution: DeliveryExecution): Definition['deliveries'] {
  return definition.deliveries.map(item => item.id === id ? { ...item, execution } : item);
}

function flowForExport(draft: Draft): CollaborationFlowData {
  const [issue] = executionIssues(draft);
  if (issue) {throw new Error(issue.message);}
  return parseCollaborationFlow(draft.definition);
}

async function saveImportedDraft(flow: CollaborationFlowData, set: StoreApi<BuilderState>['setState']): Promise<boolean> {
  set({ pending: 'import', error: '' });
  try {
    const saved = await definitions.create(flow);
    set(({ items }) => ({ ...reset(saved), initialized: true, items: [saved, ...items] }));
    return true;
  } catch (reason) {
    set({ error: reason instanceof Error ? reason.message : '导入失败，请重试' });
    return false;
  } finally {
    set({ pending: null });
  }
}

export function createBuilderStore(): StoreApi<BuilderState> {
  let lastGroup: string | undefined;
  let lastChange = 0;
  let listRequest = 0;

  function edit(state: BuilderState, next: Draft, { group, ephemeral, editingId }: {
    group?: string; ephemeral?: boolean; editingId?: string;
  }): Partial<BuilderState> {
    const now = Date.now();
    const continued = group && group === lastGroup && now - lastChange < 800;
    lastGroup = group;
    lastChange = now;
    return {
      ...next, initialized: true,
      past: continued || ephemeral ? state.past : [...state.past.slice(-99), snapshot(state)],
      future: ephemeral ? state.future : [], error: '',
      serverIssues: next.concurrencyInputs.size ? executionIssues(next, { editingId }) : [],
    };
  }

  return createStore<BuilderState>((set, get) => ({
    ...reset(blank()), items: [], initialized: false, pending: null,
    executionCapabilities: { supportsForEach: false },
    setExecutionCapabilities({ supportsForEach }): void {
      set({ executionCapabilities: { supportsForEach: supportsForEach === true } });
    },
    async load(signal): Promise<void> {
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
    select(item): void {
      if (get().pending) {return;}
      lastGroup = undefined;
      set({ ...reset(item ?? blank()), initialized: true });
    },
    exportFlow: (): CollaborationFlowData => flowForExport(get()),
    async importFlow(flow): Promise<boolean> {
      if (get().pending) {return false;}
      lastGroup = undefined;
      return saveImportedDraft(flow, set);
    },
    change(patch, group, ephemeral = false): void {
      const state = get();
      if (state.pending || state.definition.status === 'published') {return;}
      const definition = { ...state.definition, ...patch };
      let { concurrencyInputs } = state;
      if (concurrencyInputs.size && patch.deliveries && patch.deliveries !== state.definition.deliveries) {
        const retained = new Map<string, string>();
        for (const { id, execution } of patch.deliveries) {
          const value = concurrencyInputs.get(id);
          if (value === undefined || execution?.mode !== 'forEach') {continue;}
          const parsed = parseDeliveryExecution(executionFromInput(value));
          if ('path' in parsed || execution.maxConcurrency === parsed.maxConcurrency) {retained.set(id, value);}
        }
        concurrencyInputs = retained;
      }
      set(edit(state, { definition, concurrencyInputs }, { group, ephemeral }));
    },
    setExecutionMode(id, mode): void {
      const { definition, executionCapabilities, change } = get();
      const item = definition.deliveries.find(delivery => delivery.id === id);
      if (!executionCapabilities.supportsForEach || !item || (item.execution?.mode ?? 'once') === mode) {return;}
      const execution: DeliveryExecution = mode === 'forEach' ? { mode, maxConcurrency: 1 } : { mode };
      change({ deliveries: withExecution(definition, id, execution) });
    },
    setConcurrencyInput(id, value): void {
      const state = get();
      const { definition, executionCapabilities, pending } = state;
      if (pending || definition.status === 'published' || !executionCapabilities.supportsForEach) {return;}
      const item = definition.deliveries.find(delivery => delivery.id === id);
      if (item?.execution?.mode !== 'forEach') {return;}
      const concurrencyInputs = new Map(state.concurrencyInputs);
      concurrencyInputs.set(id, value);
      const parsed = parseDeliveryExecution(executionFromInput(value));
      // Even a buffer-only edit must trip the builder's definition !== baseline leave guard.
      const deliveries = 'path' in parsed ? definition.deliveries : withExecution(definition, id, parsed);
      const next = { definition: { ...definition, deliveries }, concurrencyInputs };
      set(edit(state, next, { group: `${id}:maxConcurrency`, editingId: id }));
    },
    blurConcurrencyInput(id): void {
      const state = get();
      const value = state.concurrencyInputs.get(id);
      if (state.pending || value === undefined) {return;}
      lastGroup = undefined;
      const parsed = parseDeliveryExecution(executionFromInput(value));
      if ('path' in parsed) {
        set({ serverIssues: executionIssues(state) });
      } else {
        const concurrencyInputs = new Map(state.concurrencyInputs);
        concurrencyInputs.delete(id);
        set({ concurrencyInputs });
      }
    },
    history(direction): void {
      const state = get();
      const { definition, past, future, pending } = state;
      const undo = direction === 'undo';
      const stack = undo ? past : future;
      const next = stack[stack.length - 1];
      if (!next || pending || definition.status === 'published') {return;}
      lastGroup = undefined;
      set({
        ...next, error: '', serverIssues: executionIssues(next),
        past: undo ? past.slice(0, -1) : [...past, snapshot(state)],
        future: undo ? [...future, snapshot(state)] : future.slice(0, -1),
      });
    },
    async write(operation): Promise<boolean> {
      const state = get();
      const { pending, definition, executionCapabilities } = state;
      if (pending || (operation === 'revise') !== (definition.status === 'published')) {return false;}
      lastGroup = undefined;
      const issues = executionIssues(state, { publish: operation === 'publish' ? executionCapabilities : undefined });
      if (operation === 'publish') {issues.push(...validateDeliveryGraph(definition.deliveries));}
      if (issues.length) {
        set({ error: issues[0]!.message, serverIssues: issues });
        return false;
      }
      set({ initialized: true, pending: operation, error: '', serverIssues: [] });
      const accept = (saved: Definition, versionChanged: boolean): void => {
        set(({ items }) => ({
          ...(versionChanged ? reset(saved) : { definition: saved, baseline: saved, concurrencyInputs: new Map<string, string>() }),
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
