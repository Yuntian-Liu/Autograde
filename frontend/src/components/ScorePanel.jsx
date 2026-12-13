import { useEffect, useRef, useState } from "react";
import { App as AntApp } from "antd";
import { scoreModeLabel } from "../meta";

function displayScore(value) {
  return Number(value || 0).toFixed(2);
}

function displayMax(value) {
  return String(Number(value || 0));
}

export default function ScorePanel({ value, maxScore, mode = "partial", onChange }) {
  const { message } = AntApp.useApp();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(displayScore(value));
  const inputRef = useRef(null);
  const scoreMode = mode === "binary" ? "binary" : "partial";
  const stepValues = [];
  if (scoreMode === "partial") {
    for (let score = 0.5; score < maxScore; score += 0.5) {
      stepValues.push(Number(score.toFixed(2)));
    }
  }

  useEffect(() => {
    if (!editing) setDraft(displayScore(value));
  }, [value, editing]);

  function apply(next) {
    onChange(Number(Number(next).toFixed(2)));
    setEditing(false);
  }

  function startEdit() {
    setDraft(displayScore(value));
    setEditing(true);
    setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
  }

  function commit() {
    const raw = draft.trim();
    const parsed = Number(raw);
    if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(raw) || !Number.isFinite(parsed) || parsed < 0 || parsed > maxScore) {
      message.error(`请输入 0 到 ${displayMax(maxScore)} 之间的分数，最多两位小数`);
      setDraft(displayScore(value));
      setEditing(false);
      return;
    }
    apply(parsed);
  }

  return (
    <section className="score-panel" aria-label="本题给分">
      <div className="score-panel-head">
        <span>本题得分</span>
        <span className="score-mode-label">{scoreModeLabel(scoreMode)}</span>
      </div>
      <div className="score-panel-body">
      <div className="score-current">
        {editing ? (
          <input
            ref={inputRef}
            className="score-current-input"
            value={draft}
            inputMode="decimal"
            aria-label="手动输入本题得分"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                commit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setDraft(displayScore(value));
                setEditing(false);
              }
            }}
          />
        ) : (
          <button type="button" className="score-current-value" onClick={startEdit} title="点击输入分数">
            {displayScore(value)}
          </button>
        )}
        <span className="score-current-max">/ {displayMax(maxScore)}</span>
      </div>
      <div className={`score-endpoints${stepValues.length === 0 ? " centered" : ""}`}>
        <button
          type="button"
          className={`score-endpoint zero${Number(value) === 0 ? " selected" : ""}`}
          onClick={() => apply(0)}
          aria-pressed={Number(value) === 0}
        >
          0 分
        </button>
        <button
          type="button"
          className={`score-endpoint full${Number(value) === Number(maxScore) ? " selected" : ""}`}
          onClick={() => apply(maxScore)}
          aria-pressed={Number(value) === Number(maxScore)}
        >
          满分
        </button>
      </div>
      {stepValues.length > 0 && (
        <div className="score-step-grid">
          {stepValues.map((step) => (
            <button
              type="button"
              key={step}
              className={`score-step${Number(value) === step ? " selected" : ""}`}
              onClick={() => apply(step)}
              aria-pressed={Number(value) === step}
            >
              {step}
            </button>
          ))}
        </div>
      )}
      </div>
    </section>
  );
}
