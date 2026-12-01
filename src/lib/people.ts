import type { Data, Person, Personnel } from './model';
export const employmentLabels = {
  suspended: '已停用',
  departed: '已离职',
  deleted: '已删除',
};
export function selectablePerson(p: Person) {
  return p.active && !p.deleted && !p.employmentStatus && !p.hiddenFromSelectors && !p.identityLink;
}
export function availableStaffIds(data: Data, ids: string[] | undefined) {
  return ids?.filter((id) =>
    data.people?.some((person) => person.id === id && selectablePerson(person)),
  );
}

export function taskStaffIds(data: Data, task: Data['tasks'][number]) {
  return task.staffAssignment !== 'inherit' && task.staffIds !== undefined
    ? task.staffIds
    : (data.trades.find((g) => g.id === task.tradeId && g.projectId === task.projectId)?.staffIds ??
        []);
}
export function affectedStaff(data: Data, ids: string[]) {
  return (data.people ?? [])
    .filter((p) => ids.includes(p.id) && p.employmentStatus)
    .map((p) => p.name + '（' + employmentLabels[p.employmentStatus!] + '）');
}
export function assignedNames(
  data: Data,
  item: { staffIds?: string[]; personnel?: Personnel; manager?: string; owner?: string },
  role: '施工人员' | '项目经理' | '设计人员' | '监理',
) {
  const names = (data.people ?? [])
    .filter((p) => item.staffIds?.includes(p.id) && p.role === role)
    .map((p) => p.name + (p.employmentStatus ? `（${employmentLabels[p.employmentStatus]}）` : ''));
  const legacy =
    role === '施工人员'
      ? (item.personnel?.worker ?? item.owner)
      : role === '项目经理'
        ? (item.personnel?.manager ?? item.manager)
        : role === '设计人员'
          ? item.personnel?.designer
          : '';
  return [...new Set(names.length ? names : legacy ? [legacy] : [])].join('、');
}
