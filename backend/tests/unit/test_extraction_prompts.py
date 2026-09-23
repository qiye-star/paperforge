"""提示词的四个必须覆盖点是逐条勾选的验收物（docs/rebuild/08 §3.1）。"""
from jianti_domains.ingestion.prompts import SYSTEM_PROMPT, build_user_text, page_label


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
