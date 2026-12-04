// 排行榜口径：先选班级批次范围，再与每名学生的参与区间求交集。
// 实时只排在读学生；历次保留范围内有真实成绩的转出学生。
// 含提交率时，分母是该生自己的参与课次数，不是全班统一批次数。

const SCORED = new Set(["已批改", "缺作业"]);

export function batchStatus(b) {
  if (b.total_students === 0 || b.pending === b.total_students) return "未开始";
  if (b.pending === 0) return "已完成";
  return "批改中";
}

function participates(student, batch) {
  const first = student.first_lesson_no || 1;
  const last = student.last_lesson_no;
  return batch.lesson_no >= first && (last === null || last === undefined || batch.lesson_no <= last);
}

export function computeLeaderboard(batches, students, { live = true, upto = null, weighted = true, view = "score" } = {}) {
  let range;
  let useWeighted = weighted;
  if (live) {
    range = batches.filter((b) => batchStatus(b) !== "未开始");
    useWeighted = true;
  } else {
    const done = batches.filter((b) => batchStatus(b) === "已完成");
    range = upto === null || upto === undefined ? done : done.slice(0, upto);
  }

  const eligible = live ? students.filter((s) => !s.is_transferred) : students;
  const rows = eligible.map((s) => {
    const cells = s.cells || {};
    const participatingBatches = range.filter((b) => participates(s, b));
    const total = participatingBatches.length;
    let sum = 0;
    let gpaSum = 0;
    let scored = 0;
    let gpaCount = 0;
    let submitted = 0;
    let lastGradedAt = null;
    for (const b of participatingBatches) {
      const cell = cells[b.assignment_id];
      if (!cell) continue;
      if (SCORED.has(cell.status)) {
        submitted += 1;
        if (cell.score !== null && cell.score !== undefined) {
          sum += Number(cell.score);
          scored += 1;
          if (cell.gpa !== null && cell.gpa !== undefined) {
            gpaSum += Number(cell.gpa);
            gpaCount += 1;
          }
          if (cell.graded_at && (!lastGradedAt || cell.graded_at > lastGradedAt)) {
            lastGradedAt = cell.graded_at;
          }
        }
      }
    }
    const avg = scored ? sum / scored : null;
    const avgGpa = gpaCount ? gpaSum / gpaCount : null;
    const score = avg === null ? 0 : useWeighted && total > 0 ? (avg * submitted) / total : avg;
    const gpaScore = avgGpa === null ? 0 : useWeighted && total > 0 ? (avgGpa * submitted) / total : avgGpa;
    return {
      student_id: s.student_id,
      name: s.name,
      is_transferred: Boolean(s.is_transferred),
      first_lesson_no: s.first_lesson_no || 1,
      last_lesson_no: s.last_lesson_no ?? null,
      rank: 0,
      score,
      avg,
      avg_gpa: avgGpa,
      gpa_score: gpaScore,
      submitted,
      total,
      lastGradedAt,
    };
  }).filter((row) => live || !row.is_transferred || row.avg !== null);

  const valueOf = (row) => view === "gpa" ? row.gpa_score : row.score;
  const avgOf = (row) => view === "gpa" ? row.avg_gpa : row.avg;
  rows.sort(
    (a, b) =>
      valueOf(b) - valueOf(a) ||
      (avgOf(a) === null ? 1 : 0) - (avgOf(b) === null ? 1 : 0) ||
      (a.lastGradedAt ? Date.parse(a.lastGradedAt) : Infinity) -
        (b.lastGradedAt ? Date.parse(b.lastGradedAt) : Infinity) ||
      a.name.localeCompare(b.name)
  );
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  return rows;
}
