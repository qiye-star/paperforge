"""``jianti_domains.teaching.roster_csv``：名册 CSV 解析（阶段 14 C2，docs/plan/14 R8）。

业务规则移植自旧系统 ``lib/roster-csv.ts``（表头别名、逐行校验、2000 行上限），但解析交给标准库 ``csv``，
并且**收集全部行错误**而不是首错即停。
"""

from __future__ import annotations

from jianti_domains.teaching.roster_csv import MAX_ROWS, RosterParseResult, parse_roster_csv


def _codes(result: RosterParseResult) -> list[tuple[int, str, str]]:
    return [(e.line, e.field, e.code) for e in result.errors]


def test_parses_chinese_headers_and_seat() -> None:
    result = parse_roster_csv("学号,姓名,座号\nS001,张三,1\nS002,李四,\n")
    assert result.errors == []
    assert [(r.line, r.student_no, r.name, r.seat_number) for r in result.rows] == [
        (2, "S001", "张三", "1"),
        (3, "S002", "李四", None),
    ]


def test_header_aliases_are_normalised() -> None:
    for header in (
        "编号,学生姓名,座位号",
        " Student No ,Name,Seat Number",
        "ID,NAME,SEAT_NUMBER",
        "学生编号,姓名,seat",
    ):
        result = parse_roster_csv(f"{header}\nA1,王五,7\n")
        assert result.errors == [], header
        assert (result.rows[0].student_no, result.rows[0].name, result.rows[0].seat_number) == (
            "A1",
            "王五",
            "7",
        )


def test_seat_column_is_optional() -> None:
    result = parse_roster_csv("学号,姓名\nS1,甲\n")
    assert result.rows[0].seat_number is None


def test_bom_stripped_and_bytes_accepted() -> None:
    result = parse_roster_csv("学号,姓名\nS1,甲\n".encode("utf-8-sig"))
    assert result.errors == []
    assert result.rows[0].student_no == "S1"


def test_gbk_fallback() -> None:
    result = parse_roster_csv("学号,姓名\nS1,张三\n".encode("gbk"))
    assert result.errors == []
    assert result.rows[0].name == "张三"


def test_undecodable_bytes_is_file_error() -> None:
    result = parse_roster_csv(b"\xff\xfe\x00\x81\x81\x81")
    assert [e.code for e in result.errors] == ["encoding_invalid"]
    assert result.rows == []


def test_missing_required_columns_reports_each_on_header_line() -> None:
    result = parse_roster_csv("座号\n1\n")
    assert _codes(result) == [(1, "studentNo", "missing_column"), (1, "name", "missing_column")]
    assert result.errors[0].message.startswith("第 1 行：")
    assert result.rows == []


def test_header_only_and_empty_files() -> None:
    assert [e.code for e in parse_roster_csv("学号,姓名\n").errors] == ["no_data_rows"]
    assert [e.code for e in parse_roster_csv("").errors] == ["empty_file"]
    assert [e.code for e in parse_roster_csv("\n\n  \n").errors] == ["empty_file"]


def test_collects_all_row_errors_with_file_line_numbers() -> None:
    text = "\n".join(
        [
            "学号,姓名,座号",  # 1
            "S1,甲,1",  # 2 ok
            ",乙,2",  # 3 学号缺失
            "S3,,3",  # 4 姓名缺失
            "S4,丁,x" + "9" * 30,  # 5 座号过长
            "S5,戊\x07,1",  # 6 控制字符
            "S1,己,1",  # 7 学号重复，指向第 2 行
            "S6,庚,1",  # 8 ok
        ]
    )
    result = parse_roster_csv(text)
    assert _codes(result) == [
        (3, "studentNo", "required"),
        (4, "name", "required"),
        (5, "seatNumber", "too_long"),
        (6, "name", "invalid_char"),
        (7, "studentNo", "duplicate_student_no"),
    ]
    for error in result.errors:
        assert error.message.startswith(f"第 {error.line} 行：")
    assert "第 2 行" in result.errors[-1].message
    assert [r.student_no for r in result.rows] == ["S1", "S6"]


def test_blank_lines_are_skipped_but_counted_for_line_numbers() -> None:
    result = parse_roster_csv("学号,姓名\n\nS1,甲\n,,\n,乙\n")
    assert [r.line for r in result.rows] == [3]
    assert _codes(result) == [(5, "studentNo", "required")]


def test_quoted_multiline_field_is_invalid_char_and_line_tracks_physical_lines() -> None:
    result = parse_roster_csv('学号,姓名\nS1,"甲\n乙"\nS2,丙\n')
    assert _codes(result) == [(2, "name", "invalid_char")]
    assert [(r.line, r.student_no) for r in result.rows] == [(4, "S2")]


def test_quoted_commas_and_escaped_quotes() -> None:
    result = parse_roster_csv('学号,姓名\nS1,"张,三"\nS2,"a""b"\n')
    assert [r.name for r in result.rows] == ["张,三", 'a"b']


def test_length_limits_are_inclusive() -> None:
    ok = parse_roster_csv(f"学号,姓名,座号\n{'1' * 40},{'名' * 40},{'2' * 20}\n")
    assert ok.errors == []
    bad = parse_roster_csv(f"学号,姓名,座号\n{'1' * 41},{'名' * 41},{'2' * 21}\n")
    assert [(e.field, e.code) for e in bad.errors] == [
        ("studentNo", "too_long"),
        ("name", "too_long"),
        ("seatNumber", "too_long"),
    ]


def test_row_limit() -> None:
    body = "".join(f"S{i},学生{i}\n" for i in range(MAX_ROWS))
    assert parse_roster_csv("学号,姓名\n" + body).errors == []
    over = parse_roster_csv("学号,姓名\n" + body + "SX,多余\n")
    assert [e.code for e in over.errors] == ["too_many_rows"]
    assert over.rows == []


def test_unclosed_quote_is_reported() -> None:
    result = parse_roster_csv('学号,姓名\nS1,"甲\n')
    assert [e.code for e in result.errors] == ["malformed_csv"]


def test_whitespace_is_trimmed() -> None:
    result = parse_roster_csv("学号,姓名,座号\n  S1 , 甲 , 3 \n")
    assert (result.rows[0].student_no, result.rows[0].name, result.rows[0].seat_number) == ("S1", "甲", "3")
