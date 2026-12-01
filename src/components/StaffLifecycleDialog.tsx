import { useEffect, useState, type ReactNode } from 'react';
import { CloudError, cloudApi } from '../lib/cloud';
import { Modal } from './Modal';

type Person = { id: string; name: string; role: string; trade?: string };
type Preview = {
  stamp: string;
  status: 'active' | 'suspended' | 'departed';
  linked: Person[];
  candidates: Person[];
  projects: { id: string; name: string }[];
  tasks: { id: string; name: string; projectId: string }[];
  duty: { inRotation: boolean; nextDate?: string; weekly: number; exceptions: string[] };
  rules: { id: string; text: string }[];
};
type Mode = 'suspend' | 'depart' | 'restore' | 'delete' | 'link-person';
const titles = {
  suspend: '停用员工账号',
  depart: '确认员工离职',
  restore: '恢复员工账号',
  delete: '删除账号',
  'link-person': '关联人员档案',
};

function Impact({ label, summary, items }: { label: string; summary: string; items: ReactNode[] }) {
  return items.length ? (
    <details>
      <summary>
        <span>{label}</span>
        <strong>{summary}</strong>
      </summary>
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </details>
  ) : (
    <div>
      <span>{label}</span>
      <strong>{summary}</strong>
    </div>
  );
}

export function StaffLifecycleDialog({
  url,
  name,
  mode,
  onClose,
  onSaved,
}: {
  url: string;
  name: string;
  mode: Mode;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [departure, setDeparture] = useState(mode === 'depart');
  const [selected, setSelected] = useState<string[]>([]);
  const [version, reload] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    void cloudApi<Preview>(url + '/lifecycle').then(
      (result) => {
        if (current) setPreview(result);
      },
      (err: Error) => {
        if (current) setError(err.message);
      },
    );
    return () => {
      current = false;
    };
  }, [url, version]);
  const linking = mode === 'link-person';
  const restoring = mode === 'restore';
  const title = (departure ? '确认员工离职' : titles[mode]) + ' · ' + name;
  const available =
    preview &&
    (!linking || selected.length) &&
    (!restoring || preview.status !== 'active') &&
    (mode === 'delete' || linking || restoring || preview.status !== 'departed');
  async function save() {
    if (!preview || !available || busy) return;
    setError('');
    setBusy(true);
    try {
      const stamp = preview.stamp;
      if (linking) await cloudApi(url + '/person-links', 'PUT', { stamp, people: selected });
      else if (mode === 'delete') await cloudApi(url, 'DELETE', { stamp });
      else
        await cloudApi(url, 'PATCH', {
          stamp,
          active: restoring,
          ...(departure && { reason: 'departure' }),
        });
      window.dispatchEvent(new Event('chunmo-studio-daily-changed'));
      await onSaved(
        linking
          ? '人员档案已关联'
          : restoring
            ? '账号已恢复'
            : departure
              ? '已办理离职'
              : mode === 'delete'
                ? '账号已删除'
                : '账号已停用',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法保存，请重试');
      if (err instanceof CloudError && err.status === 409) {
        setPreview(undefined);
        setSelected([]);
        reload((n) => n + 1);
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={title}
      animateClose
      onClose={() => !busy && onClose()}
      blocking
      protect={linking ? 'draft' : 'managed'}
      className="directory-lifecycle"
    >
      <div className="modal-body">
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {!preview && error && (
          <button
            onClick={() => {
              setError('');
              reload((n) => n + 1);
            }}
          >
            重新读取
          </button>
        )}
        {!preview && !error && <p role="status">正在核对关联事项…</p>}
        {preview &&
          (linking ? (
            <>
              <p>请核对姓名、岗位和档案编号。同名档案逐一确认。</p>
              <p>
                已关联：
                {preview.linked.map((p) => p.name + '（' + p.role + '）').join('、') || '暂无'}
              </p>
              <fieldset>
                <legend>未关联的人员档案</legend>
                {preview.candidates.length === 0 && <p>暂无可选档案</p>}
                {preview.candidates.map((p) => (
                  <label className="check" key={p.id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(p.id)}
                      disabled={busy}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, p.id]
                            : selected.filter((id) => id !== p.id),
                        )
                      }
                    />
                    <span>
                      {[p.name, p.role, p.trade].filter(Boolean).join(' · ')}
                      <small>{p.id}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
            </>
          ) : restoring ? (
            <p>
              {preview.status === 'departed'
                ? '恢复后需要重新登录，并重新设置微信绑定和已撤销的业务权限。此前取消的工作安排需重新分配。'
                : preview.status === 'suspended'
                  ? '恢复后需要重新登录。此前取消的值日和每日必做等安排需重新分配。'
                  : '此账号已启用。'}
            </p>
          ) : (
            <>
              {mode === 'suspend' && (
                <label>
                  处理方式
                  <select
                    value={departure ? 'depart' : 'suspend'}
                    disabled={busy || preview.status === 'departed'}
                    onChange={(e) => setDeparture(e.target.value === 'depart')}
                  >
                    {preview.status === 'active' && <option value="suspend">暂时停用</option>}
                    {preview.status !== 'active' && <option value="suspend">保持停用</option>}
                    <option value="depart">员工离职</option>
                  </select>
                </label>
              )}
              <div className="directory-impact">
                <Impact
                  label="参与中的工地"
                  summary={preview.projects.length + ' 个'}
                  items={preview.projects.map((p) => p.name)}
                />
                <Impact
                  label="未完成任务"
                  summary={preview.tasks.length + ' 项'}
                  items={preview.tasks.map((t) =>
                    [preview.projects.find((p) => p.id === t.projectId)?.name, t.name]
                      .filter(Boolean)
                      .join(' / '),
                  )}
                />
                <Impact
                  label="卫生值日"
                  summary={
                    preview.duty.inRotation || preview.duty.weekly || preview.duty.exceptions.length
                      ? '自动调整'
                      : '暂无安排'
                  }
                  items={[
                    ...(preview.duty.inRotation
                      ? [
                          preview.duty.nextDate
                            ? '近期轮值 ' + preview.duty.nextDate
                            : '已加入轮值名单',
                        ]
                      : []),
                    ...(preview.duty.weekly ? ['每周固定安排 ' + preview.duty.weekly + ' 天'] : []),
                    ...preview.duty.exceptions,
                  ]}
                />
                <Impact
                  label="每日必做"
                  summary={preview.rules.length + ' 项'}
                  items={preview.rules.map((r) => r.text)}
                />
              </div>
              <p className="confirm-message">
                确认后该员工的登录会话立即失效，后续轮值和每日安排会同步调整。工地及未完成任务保留关联并提示重新分配，历史记录保留。
              </p>
              {preview.linked.length === 0 && (
                <p className="directory-muted">
                  此账号尚未关联人员档案。无法按姓名核对旧工地和任务。
                </p>
              )}
            </>
          ))}
      </div>
      <footer className="modal-foot">
        <button disabled={busy} onClick={onClose}>
          取消
        </button>
        <button
          disabled={busy || !available}
          className={mode === 'delete' ? 'danger' : 'primary'}
          aria-busy={busy}
          onClick={() => void save()}
        >
          {busy
            ? '正在处理…'
            : departure
              ? '确认离职'
              : mode === 'delete'
                ? '确认操作'
                : linking
                  ? '确认关联'
                  : restoring
                    ? '确认恢复'
                    : '确认停用'}
        </button>
      </footer>
    </Modal>
  );
}
