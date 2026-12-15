import type { AgentCollaborationDefinition, CollaborationDelivery, CollaborationValidationIssue } from './types';

export const collaborationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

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
): CollaborationValidationIssue[] {
  const issues: CollaborationValidationIssue[] = [];
  const add = (path: string, message: string): void => { issues.push({ path, message }); };
  if (!collaborationIdPattern.test(definition.id)) add('id', '协作 ID 无效');
  if (!definition.name.trim()) add('name', '请输入协作名称');
  if (!definition.goal.trim()) add('goal', '请输入协作目标');
  if (!definition.finalDeliverable.trim()) add('finalDeliverable', '请输入最终交付物');
  if (definition.deliveries.length < 2) add('deliveries', '至少选择两个交付任务');
  const ids = new Set<string>();
  const artifactPaths = new Set<string>();
  for (const [index, delivery] of definition.deliveries.entries()) {
    const prefix = `deliveries[${index}]`;
    if (!collaborationIdPattern.test(delivery.id) || ids.has(delivery.id)) add(`${prefix}.id`, '交付任务 ID 无效或重复');
    ids.add(delivery.id);
    if (!availableAgentIds.has(delivery.agentId)) add(`${prefix}.agentId`, '所选 Agent 不存在');
    if (!delivery.title.trim()) add(`${prefix}.title`, '请输入任务名称');
    if (!delivery.artifactName.trim()) add(`${prefix}.artifactName`, '请输入交付物名称');
    if (delivery.dependsOn.length === 0 && !(delivery.externalInputs ?? []).some((input) => input.trim())) {
      add(`${prefix}.externalInputs`, '起始任务需要定义外部输入');
    }
    if ((delivery.externalInputs ?? []).some((input) => !input.trim())) add(`${prefix}.externalInputs`, '外部输入不能为空');
    if (delivery.criteria.length === 0) add(`${prefix}.criteria`, '请定义完成标准');
    if (delivery.criteria.some((criterion) => criterion.check === 'artifact_exists')) {
      const artifactPath = delivery.artifactPath?.trim() ?? '';
      const segments = artifactPath.split('/');
      if (!artifactPath || artifactPath.includes('\\') || artifactPath.includes(':')
        || segments.some((segment) => segment === '..' || segment === '.' || !segment)) {
        add(`${prefix}.artifactPath`, '自动检查需要安全的产物相对路径');
      } else {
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
  for (const [index, delivery] of definition.deliveries.entries()) {
    for (const parent of delivery.dependsOn) {
      if (!ids.has(parent) || parent === delivery.id) add(`deliveries[${index}].dependsOn`, '依赖的交付任务无效');
    }
    if (new Set(delivery.dependsOn).size !== delivery.dependsOn.length) {
      add(`deliveries[${index}].dependsOn`, '上游交付任务不能重复');
    }
  }
  if (cycleIds(definition.deliveries).length) add('deliveries', '交付依赖不能形成循环');
  return issues;
}
