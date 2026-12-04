# clangd decision-forest 补全执行流 → 两个 MCP 的排名/融合设计

> 来源：deepseek-flash 只读子代理（llvm-project sparse checkout，clangd 源码）。
> 本文件是设计输入（待与 TSP / Rust 下沉合并定稿）。**核心价值在「分阶段漏斗」的可迁移原则，不是决策森林模型本身。**

## 1. clangd 补全真实执行流（已确认，源码行号）

关键修正：**不是「启发式初排 → decision-forest 精排」串行级联**。源码里 `RankingModel` 是 `{ Heuristics, DecisionForest }` **二选一可替换**（`CodeComplete.h:147-152`、`CodeComplete.cpp:2076-2103` 是 switch 不是级联）。

真正的漏斗四道闸门（全程一趟流式，内存 O(N)）：

1. **结构过滤**：`includeSymbolFromIndex` 按语义上下文白名单。
2. **索引内便宜代理分 TopN**：`MemIndex.cpp:48` `FuzzyScore × log(References)`——只服务本层，不外传。
3. **名字匹配门（最大淘汰器）**：`CodeComplete.cpp:2123-2126` fuzzy 不中直接 `return`，任何特征合并之前就丢弃。
4. **有界 TopN 小根堆**：`Quality.h:188-226` 打分+裁剪同趟完成，淘汰即置 `Incomplete`（→ LSP `isIncomplete`）。

评分：启发式 = 纯乘性链 `Total = Quality × Relevance`（`Quality.cpp:534`）；DecisionForest = 把模型输出 `pow(Base=1.3, Evaluate)` 指数化压回乘性空间再 `× NameMatch`（`DecisionForest.cpp:78-91`）。`ExcludingName = Total / NameMatch` 剥离名字因子交给下游重算（`CodeComplete.cpp:2089-2092`）。

## 2. 六条可迁移原则

| # | 原则 | clangd 出处 | 价值 |
|---|---|---|---|
| P1 | 信号结构体**中立默认** + 多源 merge | `Quality.h:51-53` | 最高：数据源缺失 ≠ 数据源说不好 |
| P2 | provenance 只记录不评分 | `CodeComplete.cpp:2127-2174`（features.json 无 origin 项） | 最高：来源不该带先验权重 |
| P3 | 一趟流式 + 有界 TopN，内存 O(N) | `Quality.h:188-226` | 避免全量物化再排序 |
| P4 | 早期硬门先于昂贵特征 | `CodeComplete.cpp:2123-2126` | 本地当前缺这一层 |
| P5 | 物化延后，只对幸存者做贵操作 | `:1883-1893` | 文档/签名/snippet 是大头 |
| P6 | 降级是特征级而非流程级 | `runWithoutSema` 走同一 mergeResults+TopN | 对应「无模型三件套」 |
| P7 | 便宜代理分只在本层内用，不外传 | `index/Symbol.cpp:31` | 粗筛可粗糙，只要只决定谁进下一层 |
| P8 | 粗筛宽度按「精排后可能翻盘」留余量 | `FindSymbols.cpp:430-436` limit×5 | |

## 3. 迁移到 code-graph（融合仲裁改「评分」而非「开关」）

现状问题：`definition` 是「LSP 非空就丢 graph」两级开关（`runtime.mjs:109-115`）；`findByName` 无排序无裁剪；`references` LSP 与 graph 原样并置不对账。

建议四层漏斗：**L0 结构门（kind 兼容/workspace 内/同名同实体）→ L1 粗排（nameExact/namePrefix/pathDistance/sameFileAsQuery，全部零额外 IO）→ L2 精排（`inDegree`/`callInDegree`/`isImportedByQueryFile`——`_inIndex` 已免费存在只差暴露）→ L3 有界 TopN + `hasMore`**。

- LSP 优先降级为 L1 弱权重（如 ×1.3），不做硬门槛（否则 LSP 只给声明不给定义时退化）。
- `references` 双源改成**对账**：`(file,line)` 对齐产出 `agreement: both|lsp-only|graph-only`——一致性即置信度（对应 clangd 的 `NSemaAndIndex`）。

## 4. 迁移到 lsp-actions

- **completion 现状**：`fuseLocations` 对 completion/hover/signature_help 原样 pass-through，多 server 拼数组不排序不去重；`priority` 从未进结果。→ **把上游 `sortText` 当已完成精排对待，不重排**；改为「归一化 → 分级去重（exact/weak bundle 合并）→ 主序 server priority + 次序 serverSortText → 分量暴露 `score`+`localScore`」。
- **codeAction 去重有误合并风险**：键 `${kind}\0${title}` 会误合并同 title 不同 range、漏合并改措辞等价 action。→ 三级：exact(kind+title+editRanges) / near(kind+normalizedTitle+startLine) / 原样。
- **diagnostics**：可加 `severity × serverPriority`，但按 P2 不要无据给 server 先验权重。

## 5. 无模型三件套的降级阶梯（照 clangd 范式）

```
Tier 0（默认，零依赖）: L0 门 + L1 粗排 + L3 TopN           —— 纯确定性
Tier 1（有 graph）:     + L2 结构统计特征（inDegree 等）      —— 仍确定性
Tier 2（有 decision）:  特征喂模型，pow(Base,p) 压回乘性空间  —— ≡ DecisionForest
Tier 3（有 embedding）: 仅扩大召回候选集，不进分数             —— ≡ SpeculativeFuzzyFind
```

**Tier 之间同级可替换，不是级联**。三件套为空时落到启发式乘性链，不要返回「未排序」。

## 6. 不建议迁移

19 维特征语义（依赖 AST/Sema）、`Base=1.3` 常数（绑定训练数据）、300 树推理（本地候选量级远小于 clangd 索引）、索引层 `log(References)` 代理分（本地 `_inIndex` 免费且准确）。

## 7. 最值得优先做的三件事（收益/成本排序）

1. `code-graph`：把 `_inIndex.size` 暴露为 `inDegree` 特征接入排序（数据已免费存在）。
2. `lsp-actions`：停止 completion pass-through，改「server sortText 主序 + bundle 合并 + 分量暴露」。
3. 两侧统一 `TopN + hasMore`（现在全量返回，`find_symbol` 大仓失控）。

## 8. 未覆盖/不确定

pathDistance 公式需按仓库结构调；`SpeculativeFuzzyFind` 完整实现未考察；所有迁移建议未实测收益——建议先做第 7 节第 1 项，用真实仓库对比 top-5 命中率再定。
