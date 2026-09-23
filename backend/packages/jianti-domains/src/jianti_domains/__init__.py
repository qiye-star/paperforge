"""jianti-domains：业务规则的唯一归属地。零 IO、零框架依赖，只允许依赖 jianti-core。

六个领域子包（identity/ingestion/bank/papers/teaching/billing）互不 import；
跨领域协作由 jianti-api / jianti-worker 的应用服务编排。见 backend/packages/jianti-domains/CLAUDE.md。
"""
