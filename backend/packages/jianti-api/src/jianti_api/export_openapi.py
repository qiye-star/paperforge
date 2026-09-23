"""导出 OpenAPI schema：``uv run python -m jianti_api.export_openapi [--out PATH]``。

四个决定都是承重的，删掉任何一个都会在某个环境下悄悄产出错误结果：

1. **写 ``sys.stdout.buffer``，永远不用 ``print()``。** 这台机器上 ``sys.stdout.encoding``
   在管道场景下是 ``gbk``；``print("拣题 API")`` 早就是乱码，任何 GBK 编不出的字符
   （生僻字、某些符号）会直接抛 ``UnicodeEncodeError``。写字节，不经过文本层的编码猜测。
2. **``sort_keys=True``。** ``components.schemas`` 的键序来自 Pydantic 内部的 ref 收集顺序，
   不是契约的一部分，换个 Pydantic 小版本就可能变。契约漂移检查（``make contract-check``）
   完全建立在"两次导出字节相同"这个假设上，不排序就是一个假契约。
3. **``ensure_ascii=False``。** 与 ``jianti_adapters.db.engine`` 的 JSON 序列化器一致，中文
   summary/title 在 diff 里保持可读，而不是一串 ``\\uXXXX``。
4. **``--out`` 走临时文件 + ``os.replace``，不是 shell 的 ``>`` 重定向。** ``>`` 在命令**开始
   执行前**就会截断目标文件；如果这次导出中途抛异常，Makefile 的下一步（读取这个文件生成 TS
   类型）会对着一个 0 字节文件工作，报出一个和真实问题毫不相关的巨大 diff。``os.replace`` 是
   同文件系统内的原子操作，失败时旧文件原封不动留着。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from collections.abc import Sequence
from pathlib import Path


def render() -> bytes:
    from jianti_api.main import app  # 延迟导入：触发整个 app 装配，只在真正要导出时才付这个代价

    schema = app.openapi()
    return json.dumps(schema, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8") + b"\n"


def _write_atomically(path: Path, data: bytes) -> None:
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=directory, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp_name, path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=None, help="写入这个文件（原子替换），默认写 stdout")
    args = parser.parse_args(argv)

    data = render()
    if args.out is None:
        sys.stdout.buffer.write(data)
    else:
        _write_atomically(args.out, data)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
