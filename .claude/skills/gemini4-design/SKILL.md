---
name: gemini4-design
description: 用 Google Antigravity 的 Gemini 4 Carbon 设计产品界面、完整整屏方案和可点击交互。当用户点名 Gemini 4、Carbon、Antigravity，或要求复用此流程做产品设计、既有 UI 优化、方案评审及选定后落地时使用。适用于小程序、移动 App、Web 和桌面应用。
---

# Gemini 4 产品界面设计

## 先看正在使用的产品

读取当次任务的真实页面清单、主流程、设计规范、当前整屏截图与原始角色或品牌资产。看清用户是谁、要做的动作、已经认可的部分。如果是改版，先列出需要保留的视觉与导航特征。使用项目已有的 taste/design 规范，缺少时再从现有产品提炼。提供给模型的参考目录只放获准用于设计的文件和匿名示例。

词途 B 的参考经验是保留白底、明绿立体主按钮、蓝色播放键、原始高清小航与统一的微信返回位置。路线要连接真实的学习节点，每段可看出前进方向。让当前单元、下一站、完成后的前移动作都能被孩子看见。这些是词途项目约定，其他产品从自己的品牌出发。

## 指定本轮实际使用的模型

1. 用户指定 Codeg 路由时，用 codeg-mcp 的 `delegate_to_agent` 和对应的 `agent_type`（Google Antigravity 为 `antigravity`）。在委派说明中写明模型和参考资料，要求返回设计正文及可核验的会话回执。仅指定代理名称无法确定底层模型。
2. 在 Antigravity 执行端用 `agy models` 查当前可用模型。用户指名 Carbon 时匹配确切型号，以下例子使用 `gemini-4-carbon-high`。如果型号不可用，告知实际可用型号，让指定者决定是否更换。使用任务级参数即可。
3. 在专用临时目录中运行。下例中的 `brief.md` 写明目标、输入文件名、必须保持的约束、核心动作和所需输出，`reference/` 是可读参考目录。

```bash
agy models
agy --model gemini-4-carbon-high --disable-slash-commands \
  --settings '{"permissions":{"allow":["read_file(*)"]}}' \
  --print-timeout 15m --output-format json --add-dir "$PWD/reference" \
  < brief.md > result.json
```

4. 运行本技能同目录下的回执核验器。例子中从技能目录启动，运行目录由调用者传入。它从结果中的 `conversation_id` 找回**同一会话**的 transcript，核对已完成的 `PLANNER_RESPONSE.model` 和非空设计正文。日志中的请求参数、CLI 退出码或代理自述不足以证明实际模型。非默认实例用 `--brain-dir` 指向该实例的真实会话目录。只分享规格和精简回执，原始日志与 transcript 留在本机。

```bash
python3 scripts/verify_agy_receipt.py --result "$run_dir/result.json" \
  --expected-model gemini-4-carbon-high \
  --out-response "$run_dir/design.md" --out-receipt "$run_dir/receipt.json"
```

## 按交付物设计并验收

- 用户要多个方案时，让每个方案在同一套真实任务、同一屏幕尺寸、同一组匿名样例上回答不同的设计问题。明确标出哪些是示例数据。方案数量、输出格式、屏数以实际需求为准。
- 用户要完整版评审时，每套覆盖完整页面、实际入口和主任务链。提供可点的原型或逐屏可阅的整套图，可在手机上单独看一套。展示从首次进入、操作、反馈到返回的路径，包括会实质影响使用的空态、失败重试和完成状态。做并排对照时保持视口一致。
- 验收时实际点一次关键路径，检查文字换行、角色像素尺寸、窄屏、系统胶囊和底部安全区、动态效果以及返回归属。浏览器原型与目标平台各自验收。
- 用户已选定方案或要求直接落地时，把交互接入真实组件和数据。进度、周报与奖励从已有数据源计算，在目标平台验证前进、返回、重试及已有用户记录。用户要求体验时交付可打开的预览入口，并说明有效期和实测环境。
