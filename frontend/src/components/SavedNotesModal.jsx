import { useEffect, useState } from "react";
import { Modal } from "antd";
import { apiGet } from "../api";
import { clientLog } from "../utils/clientLog";
import { fmtTime } from "../meta";

export default function SavedNotesModal({ question, studentId, currentText, open, onClose, onApply }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pendingReplace, setPendingReplace] = useState(null);

  useEffect(() => {
    if (!open || !question) return;
    setItems([]);
    setError("");
    setPendingReplace(null);
    setLoading(true);
    apiGet(`/questions/${question.id}/saved-notes?exclude_student_id=${studentId || 0}`)
      .then((data) => {
        setItems(data.items || []);
        clientLog.operation("saved_notes", "loaded", { question: question.id, count: data.total || 0 });
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [open, question, studentId]);

  if (!question) return null;

  function apply(item) {
    if (currentText.trim() && currentText.trim() !== item.content.trim()) {
      setPendingReplace(item);
      return;
    }
    clientLog.operation("saved_note_apply", "success", { question: question.id });
    onApply(item.content);
  }

  return (
    <Modal
      centered
      open={open}
      onCancel={onClose}
      title={`已填解析 · ${question.section} · 第 ${question.seq} 题`}
      width={760}
      zIndex={1010}
      destroyOnHidden
      footer={null}
    >
      {loading && <div className="saved-notes-state">正在加载</div>}
      {error && <div className="saved-notes-state error">{error}</div>}
      {!loading && !error && items.length === 0 && (
        <div className="saved-notes-state">这道题还没有可复用的解析</div>
      )}
      <div className="saved-notes-list">
        {items.map((item, index) => (
          <article className="saved-note-card" key={`${item.latest_at}-${index}`}>
            <div className="saved-note-content">{item.content}</div>
            <div className="saved-note-meta">
              <span>{item.sources.map((source) => source.name).join("、")}</span>
              {item.latest_at && <span>{fmtTime(item.latest_at)}</span>}
              <button type="button" className="btn primary sm" onClick={() => apply(item)}>应用</button>
            </div>
          </article>
        ))}
      </div>
      {pendingReplace && (
        <div className="saved-note-replace">
          <span>当前编辑框已有内容，应用后将覆盖。</span>
          <div className="modal-actions">
            <button type="button" className="btn sm" onClick={() => setPendingReplace(null)}>取消</button>
            <button
              type="button"
              className="btn primary sm"
              onClick={() => {
                clientLog.operation("saved_note_apply", "replace", { question: question.id });
                onApply(pendingReplace.content);
              }}
            >
              确认覆盖
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
