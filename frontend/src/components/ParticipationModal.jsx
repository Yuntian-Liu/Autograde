import { useEffect, useState } from "react";
import { App as AntApp, Modal, Select } from "antd";
import { apiPost, apiPut } from "../api";
import { clientLog } from "../utils/clientLog";

function AssignmentRows({ items, conflicts = false }) {
  return (
    <div className="participation-list">
      {items.map((assignment) => (
        <div className={`participation-row${conflicts ? " conflict" : ""}`} key={assignment.id}>
          <strong>{assignment.unit_label}</strong>
          <span>
            第 {assignment.lesson_no} 次课
            {assignment.class_time ? ` · ${assignment.class_time}` : ""}
          </span>
          {conflicts && <b>{assignment.reasons.join("、")}</b>}
        </div>
      ))}
    </div>
  );
}

export default function ParticipationModal({ student, assignments, onClose, onSaved }) {
  const { message } = AntApp.useApp();
  const [first, setFirst] = useState(1);
  const [last, setLast] = useState(0);
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const open = student !== null;

  useEffect(() => {
    if (!student) return;
    setFirst(student.first_lesson_no || 1);
    setLast(student.last_lesson_no || 0);
    setPreview(null);
  }, [student]);

  const sorted = [...assignments].sort((a, b) => a.lesson_no - b.lesson_no || a.id - b.id);
  const nextLessonNo = Math.max(0, ...sorted.map((a) => a.lesson_no)) + 1;
  const firstOptions = [
    ...sorted.map((a) => ({ value: a.lesson_no, label: `第 ${a.lesson_no} 次课 · ${a.unit_label}` })),
    ...(!sorted.some((a) => a.lesson_no === nextLessonNo)
      ? [{ value: nextLessonNo, label: `第 ${nextLessonNo} 次课（下一批，尚未创建）` }]
      : []),
  ];
  const lastOptions = [
    { value: 0, label: "仍在读" },
    ...firstOptions.filter((option) => option.value >= first),
  ];

  function payload() {
    return { first_lesson_no: Number(first), last_lesson_no: last ? Number(last) : null };
  }

  function changeFirst(value) {
    setFirst(value);
    if (last && value > last) setLast(0);
    setPreview(null);
  }

  async function loadPreview(silent = false) {
    setLoading(true);
    try {
      const result = await apiPost(`/students/${student.id}/participation/preview`, payload());
      setPreview(result);
      clientLog.operation("student_participation_preview", "success", {
        student: student.id,
        first: result.proposed.first_lesson_no,
        last: result.proposed.last_lesson_no,
        exempt: result.exempt_assignments.length,
        restored: result.restore_assignments.length,
        conflicts: result.conflicts.length,
        defaultFeedback: result.cleared_feedback,
      });
      return result;
    } catch (error) {
      clientLog.operation("student_participation_preview", "error", {
        student: student.id,
        first,
        last: last || null,
        error: error.message,
      });
      if (!silent) message.error(error.message);
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function save() {
    setSaving(true);
    try {
      const result = await apiPut(`/students/${student.id}/participation`, payload());
      clientLog.operation("student_participation", "success", {
        student: student.id,
        first: result.first_lesson_no,
        last: result.last_lesson_no,
        exempt: result.marked_exempt,
        restored: result.restored_pending,
        confirmations: result.cleared_confirmations,
        defaultFeedback: result.cleared_feedback,
      });
      message.success(
        `参与区间已保存：免批转换 ${result.marked_exempt} 份，恢复待批改 ${result.restored_pending} 份` +
          (result.cleared_feedback ? `，清理未交默认反馈 ${result.cleared_feedback} 份` : "")
      );
      onClose();
      onSaved();
    } catch (error) {
      clientLog.operation("student_participation", "error", {
        student: student.id,
        first,
        last: last || null,
        error: error.message,
      });
      message.error(error.message);
      await loadPreview(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      centered
      open={open}
      onCancel={() => { if (!saving) onClose(); }}
      closable={!saving}
      maskClosable={!saving}
      keyboard={!saving}
      title={student ? `${student.name} · 参与区间` : "参与区间"}
      width={560}
      destroyOnHidden
      footer={
        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={saving}>取消</button>
          <button className="btn" onClick={() => loadPreview()} disabled={loading || saving}>
            {loading ? "预览中…" : "预览变更"}
          </button>
          <button
            className="btn primary"
            onClick={save}
            disabled={!preview || preview.conflicts.length > 0 || loading || saving}
          >
            {saving ? "保存中…" : "保存参与区间"}
          </button>
        </div>
      }
    >
      {student && (
        <>
          <div className="participation-status">
            <span className={`tag-pill ${student.is_transferred ? "todo" : "ok"}`}>
              {student.is_transferred ? "已转出" : "在读"}
            </span>
            <span>当前从第 {student.first_lesson_no} 次课开始参与</span>
          </div>
          <div className="participation-fields">
            <label>
              <span>首次参与课次</span>
              <Select value={first} onChange={changeFirst} options={firstOptions} disabled={saving} />
            </label>
            <label>
              <span>最后参与课次</span>
              <Select
                value={last}
                onChange={(value) => { setLast(value); setPreview(null); }}
                options={lastOptions}
                disabled={saving}
              />
            </label>
          </div>
          {last > 0 && <div className="participation-transfer-note">保存后，该学生将归档为已转出；历史成绩和笔记不会删除。</div>}
          {preview && (
            <div className="participation-preview">
              {preview.conflicts.length > 0 && (
                <section>
                  <div className="participation-preview-title tone-bad">存在 {preview.conflicts.length} 个冲突课次，不能保存</div>
                  <AssignmentRows items={preview.conflicts} conflicts />
                </section>
              )}
              {preview.exempt_assignments.length > 0 && (
                <section>
                  <div className="participation-preview-title">区间外免批 · {preview.exempt_assignments.length} 个课次</div>
                  <AssignmentRows items={preview.exempt_assignments} />
                  <div className="participation-preview-summary">
                    将转换旧记录 {preview.marked_exempt} 份，清除登记确认 {preview.cleared_confirmations} 份
                    {preview.cleared_feedback > 0 ? `，清理未交默认反馈 ${preview.cleared_feedback} 份` : ""}
                  </div>
                </section>
              )}
              {preview.restore_assignments.length > 0 && (
                <section>
                  <div className="participation-preview-title">恢复参与 · {preview.restore_assignments.length} 个课次</div>
                  <AssignmentRows items={preview.restore_assignments} />
                </section>
              )}
              {!preview.conflicts.length && !preview.exempt_assignments.length && !preview.restore_assignments.length && (
                <div className="participation-preview-summary">当前边界没有需要转换的记录</div>
              )}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
