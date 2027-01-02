# 共享资料的本地语义补查

精确检索和既有排序均无命中时，允许对项目内已授权的共享文档补查。快速定位、审批及对比类问题沿用原路径。个人资料、GitLab 正文和工具结果不进入本索引。查询只在本机计算，不向外部供应商发送问题或证据。

V1.2 双槽重建及跨索引切换见[运维说明](index-rollout.md)。下文的空间标识为配置值，使用备用槽时实际存储标识追加 `-v2`。

## 启用和回退

1. 在已有 pgvector 的项目 PostgreSQL 上运行含 V10 的版本。H2 兼容库不建立向量表。先在隔离环境使用有许可的 UTF-8 文本词向量，首行为词数和维度，后续每行是一个词和各维度分量，以空白分隔。最多 256 MiB、4096 维，大小写折叠后词项唯一。部署前核对词表常驻内存。适配器按最长词匹配并累加归一化词向量，未登录词跳过。
2. 仅设置 SEMANTIC_MODEL_FILE 文件路径，可选 SEMANTIC_CHUNK_SIZE（64 至 384 个 UTF-16 单元）。此时只建不读。后台按已提交的发布代次分批建索引，独立于关键词消息的发送、消费和确认。每个版本连同回执在同一事务写入，过期代次失效并清理。可并存新旧空间，原哈希表不变。
3. 取启动日志中的空间标识（文件 SHA-256、维度、分块策略版本和子块上限）。把下列查询的占位符替换成标识。确认待完成数为零，核对有向量的版本比例和抽样结果。没有命中词的文档只保存构建回执。上线前在隔离实例指定同一标识试读，复验中文改写、跨语言、误召回、撤权和旧版链接。生产实例通过 SEMANTIC_ACTIVE_SPACE 明确选择已验证空间。文件或策略改变后旧标识不能开启新空间。读时按项目、版本、代次、正文摘要及授权位置复核，缺失回执时保留原检索。
4. 回退时清空 SEMANTIC_ACTIVE_SPACE，停建同时清空 SEMANTIC_MODEL_FILE，重启服务。可恢复原文件、分块尺寸和标识读原空间。链接仍按文档版本和原文起止位置读取。先部署 V10 再部署会话整理 V11。

```sql
select count(*) as versions,
       count(*) filter (where b.complete is not true) as pending,
       count(*) filter (where exists (
           select 1 from semantic_chunk c where c.space_id=b.space_id and c.event_id=b.event_id
       )) as covered
from keyword_outbox k
join delivery_document_version v on v.document=k.document and v.number=k.version_number
left join semantic_build b on b.event_id=k.event_id and b.space_id='<space>'
where not k.obsolete and not v.withdrawn;
```

## 验证与限制

配置 PG_BIN 指向含 initdb、pg_ctl 和 vector 扩展的 PostgreSQL 安装 bin 目录，并提供 psycopg 3，运行 `python tests/31-semantic.py target/manual-workspace-0.1.0.jar`。使用本机端口 28931、28932 和 target 下的一次性数据库，不连接已有业务库。

B12 在本地 pgvector 0.8.6 上，合成的“原路退回”和“reimburse”两项，哈希基线 0/2，三维词表 2/2 回到退款原文。切换至二维、子块从 384 改为 96 后，旧空间不能混读，重建后旧链接保持可用。另测严格选材、跨项目、非成员、父块边界、撤回清理及关闭后的错误码精确检索。

未提供获准使用的本地中文或多语言预训练权重，未调用真实模型。合成数据只验证链路，不能据此估计实际召回率。0.55 余弦阈值和分块上限为保守工程参数，需按授权语料校准。每版最多 512 个子块，超限不读该批语义结果。父块不跨标题、段落、识别出的独立接口、需求或用例，最多 960 个 UTF-16 单元。单次最多检查 16 个共享版本，超限保留原检索，最多返回 6 个父块。索引使用限定范围的 pgvector 精确距离查询，大库延迟和真实词表内存待测。
