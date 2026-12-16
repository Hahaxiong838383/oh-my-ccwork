# k12-textbook

从「智慧中小学」取出人教版离线教材，按作业规格出填空小条。

## 当前状态

- 阶段：首轮已交付，可复用同一条流水线做下一本
- 2026-08-29：人教版《义务教育教科书·地理八年级上册》→ A4 小条 8 份 + 答案
- 成品在 `~/Downloads/`，**不进 git**（教材版权 + 体积）

## 本轮产物

| 文件 | 位置 |
|------|------|
| 教材 PDF | home-studio / Air：`~/Downloads/义务教育教科书·地理八年级上册-人教版.pdf` |
| 学生卷 | `~/Downloads/地理小条-八年级上册-8份-A4.pdf`（A4，8 页） |
| 答案 | `~/Downloads/地理小条-参考答案-A4.pdf` |
| 生成器 | `scripts/make_a4_xiaotiao.py` |

## 规格（已定）

- A4，一页正好 30 题
- 一题一个空，一题一行
- 表头按作业样例：`8.x 主题①` + 姓名 / 班级 / 日期 / 出题人
- 覆盖八年级上册第一、二章：疆域 / 人口（含民族）/ 地形 / 气候，各 2 份

## 取书流程（已跑通）

1. Air USB 连手机，ADB 看当前页：`com.eduyun.app.factory.ykt`
2. logcat 拿 `contentId` 与离线 `localPdfPath`
3. 应用私有目录无 root 拉不出来；用同一资源的国家平台 CDN 拉同体积 PDF
4. 读教材第一、二章原文出题，不要凭记忆编数字

## 给其他引擎

- Air SSH / ADB 真值在 `0-System/memory-items.md`：`[project/设备网络]`、`[feedback/Air组网VIP不能当SSH入口]`
- 不要 SSH `10.10.10.31:22`
- 不要把教材 PDF 或小条成品 commit 进 mycc

## 下一步

- [ ] 下一本教材：重复「ADB 当前页 → contentId → CDN → A4 小条」
- [ ] 需要时把生成器收成可喂 JSON 题库的脚本，避免每本手改 Python
- [ ] 出题人栏若要印学生姓名，改表头再出一版
