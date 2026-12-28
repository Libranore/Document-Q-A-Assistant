# 01 识别可并行的任务

Status: ready-for-agent
Blocked by: None (can start immediately)

兼容已有任务格式。核对七批依赖顺序、状态、验收记录和任务之间的文件与资源冲突。缺失状态、引用不存在的前置任务、循环和歧义输入需报错。沿用项目规则，无前置时可省略 Blocked by 字段。
