"""``ParsedImage`` 必须能带出 ``SYSTEM_PROMPT`` 五字段强约束里的 kind/label——

``jianti_adapters.db.models.bank.QuestionAsset`` 的同名列都是 NOT NULL（``label`` 还有一个
容易掩盖问题的默认值「题图」），漏了这两个字段，模型的真实输出会在落库前悄悄丢失。
"""
from jianti_domains.enums import AssetKind
from jianti_domains.ingestion.schema import ParsedImage


def test_parsed_image_kind_and_label_round_trip() -> None:
    img = ParsedImage(
        image_id="i1",
        page_number=1,
        x=10.0,
        y=10.0,
        width=20.0,
        height=15.0,
        kind=AssetKind.FIGURE,
        label="几何图",
    )
    assert img.kind is AssetKind.FIGURE
    assert img.label == "几何图"


def test_parsed_image_kind_and_label_default_to_none() -> None:
    img = ParsedImage(image_id="i2", page_number=1, x=0.0, y=0.0, width=10.0, height=10.0)
    assert img.kind is None
    assert img.label is None
