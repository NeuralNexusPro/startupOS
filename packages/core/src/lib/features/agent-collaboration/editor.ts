import type {
  AgentCollaborationDefinition, ArtifactDisplay, CollaborationDelivery, CollaborationExecutionCapabilities,
  CollaborationValidationIssue, CollaborationValidationPurpose, DeliveryExecution,
} from './types';

export const collaborationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

/** Reserved runtime directories contain private receipts, not user deliverables. */
export function isDeliveryArtifactPath(relative: string): boolean {
  return !/[\\:?#\p{Cc}]/u.test(relative) && !/^(?:\.items|\.batch|evidence)(?:\/|$)/i.test(relative)
    && !relative.split('/').some(part => !part || part !== part.trim() || part.endsWith('.'));
}

/** Before display preferences, only automatic file checks constrained paths and reserved their names. */
function isLegacyCheckedPath(relative: string): boolean {
  return !/[\\:]/.test(relative) && !relative.split('/').some(part => !part || part === '.' || part === '..');
}

/** Format hint only. Preview still requires an explicit matching preference. */
export function suggestArtifactDisplay(relative: string): ArtifactDisplay {
  const file = relative.trim();
  if (!isDeliveryArtifactPath(file)) return 'default';
  if (/\.html?$/i.test(file)) return 'html';
  if (/\.(?:md|markdown)$/i.test(file)) return 'markdown';
  return 'default';
}

function hasOwn<K extends string>(value: object, key: K): value is Record<K, unknown> {
  return Object.hasOwn(value, key);
}

/** Parse an explicitly supplied setting. Paths are relative to execution. */
export function parseDeliveryExecution(value: unknown): DeliveryExecution | CollaborationValidationIssue {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !hasOwn(value, 'mode')
    || (value.mode !== 'once' && value.mode !== 'forEach')) {
    return { path: 'mode', message: '请选择有效的执行方式' };
  }
  if (value.mode === 'once' && hasOwn(value, 'maxConcurrency')) {
    return { path: 'maxConcurrency', message: '执行一次不能设置最大并发数' };
  }
  const extra = Object.keys(value).find((key) => key !== 'mode' && key !== 'maxConcurrency');
  if (extra !== undefined) return { path: extra, message: '不支持此执行设置' };
  if (value.mode === 'once') return { mode: 'once' };
  const limit = hasOwn(value, 'maxConcurrency') ? value.maxConcurrency : undefined;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
    return { path: 'maxConcurrency', message: `请输入大于 0 的整数，且不能超过 ${Number.MAX_SAFE_INTEGER}` };
  }
  return { mode: 'forEach', maxConcurrency: limit };
}

/** Shared by publication and runtime boundaries. Reading a definition needs no host capability. */
export function validateDeliveryExecution(
  execution: unknown,
  index: number,
  capabilities?: CollaborationExecutionCapabilities,
): CollaborationValidationIssue[] {
  if (execution === undefined) return [];
  const prefix = `deliveries[${index}]`;
  const parsed = parseDeliveryExecution(execution);
  if ('path' in parsed) return [{ ...parsed, path: `${prefix}.execution.${parsed.path}` }];
  if (parsed.mode === 'forEach' && capabilities?.supportsForEach !== true) {
    return [{ path: `${prefix}.execution.mode`, message: '当前运行端暂不支持按需并发' }];
  }
  return [];
}

/** Follow dependencies backwards from the proposed source. A new edge can only
 * introduce a cycle if its target is already an ancestor of the source. */
export function connectionError(
  deliveries: readonly CollaborationDelivery[], source: string, target: string,
): string | undefined {
  const parents = new Map(deliveries.map(({ id, dependsOn }) => [id, dependsOn]));
  if (!parents.has(source) || !parents.has(target)) return '交接任务不存在';
  if (source === target) return '任务不能连接到自己';
  if (parents.get(target)?.includes(source)) return '这两个任务之间已有相同的交接';
  const pending = [source];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === target) return '这条交接会形成循环依赖';
    if (visited.has(id)) continue;
    visited.add(id);
    for (const parent of parents.get(id) ?? []) pending.push(parent);
  }
  return undefined;
}

/** Return one offending cycle in handoff order, excluding any path leading into it. */
export function cycleIds(deliveries: readonly CollaborationDelivery[]): string[] {
  const parents = new Map(deliveries.map(({ id, dependsOn }) => [id, dependsOn]));
  const visited = new Set<string>();
  const active = new Map<string, number>();
  const stack: { id: string; next: number }[] = [];
  for (const start of parents.keys()) {
    if (visited.has(start)) continue;
    stack.push({ id: start, next: 0 });
    while (stack.length) {
      const current = stack[stack.length - 1]!;
      active.set(current.id, stack.length - 1);
      const parent = parents.get(current.id)?.[current.next++];
      if (parent === undefined) {
        visited.add(current.id);
        active.delete(current.id);
        stack.pop();
        continue;
      }
      const index = active.get(parent);
      if (index !== undefined) return stack.slice(index).reverse().map(({ id }) => id);
      if (!visited.has(parent)) stack.push({ id: parent, next: 0 });
    }
  }
  return [];
}

/** Remove all incident edges without bypassing a deleted delivery's acceptance gate. */
export function removeDelivery(deliveries: readonly CollaborationDelivery[], id: string): CollaborationDelivery[] {
  return deliveries.filter((item) => item.id !== id).map((item) => item.dependsOn.includes(id)
    ? { ...item, dependsOn: item.dependsOn.filter((parent) => parent !== id) }
    : item);
}

export function validateAgentCollaboration(
  definition: AgentCollaborationDefinition,
  availableAgentIds: ReadonlySet<string>,
  capabilities?: CollaborationExecutionCapabilities,
  purpose: CollaborationValidationPurpose = 'current',
): CollaborationValidationIssue[] {
  const issues: CollaborationValidationIssue[] = [];
  const add = (path: string, message: string): void => { issues.push({ path, message }); };
  if (!collaborationIdPattern.test(definition.id)) add('id', '协作 ID 无效');
  if (!definition.name.trim()) add('name', '请输入协作名称');
  if (!definition.goal.trim()) add('goal', '请输入协作目标');
  if (!definition.finalDeliverable.trim()) add('finalDeliverable', '请输入最终交付物');
  if (definition.deliveries.length < 2) add('deliveries', '至少选择两个交付任务');
  issues.push(...validateDeliveryGraph(definition.deliveries));
  if (definition.deliveries.some(row => row.execution?.mode === 'forEach')
    && capabilities?.permitsBatch && !capabilities.permitsBatch(definition)) {
    add('deliveries', '此流程与本机授权的批量工具或交接顺序不匹配');
  }
  const legacyPaths = purpose === 'inspect-frozen' && definition.status === 'published'
    && definition.deliveries.every(delivery => delivery.artifactDisplay === undefined);
  const validPath = legacyPaths ? isLegacyCheckedPath : isDeliveryArtifactPath;
  const artifactPaths = new Set<string>();
  for (const [index, delivery] of definition.deliveries.entries()) {
    const prefix = `deliveries[${index}]`;
    issues.push(...validateDeliveryExecution(delivery.execution, index, capabilities));
    if (!availableAgentIds.has(delivery.agentId)) add(`${prefix}.agentId`, '所选 Agent 不存在');
    if (!delivery.title.trim()) add(`${prefix}.title`, '请输入任务名称');
    if (!delivery.artifactName.trim()) add(`${prefix}.artifactName`, '请输入交付物名称');
    if (delivery.execution?.mode !== 'forEach' && delivery.dependsOn?.length === 0
      && !(delivery.externalInputs ?? []).some((input) => input.trim())) {
      add(`${prefix}.externalInputs`, '起始任务需要定义外部输入');
    }
    if ((delivery.externalInputs ?? []).some((input) => !input.trim())) add(`${prefix}.externalInputs`, '外部输入不能为空');
    if (delivery.criteria.length === 0) add(`${prefix}.criteria`, '请定义完成标准');
    const display = delivery.artifactDisplay;
    const preview = display === 'html' || display === 'markdown';
    if (display !== undefined && !preview && display !== 'default') {
      add(`${prefix}.artifactDisplay`, '请选择有效的交付物展示方式');
    }
    const artifactPath = delivery.artifactPath?.trim() ?? '';
    const fileRequired = delivery.criteria.some((criterion) => criterion.check === 'artifact_exists');
    if (fileRequired || preview || (!legacyPaths && artifactPath)) {
      if (!validPath(artifactPath)) {
        add(`${prefix}.artifactPath`, preview ? '预览需要安全的产物相对路径' : '自动检查需要安全的产物相对路径');
      } else {
        if (preview && display !== suggestArtifactDisplay(artifactPath)) {
          add(`${prefix}.artifactDisplay`, '展示方式与产物文件扩展名不匹配');
        }
        const key = artifactPath.toLocaleLowerCase();
        if (artifactPaths.has(key)) add(`${prefix}.artifactPath`, '产物路径不能与其他交付任务重复');
        artifactPaths.add(key);
      }
    }
    const criterionIds = new Set<string>();
    for (const [criterionIndex, criterion] of delivery.criteria.entries()) {
      if (!collaborationIdPattern.test(criterion.id) || criterionIds.has(criterion.id)) {
        add(`${prefix}.criteria[${criterionIndex}].id`, '完成标准 ID 无效或重复');
      }
      criterionIds.add(criterion.id);
    }
    if (delivery.criteria.some((criterion) => !criterion.description.trim())) add(`${prefix}.criteria`, '完成标准不能为空');
    if (delivery.criteria.some((criterion) => criterion.check === 'human') && !delivery.requiresHitl) {
      add(`${prefix}.requiresHitl`, '定性完成标准必须开启人工确认');
    }
    if (delivery.requiresHitl && !delivery.approverName?.trim()) add(`${prefix}.approverName`, '请指定审批人');
  }
  return issues;
}

/** Published snapshots must have a valid graph even when the reading host cannot run them. */
export function validateDeliveryGraph(deliveries: readonly CollaborationDelivery[]): CollaborationValidationIssue[] {
  const issues: CollaborationValidationIssue[] = [];
  const add = (path: string, message: string): void => { issues.push({ path, message }); };
  const ids = new Set<string>();
  for (const [index, delivery] of deliveries.entries()) {
    if (!collaborationIdPattern.test(delivery.id) || ids.has(delivery.id)) {
      add(`deliveries[${index}].id`, '交付任务 ID 无效或重复');
    }
    ids.add(delivery.id);
  }
  for (const [index, delivery] of deliveries.entries()) {
    if (!Array.isArray(delivery.dependsOn)) {
      add(`deliveries[${index}].dependsOn`, '依赖的交付任务无效');
      continue;
    }
    if (delivery.execution?.mode === 'forEach' && delivery.dependsOn.length !== 1) {
      add(`deliveries[${index}].dependsOn`, '请为按需并发节点连接一个清单来源');
      continue;
    }
    for (const parent of delivery.dependsOn) {
      if (!ids.has(parent) || parent === delivery.id) add(`deliveries[${index}].dependsOn`, '依赖的交付任务无效');
    }
    if (new Set(delivery.dependsOn).size !== delivery.dependsOn.length) {
      add(`deliveries[${index}].dependsOn`, '上游交付任务不能重复');
    }
  }
  const cycle = new Set(cycleIds(deliveries));
  if (cycle.size) {
    add('deliveries', '交付依赖不能形成循环');
    for (const [index, delivery] of deliveries.entries()) {
      if (delivery.execution?.mode === 'forEach' && cycle.has(delivery.id)) {
        add(`deliveries[${index}].dependsOn`, '交付依赖不能形成循环');
      }
    }
  }
  return issues;
}
