import { useEffect, useRef, useState } from "react";
import { App as AntApp, Input, Modal } from "antd";
import { modeLabel } from "../meta";
import { streamAI } from "../utils/aiStream";
import { clientLog } from "../utils/clientLog";
import AICallStatus from "./AICallStatus";
import SavedNotesModal from "./SavedNotesModal";
import ScorePanel from "./ScorePanel";

export default function QuestionEditor({ question, note, score = 0, maxScore = 0, studentId = null, open, onClose, onSave, onUncheck }) {
  const { message } = AntApp.useApp();
  const [text, setText] = useState("");
  const [errorDesc, setErrorDesc] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [scoreValue, setScoreValue] = useState(0);
  const [progress, setProgress] = useState(null);
  const [elapsed, setElapsed] = useState(0);
  const [savedNotesOpen, setSavedNotesOpen] = useState(false);
  const abortRef = useRef(null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (open) {
      setText(note || (question?.mode === "verbatim" ? question.explanation || "" : ""));
      setErrorDesc("");
      setEditing(false);
      setScoreValue(Number(score) || 0);
      setProgress(null);
      setElapsed(0);
      setSavedNotesOpen(false);
    }
    return () => {
      abortRef.current?.abort();
      clearInterval(timerRef.current);
    };
  }, [open, note, question, score]);

  if (!question) return null;
  const { mode } = question;
  const scoreChanged = Number(scoreValue) !== Number(score || 0);
  const canReuseNotes = mode !== "verbatim" || editing;

  function cancel() {
    abortRef.current?.abort();
    clearInterval(timerRef.current);
    onClose();
  }

  async function draft() {
    if (!errorDesc.trim()) return message.error("请先描述学生错点");
    const controller = new AbortController();
    abortRef.current = controller;
    setDrafting(true);
    setElapsed(0);
    setProgress({ stage: "preparing", recv_chars: 0 });
    const started = Date.now();
    timerRef.current = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    clientLog.operation("draft_explanation", "start", { question: question.id });
    try {
      const done = await streamAI("/api/ai/draft-explanation", {
        question_id: question.id,
        error_description: errorDesc,
      }, {
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === "stage") {
            setProgress((prev) => ({ ...prev, ...event, status: "running" }));
          } else if (event.type === "delta") {
            setProgress((prev) => ({ ...prev, stage: "receiving", recv_chars: event.recv_chars, status: "running" }));
          }
        },
      });
      setText(done.draft);
      clientLog.operation("draft_explanation", "success", { question: question.id });
    } catch (e) {
      if (e.name !== "AbortError") {
        setProgress((prev) => ({ ...prev, status: "error", error: e.message }));
        clientLog.operation("draft_explanation", "error", { question: question.id, error: e.message });
        message.error(e.message);
      }
    } finally {
      clearInterval(timerRef.current);
      setDrafting(false);
    }
  }

  return (
    <>
      <Modal
        centered
        open={open}
        onCancel={cancel}
        title={`${question.section} · 第 ${question.seq} 题 · ${modeLabel(mode)}`}
        width={760}
        className="question-editor-modal"
        destroyOnHidden
        footer={
          <div className="question-editor-actions">
            <button className="btn" onClick={onUncheck}>取消勾选</button>
            <div className="modal-actions">
              {mode !== "verbatim" && (
                <button className="btn primary" onClick={() => onSave(text, scoreValue)}>定稿</button>
              )}
              {mode === "verbatim" && !editing && (
                <>
                  <button className="btn" onClick={() => setEditing(true)}>修改解析</button>
                  <button
                    className="btn primary"
                    onClick={scoreChanged ? () => onSave(note || question.explanation || "", scoreValue) : cancel}
                  >
                    {scoreChanged ? "保存" : "关闭"}
                  </button>
                </>
              )}
              {mode === "verbatim" && editing && (
                <>
                  <button
                    className="btn"
                    onClick={() => {
                      setText(note || question.explanation || "");
                      setEditing(false);
                    }}
                  >
                    取消修改
                  </button>
                  <button className="btn primary" onClick={() => onSave(text.trim(), scoreValue)}>保存解析</button>
                </>
              )}
            </div>
          </div>
        }
      >
        <div className="question-top-info">
          {question.stem && <div className="qinfo-line question-top-stem">题干：{question.stem}</div>}
          {question.options?.length > 0 && (
            <ul className="question-top-options">
              {question.options.map((option, index) => <li key={index}>{option}</li>)}
            </ul>
          )}
          <div className="qinfo-line question-top-answer">答案：{question.standard_answer}</div>
        </div>

        <div className="question-workspace-grid">
          <section className="question-explanation-panel">
            <div className="question-panel-head">
              <span>解析</span>
              {canReuseNotes && (
                <button type="button" className="btn sm" onClick={() => setSavedNotesOpen(true)}>
                  选择已填解析
                </button>
              )}
            </div>
            {mode === "ai_expand" && (
              <div className="question-draft-tools">
                <Input
                  className="grow"
                  value={errorDesc}
                  onChange={(e) => setErrorDesc(e.target.value)}
                  placeholder="描述学生错点，如「I go to park 漏冠词」"
                />
                <button className="btn" onClick={draft} disabled={drafting}>
                  {drafting ? "起草中…" : "AI 起草"}
                </button>
              </div>
            )}
            {(drafting || progress?.status === "error") && (
              <AICallStatus progress={progress} elapsed={elapsed} compact />
            )}
            {mode === "verbatim" && !editing && (
              <p className="frozen-text">{note || question.explanation || "（本题无冻结解析）"}</p>
            )}
            {mode === "verbatim" && editing && (
              <Input.TextArea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={6}
                placeholder="修改本题解析（仅影响当前学生的反馈）"
              />
            )}
            {mode === "manual" && (
              <Input.TextArea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={6}
                placeholder="填写本题的个性化点评内容"
              />
            )}
            {mode === "ai_expand" && (
              <Input.TextArea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={6}
                placeholder="AI 起草结果会填入这里，可手动修改后定稿"
              />
            )}
          </section>
          <ScorePanel
            value={scoreValue}
            maxScore={maxScore}
            mode={question.score_mode || "partial"}
            onChange={setScoreValue}
          />
        </div>
      </Modal>
      <SavedNotesModal
        question={question}
        studentId={studentId}
        currentText={text}
        open={savedNotesOpen}
        onClose={() => setSavedNotesOpen(false)}
        onApply={(content) => {
          setText(content);
          setSavedNotesOpen(false);
        }}
      />
    </>
  );
}
