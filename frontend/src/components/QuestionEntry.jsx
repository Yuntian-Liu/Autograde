import { useEffect, useRef, useState } from "react";
import { App as AntApp, AutoComplete, Input, InputNumber, Modal, Select } from "antd";
import { apiPost, clearToken, getToken, UNAUTHORIZED_EVENT } from "../api";
import { MODE_LABELS, SCORE_MODE_LABELS } from "../meta";
import { trackedFetch } from "../utils/trackedFetch";
import { clientLog } from "../utils/clientLog";
import AICallStatus from "./AICallStatus";

const MODE_OPTIONS = Object.entries(MODE_LABELS).map(([value, label]) => ({ value, label }));
const SCORE_MODE_OPTIONS = Object.entries(SCORE_MODE_LABELS).map(([value, label]) => ({ value, label }));

function emptyRow(section, weight = 5) {
  return {
    section,
    seq: null, // 交给后端按板块顺延
    stem: "",
    optionsText: "", // 一行一个选项，提交时转数组
    standard_answer: "",
    explanation: "",
    mode: "verbatim",
    score_weight: weight,
    score_mode: "partial",
  };
}

export function optionsFromText(text) {
  return (text || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function invalidQuestionSeq(seq) {
  if (seq === null || seq === undefined || seq === "") return false;
  if (typeof seq === "number") return !Number.isInteger(seq) || seq < 1;
  return !(typeof seq === "string" && /^[1-9]\d*$/.test(seq.trim()));
}

// 按板块分组（保持首次出现顺序），返回 [{ section, indices }]
export function groupRows(rows) {
  const groups = [];
  const byName = new Map();
  rows.forEach((row, idx) => {
    let g = byName.get(row.section);
    if (!g) {
      g = { section: row.section, indices: [] };
      byName.set(row.section, g);
      groups.push(g);
    }
    g.indices.push(idx);
  });
  return groups;
}

// 板块整组上移/下移：把该板块的所有行搬到相邻板块之前/之后（编辑模式排序用）
function moveGroup(rows, section, dir) {
  const groups = groupRows(rows);
  const gi = groups.findIndex((g) => g.section === section);
  const ti = gi + dir;
  if (ti < 0 || ti >= groups.length) return rows;
  const ordered = [...groups];
  [ordered[gi], ordered[ti]] = [ordered[ti], ordered[gi]];
  return ordered.flatMap((g) => g.indices.map((i) => rows[i]));
}

// 验收区：一个板块一张卡片，卡片头可编辑板块名 + 整组统一分值；movable 时带上移/下移（板块排序）
export function SectionsEditor({ rows, setRows, sections, movable = false, enhancedLayout = true }) {
  const { message } = AntApp.useApp();
  const editorRef = useRef(null);
  const sectionOptions = sections.map((s) => ({ value: s }));
  const groups = groupRows(rows);

  function jumpToSection(index) {
    editorRef.current
      ?.querySelector(`[data-section-card="${index}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
    clientLog.operation("question_section_nav", "click", { section: index + 1 });
  }

  // 统一补「解析：」前缀：不以「解析」开头的非空解析补前缀；已有/空的不动
  function fillExplanationPrefix() {
    let count = 0;
    const next = rows.map((r) => {
      const text = (r.explanation || "").trim();
      if (!text || text.startsWith("解析")) return r;
      count += 1;
      return { ...r, explanation: `解析：${text}` };
    });
    if (count === 0) return message.success("解析前缀齐全，无需补齐");
    setRows(next);
    message.success(`已为 ${count} 题补上「解析：」前缀`);
  }

  // 「解析：」独立成行：前缀单独一行、内容换行跟下；已分行/无前缀/空前缀不动（幂等）
  function splitExplanationPrefix() {
    let count = 0;
    const next = rows.map((r) => {
      const text = r.explanation || "";
      const m = /^解析[:：][ \t]*/.exec(text);
      if (!m) return r;
      const rest = text.slice(m[0].length);
      if (!rest.trim() || rest.startsWith("\n")) return r;
      count += 1;
      return { ...r, explanation: `解析：\n${rest}` };
    });
    if (count === 0) return message.success("解析前缀已全部独立成行");
    setRows(next);
    message.success(`已将 ${count} 题的「解析：」独立成行`);
  }

  function patchRow(idx, field, value) {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, [field]: value } : r)));
  }

  function patchGroup(indices, patch) {
    const inGroup = new Set(indices);
    setRows((prev) => prev.map((r, i) => (inGroup.has(i) ? { ...r, ...patch } : r)));
  }

  function removeGroup(indices) {
    const inGroup = new Set(indices);
    setRows((prev) => prev.filter((_, i) => !inGroup.has(i)));
  }

  function addRowTo(group) {
    const first = rows[group.indices[0]];
    setRows((prev) => [...prev, {
      ...emptyRow(group.section, first?.score_weight ?? 5),
      score_mode: first?.score_mode || "partial",
    }]);
  }

  function applyScoreModeToAll(value) {
    setRows((prev) => prev.map((row) => ({ ...row, score_mode: value })));
    message.success(`整批已设为${SCORE_MODE_LABELS[value]}`);
    clientLog.operation("question_score_mode_batch", "apply", { scope: "all", count: rows.length, scoreMode: value });
  }

  return (
    <div className={`sections-editor ${enhancedLayout ? "sections-editor-enhanced" : "sections-editor-legacy"}`} ref={editorRef}>
      <div className="editor-toolbar">
        <Select
          value={null}
          placeholder="整批给分方式"
          onChange={applyScoreModeToAll}
          options={SCORE_MODE_OPTIONS}
          style={{ width: 150 }}
        />
        <button type="button" className="btn" onClick={fillExplanationPrefix}>
          统一补「解析：」前缀
        </button>
        <button type="button" className="btn" onClick={splitExplanationPrefix}>
          「解析：」独立成行
        </button>
      </div>
      {enhancedLayout && (
        <nav className="section-jump-nav" aria-label="板块目录">
          {groups.map((group, index) => (
            <button
              type="button"
              className="section-jump-item"
              key={group.indices[0]}
              title={group.section || "未命名板块"}
              onClick={() => jumpToSection(index)}
            >
              <span className="section-jump-index">{String(index + 1).padStart(2, "0")}</span>
              <span className="section-jump-name">{group.section || "未命名板块"}</span>
              <span className="section-jump-count">{group.indices.length} 题</span>
            </button>
          ))}
        </nav>
      )}
      {groups.map((g, gi) => {
        const first = rows[g.indices[0]];
        const totalWeight = Math.round(
          g.indices.reduce((sum, idx) => sum + Number(rows[idx].score_weight || 0), 0) * 100
        ) / 100;
        const groupScoreMode = g.indices.every(
          (idx) => (rows[idx].score_mode || "partial") === (first?.score_mode || "partial")
        ) ? first?.score_mode || "partial" : undefined;
        const missingSec = !g.section.trim(); // 缺板块名：实时红标，不等提交才发现
        // key 用首行索引而非板块名：板块名一改就 remount 会导致输入框每敲一个字丢焦点
        return (
          <div
            className={`sec-card${missingSec ? " sec-card-err" : ""}`}
            data-section-card={gi}
            key={g.indices[0]}
          >
            <div className="sec-card-head">
              <div className="sec-card-title">
                <span className="sec-index">板块 {String(gi + 1).padStart(2, "0")}</span>
                <AutoComplete
                  className="grow sec-name-input"
                  status={missingSec ? "error" : ""}
                  value={g.section}
                  options={sectionOptions}
                  onChange={(v) => patchGroup(g.indices, { section: v })}
                  placeholder="板块名，如 Task 1 · Vocabulary"
                />
                <span className="sec-summary">{g.indices.length} 题 · 共 {totalWeight} 分</span>
                {missingSec && <span className="sec-err-tag">缺板块名</span>}
              </div>
              <div className="sec-card-tools">
                {movable && (
                  <span className="sec-move">
                    <button
                      type="button"
                      className="btn"
                      title="上移板块"
                      disabled={gi === 0}
                      onClick={() => setRows(moveGroup(rows, g.section, -1))}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn"
                      title="下移板块"
                      disabled={gi === groups.length - 1}
                      onClick={() => setRows(moveGroup(rows, g.section, 1))}
                    >
                      ↓
                    </button>
                  </span>
                )}
                <Select
                  value={groupScoreMode}
                  placeholder="统一给分"
                  onChange={(value) => {
                    patchGroup(g.indices, { score_mode: value });
                    clientLog.operation("question_score_mode_batch", "apply", {
                      scope: "section", section: gi + 1, count: g.indices.length, scoreMode: value,
                    });
                  }}
                  options={SCORE_MODE_OPTIONS}
                  style={{ width: 130 }}
                />
                <InputNumber
                  min={0.5}
                  step={0.5}
                  value={first?.score_weight}
                  onChange={(v) => patchGroup(g.indices, { score_weight: v })}
                  addonBefore="统一分值"
                />
                <button type="button" className="btn" onClick={() => addRowTo(g)}>
                  + 加题
                </button>
                <button type="button" className="btn" onClick={() => removeGroup(g.indices)}>
                  删板块
                </button>
              </div>
            </div>
            <div className="sec-card-body">
            {g.indices.map((idx) => {
              const r = rows[idx];
              const seqInvalid = invalidQuestionSeq(r.seq);
              return (
                <div className={`qrow${seqInvalid ? " qrow-err" : ""}`} data-question-row={idx} key={idx}>
                  <div className="qrow-head">
                    <InputNumber
                      min={1}
                      value={r.seq}
                      status={seqInvalid ? "error" : ""}
                      aria-label={`第 ${idx + 1} 题题号`}
                      onChange={(v) => patchRow(idx, "seq", v)}
                      placeholder="题号"
                    />
                    {seqInvalid && <span className="sec-err-tag">题号无效</span>}
                    <Select
                      value={r.mode}
                      onChange={(v) => patchRow(idx, "mode", v)}
                      options={MODE_OPTIONS}
                      style={{ width: 110 }}
                    />
                    <Select
                      value={r.score_mode || "partial"}
                      onChange={(v) => patchRow(idx, "score_mode", v)}
                      options={SCORE_MODE_OPTIONS}
                      style={{ width: 110 }}
                      aria-label={`第 ${idx + 1} 题给分方式`}
                    />
                    <button
                      className="btn qrow-del"
                      onClick={() => setRows((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      删行
                    </button>
                  </div>
                  <Input
                    value={r.stem}
                    onChange={(e) => patchRow(idx, "stem", e.target.value)}
                    placeholder="题干（可空）"
                  />
                  <Input.TextArea
                    value={r.optionsText}
                    onChange={(e) => patchRow(idx, "optionsText", e.target.value)}
                    placeholder={"选项（可空，一行一个）\nA. forest\nB. river"}
                    autoSize={{ minRows: 1, maxRows: 6 }}
                  />
                  <Input
                    value={r.standard_answer}
                    onChange={(e) => patchRow(idx, "standard_answer", e.target.value)}
                    placeholder="标准答案"
                    status={r.standard_answer.trim() ? "" : "error"}
                  />
                  <Input.TextArea
                    value={r.explanation}
                    onChange={(e) => patchRow(idx, "explanation", e.target.value)}
                    placeholder="解析原文（可空，保留换行）"
                    autoSize={{ minRows: 1, maxRows: 6 }}
                  />
                </div>
              );
            })}
            </div>
          </div>
        );
      })}
      <button className="btn" onClick={() => setRows((prev) => [...prev, emptyRow("")])}>
        + 添加板块
      </button>
    </div>
  );
}

async function freezeQuestions(assignmentId, rows) {
  const payload = rows.map((r) => ({
    section: r.section,
    seq: r.seq ?? undefined,
    mode: r.mode,
    stem: r.stem,
    options: optionsFromText(r.optionsText),
    standard_answer: r.standard_answer,
    explanation: r.explanation,
    score_weight: r.score_weight,
    score_mode: r.score_mode || "partial",
  }));
  return apiPost(`/assignments/${assignmentId}/questions`, { questions: payload });
}

export function validateRows(rows) {
  if (rows.length === 0) return "题目列表不能为空";
  for (const [i, r] of rows.entries()) {
    if (!r.section.trim()) return `第 ${i + 1} 题缺少板块名`;
    if (invalidQuestionSeq(r.seq)) {
      return `第 ${i + 1} 题（${r.section.trim() || "未命名板块"}）的题号「${String(r.seq).slice(0, 40)}」不是正整数，请修改或清空`;
    }
    if (!["binary", "partial"].includes(r.score_mode || "partial")) return `第 ${i + 1} 题给分方式无效`;
    if (!r.standard_answer.trim()) return `第 ${i + 1} 题缺少标准答案`;
  }
  return null;
}

export function revealQuestionError(rows) {
  const invalidSeqIndex = rows.findIndex((row) => invalidQuestionSeq(row.seq));
  requestAnimationFrame(() => {
    const target = invalidSeqIndex >= 0
      ? document.querySelector(`[data-question-row="${invalidSeqIndex}"]`)
      : document.querySelector(".sec-card-err, .ant-input-status-error, .ant-select-status-error");
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
    if (invalidSeqIndex >= 0) {
      const input = target?.querySelector(".ant-input-number input");
      input?.focus({ preventScroll: true });
      input?.select();
    }
  });
}

export function ManualEntryModal({ open, onClose, assignmentId, sections, initialSection, onSaved, existingCount = 0 }) {
  const { message } = AntApp.useApp();
  const [rows, setRows] = useState([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setRows([emptyRow(initialSection ?? sections[0] ?? "")]);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit() {
    const error = validateRows(rows);
    if (error) {
      message.error(error);
      revealQuestionError(rows);
      return;
    }
    setSaving(true);
    try {
      await freezeQuestions(assignmentId, rows);
      message.success(`已冻结入库 ${rows.length} 题`);
      onSaved();
      onClose();
    } catch (e) {
      message.error(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      centered
      open={open}
      onCancel={onClose}
      onOk={submit}
      confirmLoading={saving}
      title="录题"
      okText="冻结入库"
      cancelText="取消"
      width={720}
      destroyOnHidden
    >
      {existingCount > 0 && (
        <p className="append-hint">本题库已有 {existingCount} 题，本次录入将<strong>追加</strong>（不覆盖、不去重）。</p>
      )}
      <SectionsEditor rows={rows} setRows={setRows} sections={sections} enhancedLayout={false} />
    </Modal>
  );
}

function flattenDraft(draft) {
  return (draft.sections || []).flatMap((sec) =>
    (sec.questions || []).map((q) => ({
      section: sec.section || "",
      seq: q.seq ?? null,
      stem: q.stem || "",
      optionsText: Array.isArray(q.options) ? q.options.join("\n") : "",
      standard_answer: q.standard_answer || "",
      explanation: q.explanation || "",
      mode: MODE_LABELS[q.mode] ? q.mode : "verbatim",
      score_weight: q.score_weight ?? 5,
      score_mode: ["binary", "partial"].includes(q.score_mode) ? q.score_mode : "partial",
    }))
  );
}

export function AiEntryModal({ open, onClose, assignmentId, sections, onSaved, existingCount = 0 }) {
  const { message } = AntApp.useApp();
  const [rawText, setRawText] = useState("");
  const [rows, setRows] = useState(null); // null = 还在粘贴阶段
  const [parsing, setParsing] = useState(false);
  const [doneCount, setDoneCount] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [progress, setProgress] = useState(null);
  const [saving, setSaving] = useState(false);
  const abortRef = useRef(null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (open) {
      setRawText("");
      setRows(null);
      setDoneCount(0);
      setElapsed(0);
      setProgress(null);
    }
    return () => {
      abortRef.current?.abort();
      clearInterval(timerRef.current);
    };
  }, [open]);

  // 任务制 + 轮询：POST 建任务立即返回 job_id，短轮询拿进度/结果（SSE 长连接会被边缘代理掐断）
  async function parse() {
    if (!rawText.trim()) return message.error("请先粘贴答案原文");
    clientLog.operation("ai_parse", "start", { assignment: assignmentId, chars: rawText.length });
    const controller = new AbortController();
    abortRef.current = controller;
    setParsing(true);
    setDoneCount(0);
    setElapsed(0);
    setProgress({ stage: "preparing", done_count: 0, recv_chars: 0 });
    const started = Date.now();
    timerRef.current = setInterval(
      () => setElapsed(Math.floor((Date.now() - started) / 1000)),
      1000
    );
    try {
      const token = getToken();
      const authHeaders = {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      const res = await trackedFetch("/api/ai/parse-questions", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ raw_text: rawText, assignment_id: Number(assignmentId) }),
        signal: controller.signal,
      });
      if (res.status === 401) {
        clearToken();
        window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
        throw new Error("登录已过期，请重新登录");
      }
      if (!res.ok) {
        let detail = `${res.status} ${res.statusText}`;
        try {
          const body = await res.json();
          if (body && body.detail) {
            detail =
              typeof body.detail === "string"
                ? body.detail
                : Array.isArray(body.detail)
                  ? body.detail.map((d) => d.msg || JSON.stringify(d)).join("；")
                  : JSON.stringify(body.detail);
          }
        } catch {
          /* 保留状态码描述 */
        }
        throw new Error(detail);
      }
      const created = await res.json();
      const jobId = created.job_id;
      setProgress((prev) => ({ ...prev, ...created, stage: "preparing" }));
      clientLog.operation("ai_parse", "job", { assignment: assignmentId, job: jobId });
      let draft = null;
      for (;;) {
        await new Promise((r) => setTimeout(r, 1000));
        const jr = await trackedFetch(`/api/ai/parse-jobs/${jobId}`, {
          headers: authHeaders,
          signal: controller.signal,
        });
        if (!jr.ok) {
          let msg = `${jr.status} ${jr.statusText}`;
          try {
            const b = await jr.json();
            if (typeof b?.detail === "string") msg = b.detail;
          } catch {
            /* 保留状态码描述 */
          }
          throw new Error(msg);
        }
        const job = await jr.json();
        setDoneCount(job.done_count || 0);
        setProgress(job);
        if (job.status === "done") {
          draft = job.data;
          break;
        }
        if (job.status === "error") throw new Error(job.error || "解析失败");
      }
      const flat = draft ? flattenDraft(draft) : [];
      if (flat.length === 0) {
        clientLog.operation("ai_parse", "error", { assignment: assignmentId, job: jobId, error: "empty_result" });
        message.error("AI 未拆出任何题目，请检查粘贴内容");
        return;
      }
      setRows(flat);
      clientLog.operation("ai_parse", "success", { assignment: assignmentId, job: jobId, questions: flat.length });
    } catch (e) {
      clientLog.operation("ai_parse", e.name === "AbortError" ? "cancelled" : "error", {
        assignment: assignmentId,
        error: e.message,
      });
      if (e.name !== "AbortError") {
        setProgress((prev) => ({ ...prev, status: "error", error: e.message }));
        message.error(e.message);
      }
    } finally {
      clearInterval(timerRef.current);
      setParsing(false);
    }
  }

  function cancel() {
    abortRef.current?.abort();
    onClose();
  }

  async function freeze() {
    const error = validateRows(rows);
    if (error) {
      const invalidSeqIndex = rows.findIndex((row) => invalidQuestionSeq(row.seq));
      clientLog.operation("ai_freeze_validation", "error", {
        assignment: assignmentId,
        field: invalidSeqIndex >= 0 ? "seq" : "content",
        row: invalidSeqIndex >= 0 ? invalidSeqIndex + 1 : undefined,
      });
      message.error(error);
      revealQuestionError(rows);
      return;
    }
    setSaving(true);
    try {
      await freezeQuestions(assignmentId, rows);
      message.success(`已冻结入库 ${rows.length} 题`);
      onSaved();
      onClose();
    } catch (e) {
      message.error(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      centered
      open={open}
      onCancel={cancel}
      title="AI 录题"
      width={720}
      destroyOnHidden
      footer={
        rows === null ? (
          <div className="modal-actions">
            <button className="btn" onClick={cancel}>
              取消
            </button>
            <button className="btn primary" onClick={parse} disabled={parsing}>
              {parsing ? `正在解析 · 已整理 ${doneCount} 题` : "AI 拆分"}
            </button>
          </div>
        ) : (
          <div className="modal-actions">
            <button className="btn" onClick={() => setRows(null)}>
              返回重贴
            </button>
            <button className="btn primary" onClick={freeze} disabled={saving}>
              {saving ? "入库中…" : `确认冻结（${rows.length} 题）`}
            </button>
          </div>
        )
      }
    >
      {rows === null ? (
        <>
          {existingCount > 0 && (
            <p className="append-hint">本题库已有 {existingCount} 题，本次录入将<strong>追加</strong>（不覆盖、不去重）——录废了请用题库页「清空题库」重来。</p>
          )}
          <Input.TextArea
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            rows={12}
            readOnly={parsing}
            placeholder="粘贴从机构 PDF / Word 转换的答案原文，AI 会剔除水印并按板块拆成题目草稿"
          />
          {(parsing || progress?.status === "error") && (
            <AICallStatus progress={progress} elapsed={elapsed} showDoneCount />
          )}
        </>
      ) : (
        <SectionsEditor rows={rows} setRows={setRows} sections={sections} />
      )}
    </Modal>
  );
}
