import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "antd";
import { clientLog } from "../utils/clientLog";
import { streamAI } from "../utils/aiStream";
import AICallStatus from "./AICallStatus";
import MdContent from "./MdContent";
import QuestionCard from "./QuestionCard";
import { IconCopy } from "./icons";
import assistantIcon from "../assets/ai-assistant.png";

const ICON_SIZE = 56;
const PANEL_W = 440;
const PANEL_H = 580;
const MARGIN = 16;

function clampPos(x, y, w, h) {
  return {
    x: Math.min(Math.max(MARGIN, x), Math.max(MARGIN, window.innerWidth - w - MARGIN)),
    y: Math.min(Math.max(MARGIN, y), Math.max(MARGIN, window.innerHeight - h - MARGIN)),
  };
}

function fmtMs(ms) {
  if (!ms) return "—";
  return ms < 60000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
}

function latestQuestionIds(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "assistant" && messages[i].questions?.length) {
      return messages[i].questions.map((q) => q.id);
    }
  }
  return [];
}

export default function AIFloat({ assignmentId = null }) {
  const [pos, setPos] = useState(() =>
    clampPos(window.innerWidth - ICON_SIZE - 24, window.innerHeight - ICON_SIZE - 24, ICON_SIZE, ICON_SIZE)
  );
  const [viewport, setViewport] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [gone, setGone] = useState(false);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [thinkSec, setThinkSec] = useState(null);
  const [progress, setProgress] = useState(null);
  const [copiedIdx, setCopiedIdx] = useState(-1);
  const [clarification, setClarification] = useState(null);
  const [choices, setChoices] = useState({});
  const [previewQuestion, setPreviewQuestion] = useState(null);
  const [forcedQuestions, setForcedQuestions] = useState([]);
  const [contextQuestions, setContextQuestions] = useState([]);
  const dragRef = useRef(null);
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const thinkTimer = useRef(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, clarification, busy]);

  useEffect(() => {
    function onResize() {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
      setPos((value) => clampPos(value.x, value.y, ICON_SIZE, ICON_SIZE));
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => () => clearInterval(thinkTimer.current), []);

  async function copyMessage(i, text) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(i);
      setTimeout(() => setCopiedIdx((v) => (v === i ? -1 : v)), 1200);
    } catch {
      clientLog.add("ui", "chat_copy_failed");
    }
  }

  function onPointerDown(e) {
    dragRef.current = { startX: e.clientX, startY: e.clientY, baseX: pos.x, baseY: pos.y, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function onPointerMove(e) {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) > 5) d.moved = true;
    if (d.moved) setPos(clampPos(d.baseX + dx, d.baseY + dy, ICON_SIZE, ICON_SIZE));
  }

  function onPointerUp() {
    const wasDrag = dragRef.current?.moved;
    dragRef.current = null;
    if (!wasDrag) setOpen((o) => !o);
  }

  function openPreview(question) {
    setPreviewQuestion(question);
    clientLog.add("ui", `chat_context_preview assignment=${assignmentId || 0} question=${question.id}`);
  }

  function continueWithQuestion(question) {
    setForcedQuestions([question]);
    setPreviewQuestion(null);
    setOpen(true);
    setTimeout(() => inputRef.current?.focus(), 0);
    clientLog.add("ui", `chat_context_continue assignment=${assignmentId || 0} question=${question.id}`);
  }

  async function ask(rawText, selectedIds = []) {
    const text = rawText.trim();
    if (!text || busy) return;
    const baseMessages = messages;
    const previousIds = latestQuestionIds(baseMessages);
    const history = [...baseMessages, { role: "user", text }];
    setInput("");
    setClarification(null);
    setChoices({});
    setForcedQuestions([]);
    setContextQuestions([]);
    setBusy(true);
    setThinkSec(0);
    setProgress({ stage: "preparing", recv_chars: 0 });
    clearInterval(thinkTimer.current);
    thinkTimer.current = setInterval(() => setThinkSec((s) => s + 1), 1000);
    clientLog.add("ui", `chat_send len=${text.length} web=${webSearch ? 1 : 0} selected=${selectedIds.length}`);
    setMessages([...history, { role: "assistant", text: "" }]);
    const started = Date.now();
    let resolvedQuestions = [];
    try {
      const done = await streamAI("/api/ai/chat", {
        messages: history.map((m) => ({ role: m.role, content: m.text })).slice(-20),
        assignment_id: assignmentId,
        web_search: webSearch,
        selected_question_ids: selectedIds,
        previous_question_ids: previousIds,
      }, {
        onEvent: (event) => {
          if (event.type === "context" && event.status === "resolved") {
            resolvedQuestions = event.questions || [];
            setContextQuestions(resolvedQuestions);
            setProgress((prev) => ({
              ...prev,
              stage: "context",
              status: "running",
              context_count: resolvedQuestions.length,
            }));
            clientLog.add(
              "ui",
              `chat_context_resolved assignment=${assignmentId || 0} questions=${resolvedQuestions.map((q) => q.id).join(",")} chars=${event.context_chars || 0}`
            );
          } else if (event.type === "stage") {
            setProgress((prev) => ({ ...prev, ...event, status: "running" }));
          } else if (event.type === "delta") {
            setProgress((prev) => ({ ...prev, stage: "receiving", recv_chars: event.recv_chars, status: "running" }));
            setMessages((ms) => {
              const next = [...ms];
              next[next.length - 1] = { ...next[next.length - 1], text: next[next.length - 1].text + event.text };
              return next;
            });
          }
        },
      });
      if (done.status && done.status !== "completed") {
        setMessages(baseMessages);
        setClarification({
          text,
          status: done.status,
          message: done.message,
          groups: done.groups || [],
          baseQuestions: done.questions || [],
        });
        setChoices({});
        clientLog.add(
          "ui",
          `chat_context_${done.status} assignment=${assignmentId || 0} groups=${(done.groups || []).length}`
        );
        return;
      }
      const usage = done.usage || {};
      const questions = done.questions?.length ? done.questions : resolvedQuestions;
      const meta = {
        elapsed: fmtMs(done.metrics?.total_ms || Date.now() - started),
        tokens: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
        cost: done.cost_yuan,
        tier: done.price_tier,
        webSearchCount: done.web_search_count || 0,
      };
      setMessages((ms) => {
        const next = [...ms];
        next[next.length - 1] = { ...next[next.length - 1], meta, questions };
        return next;
      });
      clientLog.add("ui", `chat_done tokens=${meta.tokens} ${meta.elapsed} context=${questions.length}`);
    } catch (e) {
      clientLog.add("ui", `chat_error ${e.message}`.slice(0, 200));
      setProgress((prev) => ({ ...prev, status: "error", error: e.message }));
      setMessages((ms) => {
        const next = [...ms];
        next[next.length - 1] = {
          role: "assistant",
          text: `出错了：${e.message}`,
          meta: null,
          questions: resolvedQuestions,
        };
        return next;
      });
    } finally {
      clearInterval(thinkTimer.current);
      setThinkSec(null);
      setBusy(false);
    }
  }

  function confirmClarification() {
    if (!clarification) return;
    const selected = clarification.groups.map((_, index) => choices[index]).filter(Boolean);
    if (selected.length !== clarification.groups.length) return;
    const allSelected = [...(clarification.baseQuestions || []).map((question) => question.id), ...selected];
    clientLog.add(
      "ui",
      `chat_context_selected assignment=${assignmentId || 0} questions=${allSelected.join(",")}`
    );
    ask(clarification.text, allSelected);
  }

  function editClarification() {
    if (!clarification) return;
    setInput(clarification.text);
    setClarification(null);
    setChoices({});
    setTimeout(() => inputRef.current?.focus(), 0);
  }

  if (gone) return null;

  const panelW = Math.min(PANEL_W, viewport.width - MARGIN * 2);
  const panelH = Math.min(PANEL_H, viewport.height - MARGIN * 2);
  const panelPos = clampPos(pos.x + ICON_SIZE - panelW, pos.y - panelH - 12, panelW, panelH);

  return createPortal(
    <>
      {open && (
        <div className="ai-panel" style={{ left: panelPos.x, top: panelPos.y, width: panelW, height: panelH }}>
          <div className="ai-panel-head">
            <img src={assistantIcon} alt="" className="ai-panel-icon" />
            <span>AI 助教</span>
            <span className="ai-mode">通用问答</span>
            <button className="ai-panel-close" onClick={() => setOpen(false)} aria-label="收起">×</button>
          </div>
          <div className="ai-panel-body" ref={listRef}>
            {messages.length === 0 && !clarification && <div className="ai-empty">有什么想聊的？</div>}
            {messages.map((m, i) => {
              if (busy && i === messages.length - 1 && m.role === "assistant" && !m.text) return null;
              return (
                <div key={i} className={`ai-msg ${m.role}`}>
                  <div className="ai-bubble">
                    {m.role === "assistant" ? <MdContent text={m.text} /> : m.text}
                  </div>
                  {m.questions?.length > 0 && (
                    <div className="ai-sources">
                      <span className="ai-sources-label">参考题目 {m.questions.length} 道</span>
                      <div className="ai-source-list">
                        {m.questions.map((question) => (
                          <button
                            type="button"
                            className="ai-source"
                            key={question.id}
                            onClick={() => openPreview(question)}
                          >
                            {question.section} · 第 {question.seq} 题
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {m.meta && (
                    <div className="ai-meta">
                      <span>用时 {m.meta.elapsed}</span>
                      <span>tokens {m.meta.tokens.toLocaleString()}</span>
                      {m.meta.webSearchCount > 0 && <span>搜索 {m.meta.webSearchCount} 次</span>}
                      {m.meta.cost ? <span>¥{Number(m.meta.cost).toFixed(4)}{m.meta.tier ? `（${m.meta.tier === "offpeak" ? "谷" : "峰"}）` : ""}</span> : null}
                      <button
                        type="button"
                        className={`ai-copy${copiedIdx === i ? " copied" : ""}`}
                        onClick={() => copyMessage(i, m.text)}
                        title="复制 Markdown 原文"
                      >
                        <IconCopy width={10} height={10} />
                        {copiedIdx === i ? "已复制" : "复制"}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            {clarification && (
              <div className="ai-clarification">
                <div className="ai-clarification-question">{clarification.text}</div>
                <div className="ai-clarification-title">{clarification.message}</div>
                {clarification.baseQuestions?.length > 0 && (
                  <div className="ai-resolved-context">
                    <span className="ai-sources-label">已确定题目 {clarification.baseQuestions.length} 道</span>
                    <div className="ai-source-list">
                      {clarification.baseQuestions.map((question) => (
                        <button type="button" className="ai-source" key={question.id} onClick={() => openPreview(question)}>
                          {question.section} · 第 {question.seq} 题
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {clarification.groups.map((group, groupIndex) => (
                  <div className="ai-candidate-group" key={`${group.reference}-${groupIndex}`}>
                    <div className="ai-candidate-ref">{group.reference}</div>
                    {group.candidates.length === 0 ? (
                      <div className="ai-candidate-empty">未找到匹配题目</div>
                    ) : group.candidates.map((question) => (
                      <div
                        className={`ai-candidate${choices[groupIndex] === question.id ? " selected" : ""}`}
                        key={question.id}
                        role="radio"
                        aria-checked={choices[groupIndex] === question.id}
                        tabIndex={0}
                        onClick={() => setChoices((value) => ({ ...value, [groupIndex]: question.id }))}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            setChoices((value) => ({ ...value, [groupIndex]: question.id }));
                          }
                        }}
                      >
                        <div className="ai-candidate-head">
                          <strong>{question.section} · 第 {question.seq} 题</strong>
                          <button
                            type="button"
                            className="ai-candidate-preview"
                            onClick={(event) => {
                              event.stopPropagation();
                              openPreview(question);
                            }}
                          >
                            预览
                          </button>
                        </div>
                        {question.stem && <div className="ai-candidate-stem">{question.stem}</div>}
                      </div>
                    ))}
                  </div>
                ))}
                <div className="ai-clarification-actions">
                  <button type="button" className="btn sm" onClick={editClarification}>修改问题</button>
                  {clarification.status === "awaiting_selection" && clarification.groups.some((group) => group.candidates.length > 0) && (
                    <button
                      type="button"
                      className="btn primary sm"
                      onClick={confirmClarification}
                      disabled={clarification.groups.some((_, index) => !choices[index])}
                    >
                      使用所选题目
                    </button>
                  )}
                </div>
              </div>
            )}
            {busy && (
              <div className="ai-msg assistant">
                <div className="ai-run">
                  {contextQuestions.length > 0 && (
                    <div className="ai-read-tool" role="status">
                      <span className="ai-read-dot" />
                      <span>题库读取</span>
                      <strong>已读取 {contextQuestions.length} 道</strong>
                    </div>
                  )}
                  <AICallStatus progress={progress} elapsed={thinkSec || 0} compact />
                </div>
              </div>
            )}
          </div>
          {forcedQuestions.length > 0 && (
            <div className="ai-panel-context">
              <span>
                背景：{forcedQuestions[0].section} · 第 {forcedQuestions[0].seq} 题
                {forcedQuestions.length > 1 ? ` 等 ${forcedQuestions.length} 道` : ""}
              </span>
              <button type="button" onClick={() => setForcedQuestions([])} aria-label="移除题目背景">×</button>
            </div>
          )}
          <div className="ai-panel-tools">
            <button
              type="button"
              className={`ai-search-toggle${webSearch ? " on" : ""}`}
              onClick={() => setWebSearch((value) => !value)}
              disabled={busy}
              aria-pressed={webSearch}
            >
              网络搜索
            </button>
          </div>
          <div className="ai-panel-foot">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  ask(input, forcedQuestions.map((question) => question.id));
                }
              }}
              placeholder="输入问题，Enter 发送"
              rows={2}
              disabled={busy}
            />
            <button
              className="btn primary"
              onClick={() => ask(input, forcedQuestions.map((question) => question.id))}
              disabled={busy || !input.trim()}
            >
              发送
            </button>
          </div>
        </div>
      )}
      <div
        className="ai-float"
        style={{ left: pos.x, top: pos.y }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        role="button"
        aria-label="AI 助教"
      >
        <img src={assistantIcon} alt="AI 助教" draggable={false} />
        <button
          className="ai-float-x"
          aria-label="消掉助教"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            setOpen(false);
            setGone(true);
          }}
        >
          ×
        </button>
      </div>
      <Modal
        centered
        open={!!previewQuestion}
        onCancel={() => setPreviewQuestion(null)}
        title={previewQuestion ? `${previewQuestion.section} · 第 ${previewQuestion.seq} 题` : "题目预览"}
        width={560}
        zIndex={1100}
        destroyOnHidden
        footer={previewQuestion ? (
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => setPreviewQuestion(null)}>关闭</button>
            <button type="button" className="btn primary" onClick={() => continueWithQuestion(previewQuestion)}>继续问此题</button>
          </div>
        ) : null}
      >
        {previewQuestion && <QuestionCard question={previewQuestion} explanationOpen />}
      </Modal>
    </>,
    document.body
  );
}
