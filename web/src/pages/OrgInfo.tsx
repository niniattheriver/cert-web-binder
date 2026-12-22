/**
 * 기관 정보 (v1.5 Phase 1 — 설계서 §4 #14)
 * - 기관 설정(기관명·시스템 표시명 — app_setting) 편집.
 * - 기관 지표(org_metric, 연도(주기)마다 따로): 추가, 값 입력, soft delete.
 *   ?year=(또는 ?cycle=)의 주기, 없으면 현재 주기. 머리의 연도 고르기로 바꾼다 (cycle-scope-5).
 *   연도를 바꾼 뒤 늦게 온 응답은 지금 보이는 연도의 목록에 섞지 않는다 (R2-28).
 *   지표 미입력(값 없음)은 '입력값 없음' — 0이 아니다. 자동배점(Phase 3a)의 입력원.
 * - editor 이상 편집, viewer 는 열람 전용. 충돌(409) 시 최신 값으로 갱신 안내.
 *   삭제도 화면에 보인 값과 연도 그대로일 때만 하고, 아니면 지우지 않은 까닭을 말하고 목록을 새로 읽는다 (R3-10).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  createOrgMetric,
  deleteOrgMetric,
  fetchOrg,
  patchOrgMetric,
  patchOrgSettings,
  type MetricValueType,
  type OrgMetric,
  type OrgResponse,
} from '../api-phase1';
import { ApiError, ConflictError, type ActiveCycle } from '../api';
import { useAuth } from '../auth';
import CycleSelect, { MissingYearLinks } from '../components/CycleSelect';
import { scopeFromSearch, scopeQuery } from '../cycleScope';
import { errorMessage, fmtDate } from '../util';

const TYPE_LABEL: Record<MetricValueType, string> = {
  number: '숫자',
  integer: '정수',
  text: '텍스트',
};

/** 지표를 지우지 않은 까닭: 본 뒤 다른 연도로 옮겨졌거나 수정됨(409), 이미 지워짐(404). 그 밖의 오류는 null */
function deleteRefusal(m: OrgMetric, seen: ActiveCycle, e: unknown): string | null {
  if (e instanceof ConflictError) {
    const now = (e.server as { cycle?: ActiveCycle } | null)?.cycle;
    return now && now.id !== seen.id
      ? `지표 '${m.label}' 항목은 그사이 '${now.name}'의 지표로 옮겨져 삭제하지 않았습니다.`
      : `지표 '${m.label}' 항목은 그사이 다른 사용자가 수정해 삭제하지 않았습니다. 바뀐 값을 확인하세요.`;
  }
  return e instanceof ApiError && e.status === 404 ? `지표 '${m.label}' 항목은 이미 삭제되어 있습니다.` : null;
}

/** 지표 한 행 — 값 인라인 편집 (Enter/블러 저장) */
function MetricRow({
  metric,
  canEdit,
  onSaved,
  onError,
  onConflict,
  onDelete,
}: {
  metric: OrgMetric;
  canEdit: boolean;
  onSaved: (m: OrgMetric) => void;
  onError: (msg: string) => void;
  onConflict: () => void;
  onDelete: (m: OrgMetric) => void;
}) {
  const [draft, setDraft] = useState(metric.value ?? '');
  const [saving, setSaving] = useState(false);
  /** 진행 중인 저장(없으면 null). 값을 고치다 바로 [삭제]를 누르면 저장이 끝난 뒤 저장된 값과 버전으로 지운다 */
  const pendingSave = useRef<Promise<OrgMetric | null> | null>(null);

  // 서버본 갱신(저장/충돌 리로드) 시 드래프트 동기화
  useEffect(() => {
    setDraft(metric.value ?? '');
  }, [metric.value, metric.rowVersion]);

  const save = () => {
    const next = draft.trim();
    if (next === (metric.value ?? '')) return;
    setSaving(true);
    pendingSave.current = patchOrgMetric(metric.id, { rowVersion: metric.rowVersion, value: next === '' ? null : next })
      .then((m) => {
        onSaved(m);
        setDraft(m.value ?? ''); // 서버 정규화("5.0"→"5")가 무변경 멱등으로 끝나도 입력창을 영속값에 수렴
        return m;
      })
      .catch((e) => {
        if (e instanceof ConflictError) onConflict();
        else onError(errorMessage(e));
        setDraft(metric.value ?? '');
        return null;
      })
      .finally(() => {
        pendingSave.current = null;
        setSaving(false);
      });
  };

  return (
    <tr>
      <td>{metric.label}</td>
      <td className="mono dim">{metric.metricKey}</td>
      <td>
        {canEdit ? (
          <span className="metric-value-cell">
            <input
              className="metric-input"
              value={draft}
              placeholder="미입력"
              disabled={saving}
              inputMode={metric.valueType === 'text' ? 'text' : 'decimal'}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={save}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
              aria-label={`${metric.label} 값`}
            />
            {metric.unit && <span className="dim">{metric.unit}</span>}
          </span>
        ) : (
          <span>
            {metric.value ?? <span className="dim">미입력</span>}
            {metric.value != null && metric.unit ? ` ${metric.unit}` : ''}
          </span>
        )}
      </td>
      <td className="col-center dim">{TYPE_LABEL[metric.valueType]}</td>
      <td className="dim">
        {fmtDate(metric.updatedAt)}
        {metric.updatedByName ? `, ${metric.updatedByName}` : ''}
      </td>
      {canEdit && (
        <td className="col-center">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              if (pendingSave.current) void pendingSave.current.then((saved) => onDelete(saved ?? metric));
              else onDelete(metric);
            }}
            title="지표 삭제(기록은 보존됩니다)"
          >
            삭제
          </button>
        </td>
      )}
    </tr>
  );
}

export default function OrgInfo() {
  const { user } = useAuth();
  const canEdit = user?.role === 'editor' || user?.role === 'admin';
  const [searchParams] = useSearchParams();
  // 지표를 볼 연도 (?year=, ?cycle=): 연도 고르기로 바뀌면 다시 불러온다
  const scopeKey = scopeQuery(scopeFromSearch(searchParams.toString()));

  const [data, setData] = useState<OrgResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 기관 설정 폼
  const [orgName, setOrgName] = useState('');
  const [systemName, setSystemName] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  /** 두 칸에 마지막으로 채운 저장값. 다시 불러올 때 이 값에서 고친 칸은 덮지 않는다(G3-2) */
  const filled = useRef({ orgName: '', systemName: '' });

  // 지표 추가 폼
  const [addOpen, setAddOpen] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newKey, setNewKey] = useState('');
  const [newUnit, setNewUnit] = useState('');
  const [newType, setNewType] = useState<MetricValueType>('number');
  const [newValue, setNewValue] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  /** 목록 요청 순번: 연도를 바꾼 뒤 늦게 온 앞 연도의 응답을 버린다 */
  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    fetchOrg(scopeFromSearch(scopeKey))
      .then((r) => {
        if (loadSeq.current !== seq) return;
        setData(r);
        const before = filled.current;
        const next = { orgName: r.settings.orgName ?? '', systemName: r.settings.systemName ?? '' };
        filled.current = next;
        setOrgName((cur) => (cur === before.orgName ? next.orgName : cur));
        setSystemName((cur) => (cur === before.systemName ? next.systemName : cur));
      })
      .catch((e) => {
        if (loadSeq.current === seq) setError(errorMessage(e));
      })
      .finally(() => {
        if (loadSeq.current === seq) setLoading(false);
      });
  }, [scopeKey]);

  useEffect(load, [load]);

  /** 지표를 보여 주는 주기 (고른 연도, 없으면 현재 주기) */
  const metricCycle = data?.cycle ?? data?.activeCycle ?? null;
  /** 지금 화면에 보이는 지표의 주기 id (불러오는 중이면 null) */
  const shownCycleRef = useRef<number | null>(null);
  useEffect(() => {
    shownCycleRef.current = loading ? null : (metricCycle?.id ?? null);
  }, [loading, metricCycle?.id]);
  /** 지표 요청을 보낸 연도가 더는 화면에 없으면 그 연도의 이름 (결과를 지금 연도의 일로 다루지 않게), 아니면 null */
  const leftYear = (cycle: ActiveCycle | null): string | null =>
    cycle != null && shownCycleRef.current !== cycle.id ? cycle.name : null;

  const saveSettings = () => {
    if (!data) return;
    setSavingSettings(true);
    setNotice(null);
    patchOrgSettings({ orgName: orgName.trim(), systemName: systemName.trim() })
      .then((r) => {
        // 함수형 갱신 — 동시에 도착한 지표 저장 결과를 스테일 클로저로 덮어쓰지 않는다
        setData((d) => (d ? { ...d, settings: r.settings } : d));
        filled.current = { orgName: r.settings.orgName ?? '', systemName: r.settings.systemName ?? '' };
        setNotice('기관 설정을 저장했습니다. 위쪽 막대의 시스템 표시명은 새로고침 후 반영됩니다.');
      })
      .catch((e) => setNotice(errorMessage(e)))
      .finally(() => setSavingSettings(false));
  };

  const replaceMetric = (m: OrgMetric) => {
    setData((d) =>
      d ? { ...d, metrics: d.metrics.map((x) => (x.id === m.id ? m : x)) } : d,
    );
  };

  const noteError = (msg: string) => {
    const left = leftYear(metricCycle);
    setNotice(left ? `${left}: ${msg}` : msg);
  };

  const onConflict = () => {
    const left = leftYear(metricCycle);
    if (left) {
      setNotice(`${left}: 다른 사용자가 지표를 먼저 수정해 방금 넣은 값은 저장하지 않았습니다.`);
      return;
    }
    setNotice('다른 사용자가 먼저 수정했습니다. 최신 값으로 갱신했습니다.');
    load();
  };

  const removeMetric = (m: OrgMetric) => {
    if (!metricCycle) return; // 지표가 보이면 그 연도가 있다
    if (!window.confirm(`${metricCycle.name}의 지표 '${m.label}' 항목을 삭제할까요? (기록은 보존됩니다)`)) return;
    deleteOrgMetric(m.id, { rowVersion: m.rowVersion, cycleId: metricCycle.id })
      .then(() => {
        setNotice(null); // 앞서 거절됐던 안내
        setData((d) => (d ? { ...d, metrics: d.metrics.filter((x) => x.id !== m.id) } : d));
      })
      .catch((e) => {
        const refusal = deleteRefusal(m, metricCycle, e);
        noteError(refusal ?? errorMessage(e));
        if (refusal && !leftYear(metricCycle)) load();
      });
  };

  const addMetric = () => {
    setAddError(null);
    setAdding(true);
    const label = newLabel.trim();
    // 지금 보고 있는 연도의 주기에 만든다
    createOrgMetric(
      {
        metricKey: newKey.trim(),
        label,
        unit: newUnit.trim() === '' ? null : newUnit.trim(),
        valueType: newType,
        value: newValue.trim() === '' ? null : newValue.trim(),
      },
      metricCycle ? { cycle: metricCycle.id } : undefined,
    )
      .then((m) => {
        // 그사이 연도를 바꿨으면 지금 보이는 다른 연도의 목록에 넣지 않고 어느 연도에 넣었는지만 알린다
        const left = leftYear(metricCycle);
        if (left) setNotice(`${left}에 지표 '${m.label}' 항목을 추가했습니다.`);
        else setData((d) => (d ? { ...d, metrics: [...d.metrics, m] } : d));
        setAddOpen(false);
        setNewLabel('');
        setNewKey('');
        setNewUnit('');
        setNewType('number');
        setNewValue('');
      })
      .catch((e) => {
        const left = leftYear(metricCycle);
        if (left) setNotice(`${left}에 지표 '${label}' 항목을 추가하지 못했습니다. ${errorMessage(e)}`);
        else setAddError(errorMessage(e));
      })
      .finally(() => setAdding(false));
  };

  if (loading) return <div className="page-status">불러오는 중…</div>;

  if (error) {
    return (
      <div className="page">
        <div className="error-card">
          <p>{error}</p>
          <MissingYearLinks />
          <button type="button" className="btn" onClick={load}>
            다시 시도
          </button>
        </div>
      </div>
    );
  }

  if (!data) return null;

  // 저장된 값과 다를 때만 저장 버튼 활성 — 저장 성공 시 setData 가 settings 를 갱신해 자동 복귀
  const settingsDirty =
    orgName.trim() !== (data.settings.orgName ?? '') ||
    systemName.trim() !== (data.settings.systemName ?? '');

  return (
    <div className="page page-narrow">
      <div className="page-head">
        <h1>기관 정보</h1>
        {metricCycle && <span className="cycle-chip">주기: {metricCycle.name}</span>}
        <CycleSelect cycle={metricCycle} label="기관 지표 연도" />
      </div>
      {notice && <div className="notice-inline">{notice}</div>}

      <section className="org-section">
        <h2>기관 설정</h2>
        <div className="org-settings-grid">
          <label className="field">
            <span className="field-label">기관명</span>
            <input
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              disabled={!canEdit || savingSettings}
            />
          </label>
          <label className="field">
            <span className="field-label">시스템 표시명(위쪽 막대)</span>
            <input
              value={systemName}
              onChange={(e) => setSystemName(e.target.value)}
              disabled={!canEdit || savingSettings}
            />
          </label>
        </div>
        {canEdit && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={saveSettings}
            disabled={savingSettings || !settingsDirty || orgName.trim() === '' || systemName.trim() === ''}
            title={settingsDirty ? '' : '변경된 내용이 없습니다.'}
          >
            {savingSettings ? '저장 중…' : '설정 저장'}
          </button>
        )}
      </section>

      <section className="org-section">
        <div className="org-section-head">
          <h2>기관 지표</h2>
          <span className="head-note">
            전년도 검사 건수처럼 자동배점 문항이 점수를 계산할 때 쓰는 값입니다. 지표는 연도마다 따로
            입력하며, {metricCycle?.name ?? '이 연도'} 문항의 자동배점에만 쓰입니다.
          </span>
        </div>
        {data.metrics.length === 0 && !addOpen ? (
          <div className="empty-state">
            <p className="empty-title">등록된 지표가 없습니다.</p>
            {canEdit && <p>지표를 추가하면 자동배점 문항에 연결할 수 있습니다.</p>}
          </div>
        ) : (
          <div className="simple-table-wrap">
            <table className="simple-table">
              <thead>
                <tr>
                  <th>표시명</th>
                  <th>영문 코드</th>
                  <th>값</th>
                  <th className="col-center">형</th>
                  <th>수정</th>
                  {canEdit && <th className="col-center" aria-label="동작" />}
                </tr>
              </thead>
              <tbody>
                {data.metrics.map((m) => (
                  <MetricRow
                    key={m.id}
                    metric={m}
                    canEdit={canEdit}
                    onSaved={replaceMetric}
                    onError={noteError}
                    onConflict={onConflict}
                    onDelete={removeMetric}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {canEdit && !addOpen && (
          <button type="button" className="btn" onClick={() => setAddOpen(true)}>
            + 지표 추가
          </button>
        )}
        {canEdit && addOpen && (
          <div className="org-add-form">
            <div className="org-add-grid">
              <label className="field">
                <span className="field-label">표시명 *</span>
                <input
                  value={newLabel}
                  onChange={(e) => setNewLabel(e.target.value)}
                  placeholder="전년도 검사 건수"
                />
              </label>
              <label className="field">
                <span className="field-label">영문 코드 * (영어 소문자, 숫자, 밑줄)</span>
                <input
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  placeholder="annual_test_count"
                />
              </label>
              <label className="field">
                <span className="field-label">단위</span>
                <input value={newUnit} onChange={(e) => setNewUnit(e.target.value)} placeholder="건" />
              </label>
              <label className="field">
                <span className="field-label">형</span>
                <select
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as MetricValueType)}
                >
                  <option value="number">숫자</option>
                  <option value="integer">정수</option>
                  <option value="text">텍스트</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">초기값</span>
                <input
                  value={newValue}
                  onChange={(e) => setNewValue(e.target.value)}
                  placeholder="비워두면 '미입력'"
                />
              </label>
            </div>
            {addError && <div className="error-inline">{addError}</div>}
            <div className="org-add-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={addMetric}
                disabled={adding || newLabel.trim() === '' || newKey.trim() === ''}
              >
                {adding ? '추가 중…' : '추가'}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setAddOpen(false)}>
                취소
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
