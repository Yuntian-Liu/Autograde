"""题库写接口：单题修改 / 删除（批量冻结入库见 assignments 路由）。"""

import json
import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from access import owned_question
from auth.dependencies import get_current_user
from auth.models import User
from database import get_db
from models import ErrorRecord, Question, Student
from serializers import question_brief

router = APIRouter(prefix="/api/questions", tags=["questions"])
logger = logging.getLogger("autograde.questions")

QUESTION_MODES = ("verbatim", "ai_expand", "manual")
SCORE_MODES = ("binary", "partial")


@router.get("/{question_id}/saved-notes")
async def saved_notes(
    question_id: int,
    exclude_student_id: int | None = None,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    q = await owned_question(db, question_id, user)
    conditions = [ErrorRecord.question_id == question_id]
    if exclude_student_id is not None:
        conditions.append(ErrorRecord.student_id != exclude_student_id)
    rows = (
        await db.execute(
            select(ErrorRecord, Student)
            .join(Student, ErrorRecord.student_id == Student.id)
            .where(*conditions)
            .order_by(ErrorRecord.created_at.desc(), ErrorRecord.id.desc())
        )
    ).all()
    original = (q.explanation or "").strip()
    items: list[dict] = []
    by_content: dict[str, dict] = {}
    raw_count = 0
    for record, student in rows:
        content = (record.note or "").strip()
        if not content or (q.mode == "verbatim" and content == original):
            continue
        raw_count += 1
        created_at = record.created_at.isoformat() if record.created_at else None
        source = {"student_id": student.id, "name": student.name, "created_at": created_at}
        if content in by_content:
            if all(existing["student_id"] != student.id for existing in by_content[content]["sources"]):
                by_content[content]["sources"].append(source)
            continue
        item = {"content": content, "latest_at": created_at, "sources": [source]}
        by_content[content] = item
        items.append(item)
    logger.info(
        "已填解析候选 question=%s exclude_student=%s candidates=%s unique=%s",
        question_id,
        exclude_student_id or 0,
        raw_count,
        len(items),
    )
    return {"question_id": question_id, "total": len(items), "raw_total": raw_count, "items": items}


class QuestionPatch(BaseModel):
    seq: int | None = None
    section: str | None = None
    mode: str | None = None
    stem: str | None = None
    options: list[str] | None = None  # 选项数组，入库时转 JSON 字符串
    standard_answer: str | None = None
    explanation: str | None = None
    score_weight: float | None = None
    score_mode: str | None = None


@router.patch("/{question_id}")
async def update_question(
    question_id: int,
    body: QuestionPatch,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    q = await owned_question(db, question_id, user)
    if body.section is not None:
        body.section = body.section.strip()
        if not body.section:
            raise HTTPException(status_code=400, detail="板块名不能为空")
    if body.mode is not None and body.mode not in QUESTION_MODES:
        raise HTTPException(status_code=400, detail=f"未知题目模式：{body.mode}")
    if body.score_mode is not None and body.score_mode not in SCORE_MODES:
        raise HTTPException(status_code=400, detail=f"未知给分方式：{body.score_mode}")
    for field in ("seq", "section", "mode", "stem", "standard_answer", "explanation", "score_weight", "score_mode"):
        value = getattr(body, field)
        if value is not None:
            setattr(q, field, value)
    if body.options is not None:
        q.options = json.dumps(body.options, ensure_ascii=False)
    await db.commit()
    return question_brief(q)


@router.delete("/{question_id}", status_code=204)
async def delete_question(
    question_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> None:
    q = await owned_question(db, question_id, user)
    await db.execute(delete(ErrorRecord).where(ErrorRecord.question_id == question_id))
    await db.delete(q)
    await db.commit()
