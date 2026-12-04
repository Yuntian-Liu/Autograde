import { useEffect, useState } from "react";
import { App as AntApp, Input, Modal, Select } from "antd";
import { clientLog } from "../utils/clientLog";

function defaultFirstLesson(assignments, students) {
  const sorted = [...assignments].sort((a, b) => a.lesson_no - b.lesson_no || a.id - b.id);
  const current = sorted.find((a) => a.status !== "已完成" && students.some((s) =>
    !s.is_transferred
    && a.lesson_no >= (s.first_lesson_no || 1)
    && (!s.last_lesson_no || a.lesson_no <= s.last_lesson_no)
  ));
  return current?.lesson_no ?? Math.max(0, ...sorted.map((a) => a.lesson_no)) + 1;
}

export default function StudentImportModal({
  open,
  onClose,
  students = [],
  onImport,
  onImported,
  title = "导入名单",
  existingLabel = "班内已有",
  assignments = null,
}) {
  const { message } = AntApp.useApp();
  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);
  const [dupOpen, setDupOpen] = useState(null);
  const [firstLessonNo, setFirstLessonNo] = useState(1);
  const formal = Array.isArray(assignments);

  useEffect(() => {
    if (open && formal) setFirstLessonNo(defaultFirstLesson(assignments, students));
  }, [open, formal, assignments, students]);

  function parseNames() {
    return importText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async function doImport(allowDup) {
    setImporting(true);
    try {
      const res = await onImport(parseNames(), allowDup, {
        ...(formal ? { first_lesson_no: Number(firstLessonNo) } : {}),
      });
      if (formal) {
        clientLog.operation("students_import_participation", "success", {
          added: res.added,
          first: res.first_lesson_no,
          exempt: res.exempt_count || 0,
        });
      }
      message.success(
        `成功导入 ${res.added} 人` +
          (res.skipped.length ? `，跳过重复 ${res.skipped.length} 人（${res.skipped.join("、")}）` : "") +
          (formal && res.added ? `，从第 ${res.first_lesson_no} 次课开始参与` : "") +
          (formal && res.added && res.exempt_count ? `，转入前 ${res.exempt_count} 个课次免批` : "")
      );
      setDupOpen(null);
      setImportText("");
      onClose();
      onImported?.(res);
    } catch (e) {
      if (formal) {
        clientLog.operation("students_import_participation", "error", {
          first: firstLessonNo,
          error: e.message,
        });
      }
      message.error(e.message);
    } finally {
      setImporting(false);
    }
  }

  function importStudents() {
    const names = parseNames();
    if (names.length === 0) return message.error("请先粘贴名单（一行一个名字）");
    const existingByName = new Map(students.map((s) => [s.name, s]));
    const counts = {};
    names.forEach((n) => (counts[n] = (counts[n] || 0) + 1));
    const dups = [];
    for (const n of new Set(names)) {
      if (existingByName.has(n)) {
        dups.push({ name: n, kind: "existing", code: existingByName.get(n).code });
      } else if (counts[n] > 1) {
        dups.push({ name: n, kind: "repeat" });
      }
    }
    if (dups.length === 0) return doImport(false);
    setDupOpen(dups);
  }

  const sortedAssignments = formal
    ? [...assignments].sort((a, b) => a.lesson_no - b.lesson_no || a.id - b.id)
    : [];
  const nextLessonNo = Math.max(0, ...sortedAssignments.map((a) => a.lesson_no)) + 1;
  const lessonOptions = [
    ...sortedAssignments.map((a) => ({
      value: a.lesson_no,
      label: `第 ${a.lesson_no} 次课 · ${a.unit_label}`,
    })),
    ...(!sortedAssignments.some((a) => a.lesson_no === nextLessonNo)
      ? [{ value: nextLessonNo, label: `第 ${nextLessonNo} 次课（下一批，尚未创建）` }]
      : []),
  ];

  return (
    <>
      <Modal
        centered
        open={open}
        onCancel={onClose}
        onOk={importStudents}
        confirmLoading={importing}
        title={title}
        okText="导入"
        cancelText="取消"
        width={400}
        destroyOnHidden
      >
        <Input.TextArea
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          rows={10}
          placeholder={"一行一个名字\nAmy\nBob"}
        />
        {formal && (
          <div className="import-participation-field">
            <label htmlFor="import-first-lesson">首次参与课次</label>
            <Select
              id="import-first-lesson"
              value={firstLessonNo}
              onChange={setFirstLessonNo}
              options={lessonOptions}
              style={{ width: "100%" }}
            />
          </div>
        )}
      </Modal>
      <Modal
        centered
        open={dupOpen !== null}
        onCancel={() => setDupOpen(null)}
        title="检测到重名"
        width={440}
        footer={null}
        zIndex={1010}
      >
        <div className="dup-list">
          {(dupOpen || []).map((d) => (
            <div className="dup-row" key={d.name}>
              <span className="dup-name">{d.name}</span>
              <span className="dup-kind">
                {d.kind === "existing" ? `${existingLabel}${d.code ? ` · ${d.code}` : ""}` : "名单内重复"}
              </span>
            </div>
          ))}
        </div>
        <p className="dup-hint">保留后，重名学生将通过编码（SID）区分；也可以只跳过重名，或返回修改名单。</p>
        <div className="dup-actions">
          <button className="btn" onClick={() => setDupOpen(null)} disabled={importing}>
            返回修改
          </button>
          <button className="btn" onClick={() => doImport(false)} disabled={importing}>
            跳过重名
          </button>
          <button className="btn primary" onClick={() => doImport(true)} disabled={importing}>
            保留重名
          </button>
        </div>
      </Modal>
    </>
  );
}
