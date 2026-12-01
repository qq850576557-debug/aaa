import { selectablePerson, employmentLabels } from '../lib/people';
import type { Data } from '../lib/model';
export function StaffPicker({
  data,
  value,
  onChange,
  workersOnly = false,
}: {
  data: Data;
  value: string[];
  onChange: (ids: string[]) => void;
  workersOnly?: boolean;
}) {
  return (
    <fieldset className={`staff-picker span2 ${workersOnly ? 'workers-only' : ''}`}>
      <legend>{workersOnly ? '施工人员' : '选择已登记人员'}</legend>
      {(['施工人员', '项目经理', '设计人员', '监理'] as const)
        .filter((role) => !workersOnly || role === '施工人员')
        .map((role) => {
          const selected = value.filter((id) =>
            data.people?.some((p) => p.id === id && p.role === role),
          );
          const inactive = (data.people ?? []).filter((p) => selected.includes(p.id) && !selectablePerson(p));
          const available = selected.find((id) => !inactive.some((p) => p.id === id));
          return (
            <label key={role}>
              {role}
              <select
                aria-label={`选择${role}`}
                value={available ?? ''}
                onChange={(e) =>
                  onChange([
                    ...value.filter((id) => !selected.includes(id)),
                    ...(e.target.value ? [e.target.value] : []),
                  ])
                }
              >
                <option value="">未分配</option>
                {data.people
                  ?.filter(
                    (p) => p.role === role && selectablePerson(p),
                  )
                  .map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
              </select>
              {inactive.map((p) => (
                <small key={p.id}>
                  {p.name} · {p.employmentStatus ? employmentLabels[p.employmentStatus] : p.deleted ? '已删除' : '不可参与分配'} · 待重新分配
                  <button type="button" className="text-btn" onClick={() => onChange(value.filter((id) => id !== p.id))}>
                    解除分配
                  </button>
                </small>
              ))}
            </label>
          );
        })}
      <div className="span2 worker-multiple">
        <span>施工人员多选</span>
        {data.people
          ?.filter(
            (p) => p.role === '施工人员' && selectablePerson(p),
          )
          .map((p) => (
            <label key={p.id} className="check">
              <input
                type="checkbox"
                aria-label={`分配施工人员${p.name}`}
                checked={value.includes(p.id)}
                onChange={(e) =>
                  onChange(e.target.checked ? [...value, p.id] : value.filter((id) => id !== p.id))
                }
              />
              {p.name}
            </label>
          ))}
      </div>
      <small>档案新增与资料维护请到左侧「人员管理」。</small>
    </fieldset>
  );
}
