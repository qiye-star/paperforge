"""任务定义。

extraction（识题，见 docs/rebuild/08、08b——``extract_document``/``dispatch_tick``
已在 stage 08 T14 落地,分别是 `extraction.py`/`dispatch.py`）、
grading（AI 批改，复用识题的租约状态机，见 docs/rebuild/13——尚未开始）。

子模块直接被 `jianti_worker.settings.WorkerSettings`/测试 import（如
``from jianti_worker.tasks.dispatch import dispatch_tick``），这个包本身不重新导出——
不需要一层没有实际内容的 re-export。
"""
