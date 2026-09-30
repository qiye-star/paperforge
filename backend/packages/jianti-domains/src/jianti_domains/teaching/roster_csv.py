"""名册 CSV 解析（阶段 14 C2，docs/plan/14 R8）。纯逻辑、零 IO。

业务规则移植自旧系统 ``lib/roster-csv.ts``：表头别名、逐行校验、字段长度、控制字符、文件内学号重复、
2000 行上限。解析本身交给标准库 ``csv``（不照抄旧的手写 RFC-4180 解析器）。与旧实现的差别是**收集全部
行错误**而非首错即停，每条错误带文件中的 1-based 物理行号、稳定的 ``code`` 与中文消息「第 N 行：…」。

``field`` 用前端 / OpenAPI 的 camelCase 名：``studentNo`` / ``name`` / ``seatNumber``，文件级错误为 ``file``。
错误码（前端只认 code）：

- 文件级：``empty_file`` / ``encoding_invalid`` / ``malformed_csv`` / ``missing_column`` / ``no_data_rows`` /
  ``too_many_rows``
- 行级：``required`` / ``too_long`` / ``invalid_char`` / ``duplicate_student_no``
"""

from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass, field

MAX_ROWS = 2000
MAX_STUDENT_NO_LENGTH = 40
MAX_NAME_LENGTH = 40
MAX_SEAT_LENGTH = 20

_NUMBER_HEADERS = frozenset({"学号", "编号", "学生编号", "studentno", "student_no", "id"})
_NAME_HEADERS = frozenset({"姓名", "学生姓名", "name"})
_SEAT_HEADERS = frozenset({"座号", "座位号", "seat", "seatnumber", "seat_number"})

_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")

_FIELD_LABELS = {"studentNo": "学号", "name": "姓名", "seatNumber": "座号"}
_FIELD_LIMITS = {
    "studentNo": MAX_STUDENT_NO_LENGTH,
    "name": MAX_NAME_LENGTH,
    "seatNumber": MAX_SEAT_LENGTH,
}


@dataclass(frozen=True, slots=True)
class RosterRow:
    line: int
    student_no: str
    name: str
    seat_number: str | None


@dataclass(frozen=True, slots=True)
class RosterRowError:
    line: int
    field: str
    code: str
    message: str


@dataclass(slots=True)
class RosterParseResult:
    rows: list[RosterRow] = field(default_factory=list)
    errors: list[RosterRowError] = field(default_factory=list)


def _error(line: int, field_name: str, code: str, detail: str) -> RosterRowError:
    return RosterRowError(line=line, field=field_name, code=code, message=f"第 {line} 行：{detail}")


def _decode(data: bytes) -> str | None:
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        pass
    try:
        return data.decode("gbk")
    except UnicodeDecodeError:
        return None


def _normalize_header(value: str) -> str:
    return "".join(value.lower().split())


def _find_column(headers: list[str], aliases: frozenset[str]) -> int:
    for index, header in enumerate(headers):
        if header in aliases:
            return index
    return -1


def _cell(values: list[str], index: int) -> str:
    return values[index].strip() if 0 <= index < len(values) else ""


def parse_roster_csv(source: str | bytes) -> RosterParseResult:
    if isinstance(source, bytes):
        decoded = _decode(source)
        if decoded is None:
            return RosterParseResult(
                errors=[
                    _error(
                        1, "file", "encoding_invalid", "文件编码无法识别，请另存为 UTF-8 或 GBK 编码的 CSV"
                    )
                ]
            )
        text = decoded
    else:
        text = source.removeprefix("﻿")

    result = RosterParseResult()
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    header: list[str] | None = None
    header_line = 1
    number_index = name_index = seat_index = -1
    seen: dict[str, int] = {}
    data_row_count = 0
    previous_line = 0

    while True:
        try:
            values = next(reader)
        except StopIteration:
            break
        except csv.Error:
            line = max(reader.line_num, 1)
            return RosterParseResult(
                errors=[_error(line, "file", "malformed_csv", "CSV 格式有误（引号未闭合或格式不正确）")]
            )
        start_line = previous_line + 1
        previous_line = reader.line_num
        if not any(value.strip() for value in values):
            continue

        if header is None:
            header = [_normalize_header(value) for value in values]
            header_line = start_line
            number_index = _find_column(header, _NUMBER_HEADERS)
            name_index = _find_column(header, _NAME_HEADERS)
            seat_index = _find_column(header, _SEAT_HEADERS)
            if number_index < 0:
                result.errors.append(
                    _error(start_line, "studentNo", "missing_column", "CSV 表头缺少“学号”列")
                )
            if name_index < 0:
                result.errors.append(_error(start_line, "name", "missing_column", "CSV 表头缺少“姓名”列"))
            if result.errors:
                return result
            continue

        data_row_count += 1
        if data_row_count > MAX_ROWS:
            # 不必读完整个文件；上限之外的内容不再逐行校验。
            continue
        fields = {
            "studentNo": _cell(values, number_index),
            "name": _cell(values, name_index),
            "seatNumber": _cell(values, seat_index),
        }
        row_errors: list[RosterRowError] = []
        for field_name in ("studentNo", "name"):
            if not fields[field_name]:
                row_errors.append(
                    _error(start_line, field_name, "required", f"缺少{_FIELD_LABELS[field_name]}")
                )
        for field_name, value in fields.items():
            if not value:
                continue
            if _CONTROL_CHARS.search(value):
                row_errors.append(
                    _error(start_line, field_name, "invalid_char", f"{_FIELD_LABELS[field_name]}包含无效字符")
                )
            elif len(value) > _FIELD_LIMITS[field_name]:
                row_errors.append(
                    _error(
                        start_line,
                        field_name,
                        "too_long",
                        f"{_FIELD_LABELS[field_name]}过长（最多 {_FIELD_LIMITS[field_name]} 个字符）",
                    )
                )
        student_no = fields["studentNo"]
        if student_no and not any(e.field == "studentNo" for e in row_errors):
            first_line = seen.get(student_no)
            if first_line is not None:
                row_errors.append(
                    _error(
                        start_line,
                        "studentNo",
                        "duplicate_student_no",
                        f"学号“{student_no}”与第 {first_line} 行重复",
                    )
                )
            else:
                seen[student_no] = start_line
        if row_errors:
            result.errors.extend(row_errors)
            continue
        result.rows.append(
            RosterRow(
                line=start_line,
                student_no=student_no,
                name=fields["name"],
                seat_number=fields["seatNumber"] or None,
            )
        )

    if header is None:
        return RosterParseResult(errors=[_error(1, "file", "empty_file", "文件是空的")])
    if data_row_count == 0:
        return RosterParseResult(
            errors=[_error(header_line, "file", "no_data_rows", "CSV 至少需要表头和一名学生")]
        )
    if data_row_count > MAX_ROWS:
        return RosterParseResult(
            errors=[
                _error(
                    header_line,
                    "file",
                    "too_many_rows",
                    f"一次最多导入 {MAX_ROWS} 名学生（当前 {data_row_count} 行）",
                )
            ]
        )
    return result
