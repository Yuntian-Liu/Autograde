"""只读接口的序列化辅助。"""

import json

from sqlalchemy import and_, func, or_, select

from feedback import effective_metadata, feedback_type, unit_progress
from models import Assignment, Class, Phrase, Question, Student, Submission
from rating import gpa_for_submission

GRADED_STATUSES = ("已批改", "缺作业")  # 有分数的状态
PROCESSED_STATUSES = ("已批改", "缺作业", "未交")  # 免批不属于本批学生


def student_participates(
    student: Student,
    assignment: Assignment,
    bounds: tuple[int, int | None] | None = None,
) -> bool:
    if assignment.series is not None:
        return student.assignment_id == assignment.id
    first, last = bounds or (student.first_lesson_no, student.last_lesson_no)
    return assignment.lesson_no >= first and (last is None or assignment.lesson_no <= last)


def assignment_student_condition(a: Assignment):
    if a.series is not None:
        return Student.assignment_id == a.id
    return and_(
        Student.assignment_id.is_(None),
        Student.first_lesson_no <= a.lesson_no,
        or_(Student.last_lesson_no.is_(None), Student.last_lesson_no >= a.lesson_no),
    )


async def assignment_roster_stats(db, a: Assignment) -> tuple[int, dict[str, int]]:
    condition = assignment_student_condition(a)
    total = (
        await db.execute(
            select(func.count(Student.id)).where(Student.class_id == a.class_id, condition)
        )
    ).scalar_one()
    rows = (
        await db.execute(
            select(Submission.status, func.count(Submission.id))
            .join(Student, Submission.student_id == Student.id)
            .where(
                Submission.assignment_id == a.id,
                Student.class_id == a.class_id,
                condition,
            )
            .group_by(Submission.status)
        )
    ).all()
    return total, {status: count for status, count in rows}


async def assignment_status(db, a: Assignment) -> str:
    """批次状态只按本批实际参与学生推导；区间外记录一律不计。"""
    total, by_status = await assignment_roster_stats(db, a)
    if total == 0:
        return "未开始"
    pending = by_status.get("待批改", 0) + (total - sum(by_status.values()))
    if pending == 0:
        return "已完成"
    if pending >= total:
        return "未开始"
    return "批改中"


def parse_options(raw: str) -> list[str]:
    """questions.options 存 JSON 数组字符串，输出时解析成数组；非法或空一律 []。"""
    if not raw:
        return []
    try:
        data = json.loads(raw)
        return [str(x) for x in data] if isinstance(data, list) else []
    except (ValueError, TypeError):
        return []


def parse_int_list(raw: str) -> list[int]:
    """submissions.preview_wrong 存 JSON 题号数组，输出时解析成 int 列表；非法或空一律 []。"""
    if not raw:
        return []
    try:
        data = json.loads(raw)
        return [int(x) for x in data] if isinstance(data, list) else []
    except (ValueError, TypeError):
        return []


def class_brief(c: Class, a: Assignment | None = None) -> dict:
    series, level, term = c.series, c.level, c.term
    name = c.name
    if a is not None:
        series, level, term = effective_metadata(a, c)
        if c.is_temp:
            name = f"{series}{level}{term}"
    return {
        "id": c.id,
        "name": name,
        "series": series,
        "level": level,
        "term": term,
        "cohort": c.cohort,
        "schedule": c.schedule,
        "feedback_type": feedback_type(series),
        "is_temp": c.is_temp,
    }


def assignment_brief(a: Assignment) -> dict:
    return {
        "id": a.id,
        "slug": a.slug,
        "code": a.code,
        "class_id": a.class_id,
        "unit_label": a.unit_label,
        "unit_no": a.unit_no,
        "lesson_type": a.lesson_type,
        "unit_lesson_no": a.unit_lesson_no,
        "has_preview": a.has_preview,
        "preview_unit_no": a.preview_unit_no,
        "preview_half": a.preview_half,
        "preview_answers": parse_options(a.preview_answers),
        "preview_explanations": parse_options(a.preview_explanations),
        "unit_progress": unit_progress(a),
        "lesson_no": a.lesson_no,
        "class_time": a.class_time,
        "content": a.content,
        "status": a.status,
        "note": a.note,
    }


def question_brief(q: Question) -> dict:
    return {
        "id": q.id,
        "seq": q.seq,
        "mode": q.mode,
        "section": q.section,
        "stem": q.stem,
        "options": parse_options(q.options),
        "standard_answer": q.standard_answer,
        "explanation": q.explanation,
        "score_weight": q.score_weight,
        "score_mode": getattr(q, "score_mode", "partial") or "partial",
    }


def student_brief(s: Student) -> dict:
    return {
        "id": s.id,
        "name": s.name,
        "class_id": s.class_id,
        "note": s.note,
        "code": s.code,
        "first_lesson_no": s.first_lesson_no,
        "last_lesson_no": s.last_lesson_no,
        "is_transferred": s.last_lesson_no is not None,
    }


def submission_brief(sub: Submission) -> dict:
    return {
        "id": sub.id,
        "status": sub.status,
        "score": sub.score,
        "rating": sub.rating,
        "rating_override": sub.rating_override,
        "gpa": gpa_for_submission(sub),
        "preview_wrong": parse_int_list(sub.preview_wrong),
    }


def phrase_brief(p: Phrase) -> dict:
    return {
        "id": p.id,
        "category": p.category,
        "name": p.name,
        "content": p.content,
        "format": p.format,
        "scope": p.scope,
        "use_count": p.use_count,
    }
