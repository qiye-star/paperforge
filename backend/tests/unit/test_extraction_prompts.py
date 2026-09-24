"""提示词的四个必须覆盖点是逐条勾选的验收物（docs/rebuild/08 §3.1）。"""
from jianti_domains.enums import ExtractionVariantSource
from jianti_domains.ingestion.manifest import build_manifest
from jianti_domains.ingestion.prompts import (
    SYSTEM_PROMPT,
    VERIFY_SYSTEM_PROMPT,
    build_user_text,
    build_verify_user_text,
    page_label,
)
from jianti_domains.ingestion.schema import ParseResult

from ._extraction_factories import parsed_question, parsed_section


def test_prompt_covers_the_four_mandatory_points() -> None:
    assert "分节" in SYSTEM_PROMPT and "题号在节内" in SYSTEM_PROMPT       # 1 先识别文档分节
    assert "考情" in SYSTEM_PROMPT and "不是题目" in SYSTEM_PROMPT         # 2 非题目内容不提取
    assert "模拟题" in SYSTEM_PROMPT and "单独成节" in SYSTEM_PROMPT       # 3 模拟题单独成节
    assert "图形标注" in SYSTEM_PROMPT and "故此题选" in SYSTEM_PROMPT     # 4 答案可能只在图注/解析


def test_prompt_keeps_the_legacy_table_and_bbox_rules() -> None:
    assert "kind=table" in SYSTEM_PROMPT and "multicolumn" in SYSTEM_PROMPT
    assert '"bbox":{"x"' in SYSTEM_PROMPT and "数组" in SYSTEM_PROMPT
    assert "optionKey" in SYSTEM_PROMPT and "role=option" in SYSTEM_PROMPT


def test_prompt_declares_the_v5_event_order() -> None:
    assert '"event":"meta"' in SYSTEM_PROMPT and '"sections"' in SYSTEM_PROMPT
    assert '"event":"question"' in SYSTEM_PROMPT and '"sectionLabel"' in SYSTEM_PROMPT
    assert '"event":"done"' in SYSTEM_PROMPT
    assert "needsHumanReview" not in SYSTEM_PROMPT      # v5 删掉了它，见事件协议一节


def test_user_text_lists_every_page_dimension() -> None:
    text = build_user_text(file_name="2020答案.pdf", page_count=2,
                           page_sizes=((1, 595, 842), (2, 595, 842)), text_layers=None)
    assert "2020答案.pdf" in text and "第1页 595×842" in text and "第2页 595×842" in text


def test_page_label_matches_legacy_wording() -> None:
    assert page_label(4) == "下面是原试卷第 4 页："     # lib/model-protocols.ts:73,99,122


# ── 08b 第二阶段：清单驱动核实协议的提示词 ─────────────────────────────────────


def test_verify_prompt_declares_confirm_correct_not_visible_actions() -> None:
    assert "confirm" in VERIFY_SYSTEM_PROMPT
    assert "correct" in VERIFY_SYSTEM_PROMPT
    assert "not_visible" in VERIFY_SYSTEM_PROMPT
    assert '"event":"verify"' in VERIFY_SYSTEM_PROMPT and '"manifestId"' in VERIFY_SYSTEM_PROMPT


def test_verify_prompt_declares_extra_and_done_events() -> None:
    assert '"event":"extra"' in VERIFY_SYSTEM_PROMPT and '"question"' in VERIFY_SYSTEM_PROMPT
    assert '"event":"done"' in VERIFY_SYSTEM_PROMPT


def test_verify_prompt_does_not_ask_the_model_to_self_count() -> None:
    """08b 第二阶段要解决的正是这个问题——新协议下模型不再需要自报一个后续必须精确
    对上的总数，见 manifest.py 模块 docstring 的背景说明。"""
    assert "questionCount" not in VERIFY_SYSTEM_PROMPT
    assert "不需要自己数一共有多少道题" in VERIFY_SYSTEM_PROMPT


def test_verify_prompt_reuses_the_shared_content_fidelity_rules() -> None:
    """复用 _ANSWER_AND_ASSET_RULES——与旧协议共享同一套表格/bbox/图片选项规则，
    不是重新写一遍容易漂移的平行文案。"""
    assert "kind=table" in VERIFY_SYSTEM_PROMPT and "multicolumn" in VERIFY_SYSTEM_PROMPT
    assert '"bbox":{"x"' in VERIFY_SYSTEM_PROMPT
    assert "optionKey" in VERIFY_SYSTEM_PROMPT and "role=option" in VERIFY_SYSTEM_PROMPT


def test_verify_user_text_serializes_every_manifest_item_by_id() -> None:
    manifest = build_manifest(
        ParseResult(
            source=ExtractionVariantSource.TEXT,
            content_kind=None,
            sections=(parsed_section(1, "英语部分"),),
            questions=(
                parsed_question(section_label="英语部分", number="1", stem="第一题题干"),
                parsed_question(section_label="英语部分", number="2", stem="第二题题干"),
            ),
        )
    )

    text = build_verify_user_text(
        file_name="2020答案.pdf",
        page_count=2,
        page_sizes=((1, 595, 842), (2, 595, 842)),
        manifest_items=manifest.items,
    )

    assert "2020答案.pdf" in text and "第1页 595×842" in text
    assert '"manifestId":"s1-q1"' in text and "第一题题干" in text
    assert '"manifestId":"s1-q2"' in text and "第二题题干" in text


def test_verify_user_text_handles_an_empty_manifest() -> None:
    text = build_verify_user_text(
        file_name="empty.pdf", page_count=1, page_sizes=((1, 595, 842),), manifest_items=()
    )

    assert "empty.pdf" in text
