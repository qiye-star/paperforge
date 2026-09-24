"""降级判定——docs/rebuild/08b §八的 4 种情况，每种至少一个用例。"""

import pytest

from jianti_domains.enums import AssetSource
from jianti_domains.ingestion.degrade import (
    garbled_character_ratio,
    is_full_page_scan,
    resolve_image_source,
    should_degrade_to_vision_single,
)


class TestShouldDegradeToVisionSingle:
    def test_healthy_document_does_not_degrade(self) -> None:
        text = "正常的文字层内容。" * 50
        assert should_degrade_to_vision_single(text=text, page_count=5, question_count=20) is False

    def test_no_text_layer_scanned_document_degrades(self) -> None:
        """全卷文字字符数 < 100 —— 无文字层（扫描件）。"""
        assert should_degrade_to_vision_single(text="仅有少量文字", page_count=10, question_count=0) is True

    def test_low_question_number_hit_density_degrades(self) -> None:
        """题号命中密度低于每页 0.3 —— 文字层质量差（分栏/表格打乱了阅读顺序等）。"""
        text = "正常的文字层内容。" * 50
        # 10 页只解析出 2 道题：密度 0.2 < 0.3。
        assert should_degrade_to_vision_single(text=text, page_count=10, question_count=2) is True

    def test_garbled_text_degrades(self) -> None:
        """乱码字符占比 > 20% —— 文字层质量差（字体映射错乱/残缺 OCR）。"""
        text = "正常文字" + "￾" * 20  # 4 个正常字 + 20 个乱码字符，占比 83%
        assert should_degrade_to_vision_single(text=text, page_count=1, question_count=1) is True

    def test_zero_pages_degrades(self) -> None:
        """没有页面就没有可信的密度分母——防御性地判定降级，不是文档规定的第 5 种情况，
        而是密度计算本身不能除以零。
        """
        assert should_degrade_to_vision_single(text="随便什么文字", page_count=0, question_count=0) is True

    def test_exact_density_threshold_does_not_degrade(self) -> None:
        """密度恰好等于阈值（不低于）不该降级——``< 0.3`` 是严格小于。"""
        text = "正常的文字层内容。" * 50
        assert should_degrade_to_vision_single(text=text, page_count=10, question_count=3) is False

    def test_exact_garbled_threshold_does_not_degrade(self) -> None:
        """乱码占比恰好等于阈值（不超过）不该降级——``> 0.2`` 是严格大于。

        总长度必须先满足 100 字以上（否则会先撞上"无文字层"那条规则），
        80 个正常字 + 20 个乱码字符，总长 100，占比恰好 0.2。
        """
        text = "正常文字" * 20 + "￾" * 20
        assert should_degrade_to_vision_single(text=text, page_count=1, question_count=1) is False


class TestGarbledCharacterRatio:
    def test_empty_text_is_clean(self) -> None:
        assert garbled_character_ratio("") == 0.0

    def test_normal_whitespace_not_counted_as_garbled(self) -> None:
        assert garbled_character_ratio("正常\n文字\t内容　继续") == 0.0

    def test_replacement_character_counts_as_garbled(self) -> None:
        assert garbled_character_ratio("正�") == pytest.approx(0.5)


class TestImageSource:
    def test_vector_image_without_xobject_falls_back_to_rendered_crop(self) -> None:
        """矢量图：无 paintImageXObject 但视觉认为有图——走 rendered_crop。"""
        result = resolve_image_source(has_xobject=False, image_area_ratio=0.1)
        assert result is AssetSource.RENDERED_CROP

    def test_full_page_scan_falls_back_to_rendered_crop_even_with_xobject(self) -> None:
        """整页一张大图（扫描）：单图面积 > 页面 80%——即使有 XObject，该页图片也不提取，
        走视觉 bbox 估算 + 渲染裁剪。
        """
        result = resolve_image_source(has_xobject=True, image_area_ratio=0.85)
        assert result is AssetSource.RENDERED_CROP

    def test_normal_xobject_image_uses_pdf_xobject_source(self) -> None:
        """正常情况：有 XObject 且不是整页扫描——优先从 PDF 直接提取（决策 19）。"""
        result = resolve_image_source(has_xobject=True, image_area_ratio=0.15)
        assert result is AssetSource.PDF_XOBJECT

    def test_full_page_scan_threshold_is_exclusive(self) -> None:
        """面积恰好等于 80% 不算整页扫描——``> 0.8`` 是严格大于。"""
        assert is_full_page_scan(0.8) is False
        assert is_full_page_scan(0.80001) is True
