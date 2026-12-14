# Testing Guide - New Data Model

這份文件說明如何測試新的 Scenario-Centric 資料模型和 API。

## 前置條件

1. **MongoDB 必須正在運行**
   ```bash
   # 確認 MongoDB 狀態
   mongosh --eval "db.adminCommand('ping')"
   ```

2. **環境變數設定**
   ```bash
   # 確保 .env 或 .env.local 包含
   MONGODB_URI=mongodb://localhost:27017/pd-dev
   ```

## 執行單元測試

### 執行所有後端測試
```bash
npm test
```

### 執行特定測試檔案
```bash
npm test backend/__tests__/new-data-model.test.js
```

### 執行測試並顯示詳細輸出
```bash
npm test -- --reporter=verbose
```

## 測試涵蓋範圍

### 1. Scenario Model Tests
- ✓ UUID 主鍵生成
- ✓ Virtual field (completionRate) 計算
- ✓ 原子操作 (atomic responseCount increment)

### 2. Session Model Tests
- ✓ 作為 Scenario Container 的建立
- ✓ Virtual populate scenarios

### 3. Manual Mode Integration
- ✓ createManualSession 完整流程
- ✓ 不同 edge count 的處理 (k=1, k=2, k=3)

### 4. Batch Mode Integration
- ✓ createBatchSessions 完整流程
- ✓ SessionGroup 建立和管理
- ✓ Mode 偵測 (batch vs manual)

### 5. Unified Survey Flow
- ✓ startSurvey: 建立 submission
- ✓ saveSurveyAnswer: 儲存答案 + 更新 responseCount
- ✓ completeSurvey: 完成調查 + 更新 submissionCount
- ✓ Session full gate 檢查

### 6. Updated Submission Schema
- ✓ scenarioId 為 String UUID
- ✓ participantId 支援 (Mixed Mode)

### 7. 配對場次與報名代碼 (REQ-420, Phase 68)
`npm test backend/__tests__/paired-sessions.test.js`（28 項，in-memory MongoDB）
- ✓ 建立配對：兩場次 國國+國民（或 民民+民國）、同一題庫位置 `poolIndex` = 同一題；僅管理員
- ✓ 代碼狀態依序判定：INVALID → DEVICE_USED → VOIDED → DONE → RESUME → OTHER_IN_PROGRESS → SECOND → FIRST；大小寫／空白／連字號不影響；未過 Turnstile 不判定也不記錄
- ✓ 綁定 = 場次 × 裝置；同碼可換裝置續答（同一 submission）；同裝置可接著做另一場次
- ✓ 第二次 = 第一次的同一組題、順序重新洗牌；第一次分配「預期配對數最少」的題
- ✓ 逾期（回訪期限）與作廢代碼的題目優先重新分配；suggested／progress 計算
- ✓ 兩場次各自收滿（Phase 78，REQ-420.24）：只做一次的作答計入該場次；逾期或作廢代碼已完成的場次照算、未完成的場次釋出；progress 每場次各一個數字（每題以 target 為上限，不超過 100%）；各場次自己到 100% 才 completed
- ✓ 配對場次結束時不需輸入代碼（開始時已寫入）；非配對場次仍需要
- ✓ 刪除任一場次 = 刪除整組配對；失敗嘗試 90 天 TTL

E2E（`npm run test:e2e`，PC 與手機各跑一次；Phase 69 起整段旅程都在配對場次上跑，設定頁只剩配對，REQ-420.38）：設定頁只見配對（無 Single session／Partner Node）→ UI 建立國民黨配對、下載代碼 → A 在國國連結：錯誤代碼（EC-16）、小寫加空白的代碼 → intro（EC-1）→ 5 題（含存檔失敗重試）→ 直接到 debrief（無代碼步驟）→ 問卷、Email（EC-2）、送出失敗重試 → B 中途離開 → C：intro 中離開、重新整理、關分頁回來續答、上一頁（EC-3…6）→ C 完成後回來：自己的代碼「您已參與本實驗」、另一碼「此代碼無法再參與」（狀態 DEVICE_USED；EC-7、EC-18）→ A 換裝置：國國「您已參與本實驗」且 API 拒絕（EC-8）；國民第二次、中途離開、第三裝置續答（EC-17）；B 的代碼在國民「請先用原連結完成實驗」（EC-20）→ 付款清單、代碼面板、C 標記無效後離開清單且代碼作廢（「此代碼無法再參與」，狀態 VOIDED；EC-22）、Add Codes、代碼的 Email／Notes 存檔、錯誤 Email 被拒、代碼 CSV 帶出兩欄（REQ-420.41）、Valid 表 A 的 Failed attempts 次數＝資料庫依裝置或代碼連結的筆數且為橘色、C 為紅色、展開列出 ZZZZ-ZZZZ 與 DONE、研究 CSV 的 Failed Attempts／Reasons 與資料庫一致（REQ-420.42）、回訪期限固定 14 天（設定頁與面板都沒有輸入或 Save）、兩場次 CSV 新欄位 → 民進黨配對（民民＋民國），國民黨代碼被拒（EC-21）、先做民國 → Firefox、未知連結（EC-10、EC-11）→ API 濫用含無代碼／未知代碼開始（EC-12）→ 從列表與場次頁刪除配對（EC-15）→ 兩場次各自收滿（Phase 79，另建一組 target 1 的配對「E2E own target」，受試者走 API、結果在後台頁面與資料庫比對）：4 組代碼只做國國 → 國國 100% completed、國民 0% active、列表兩條進度條、已收滿的國國仍收新代碼（EC-23）；代碼 1 做完兩次後其國國作答被標為無效 → 代碼作廢、國民仍算 27%、國國回到 active、下一位第一次參與者拿到全部缺額題（EC-25）；把完成時間往前移 15 天 → 4 組逾期、國國仍 100%、Suggested 2 並預填、追加後為 0、逾期者回訪照算、補人只拿國民還缺的題、國國超收不提高進度（EC-24，只在本機跑；遠端記為 observation）。EC-9、EC-14 隨單一場次退役，EC-19 併入 EC-15。

資料模擬（`npm run sim:data`，Phase 69 起只跑配對研究）：一組國民黨配對，代碼數 = 預估人數；每位代碼持有人一個 persona、兩場次任一順序、兩台裝置；drop-out 第一次中途離開不再回來，其他人 20% 只來一次。以「把未配對代碼第一次的開始／完成時間往前移 15 天（回訪期限 14 天 + 1）」模擬時間經過使其逾期，依 suggested 補發代碼直到為 0。D0–D7 涵蓋兩場次（D4 比對開始時輸入的代碼；D6／D7 含 Visit、Visit Started At、Pool Index(es)），D8 = 兩場次每題各達 target 份已完成作答、兩場次 progress 皆 100% 且 completed（Phase 78 前：每題達 target 配對人數）；P1 兩次同一組題、P2 面板 paired／lapsed、P3 每位回訪者一個 visit 1 與一個 visit 2、P4 面板每場次 progress = DB、只來一次的代碼計入其完成的場次；A1／A2 由兩份 CSV 合併分析。輸出 `research-國國.csv`、`research-國民.csv`、`payments-國國.csv`、`payments-國民.csv`。

#### 手動驗證配對流程
1. `/admin/setup/mixed`（只有配對設定）→ 左欄填 Name、Description、選參與者政黨與參數 → Launch Paired Sessions。代碼數由系統給（= Est. Participants），代碼固定 8 碼、回訪期限固定 14 天，都不能設定。View Sessions 的「Batch & Progress」一組配對只佔一列（View 國國、View 國民、一個 Delete）。
2. 場次頁：Role Assignment 列出兩場次（國國 夥伴 國民黨、國民 夥伴 民進黨），沒有單一場次的 Public URL 卡；「Paired Sessions」面板：兩條連結、七個數字（滑過或 Tab 聚焦顯示說明）、Download Codes；「Codes (N)」展開後才有 Codes to add／Add Codes，表格最右兩欄 Email、Notes 可直接填寫（離開欄位或按 Enter 存檔，格式錯誤的 Email 會被拒並還原），Download Codes 的 CSV 末兩欄為 Email、Notes。
3. 以無痕視窗開「國國」連結，輸入代碼 → 驗證代碼 → 顯示「歡迎參與本實驗」→ 勾同意 → 繼續。
4. 完成後用另一個瀏覽器（另一裝置）開「國民」連結、同一代碼 →「歡迎回來本實驗」。
5. 中途關閉，再用第三個瀏覽器開同一連結、同一代碼 →「將從中斷處繼續實驗」→ 直接回到下一題。
6. 回第一個瀏覽器開「國國」連結輸入另一個代碼 →「此代碼無法再參與」。
7.「All Submission」的「Failed attempts (N)」分頁應列出本場次被拒的輸入（時間、輸入的代碼、裝置、原因）；Export Payments 末三欄為 Visit、Visit Started At、Pool Indexes，Export CSV 末五欄為 Visit、Visit Started At、Pool Index、Failed Attempts、Failed Attempt Reasons。
8. 資料品質（REQ-420.42）：Valid／Invalid 表的「Failed attempts」欄＝這筆作答的代碼用過的裝置、或輸入這個代碼，在兩個場次被拒的次數；同裝置試過別的代碼（DEVICE_USED）、試過作廢代碼（VOIDED）或 3 次以上 INVALID 為紅色，其他非 0 為橘色。點數字在該列下方展開明細（時間、場次、輸入的代碼、裝置、原因）。例：步驟 6 之後，第一個瀏覽器那筆作答應為紅色。失敗紀錄 90 天後自動刪除，請在 90 天內匯出。

### 8. 網絡圖箭頭與標籤 (REQ-409.7, Phase 80)
`node scripts/graph-gallery/capture.mjs [--out <dir>] [--no-sheets]`（約 3 分鐘，自己啟動 Vite 於 3200 埠；e2e 執行中請勿同時跑）
- 用問卷的 `NetworkGraph` 畫出 6 種頭像排列 × 1–4 條可見箭頭的所有組合（1,530 張，揭露與決策階段各算一次），從 SVG 讀回實際位置後量測
- ✓ 繞圈、交叉、箭頭尖端壓到名牌、標籤蓋住自己的箭頭尖端、標籤壓到頭像或名牌、標籤重疊：0%
- ✓ 標籤壓在別的箭頭上：4 條箭頭時 ≤ 3%（搭檔在上方角落、國下↔搭檔雙向加搭檔→您，28 張）
- 輸出 `test-results/graph-gallery/<dir>/`：`report.json`（各 k 的比例與每張圖的問題）、`compare-reported.png`（助理回報的三題）、`single-edges.png`、`sweep/k<k>-<n>.png`（每張 64 格）
- 手動看單張：`npx vite` → `/scripts/graph-gallery/index.html?k=4&layouts=2&decision=1&offset=40&count=12`

## 手動測試 GraphQL API

### 1. 啟動開發伺服器
```bash
npm run dev:server
```

### 2. 開啟 GraphQL Playground
訪問: `http://localhost:3001/graphql`

### 3. 清空資料庫 (開發環境)
```graphql
mutation {
  clearDatabase
}
```

### 4. 測試 Manual Mode

#### 建立 Manual Session
```graphql
mutation {
  createManualSession(input: {
    activeEdgeIds: ["A1-A2", "A2-B3"]
    focalNode: "A1"
    opponentNode: "B3"
    sampleSize: 20
  }) {
    session {
      _id
      scenarioIds
      focalNode
      opponentNode
      sampleSize
      metadata {
        createdFor
      }
    }
    scenariosCreated
  }
}
```

#### 查詢 Session (with scenarios)
```graphql
query {
  session(id: "<session-id>") {
    _id
    scenarios {
      _id
      edgeStates
      scenarioIndex
      status
    }
    submissionCount
  }
}
```

### 5. 測試 Batch Mode

#### 建立 Batch Sessions
```graphql
mutation {
  createBatchSessions(
    input: {
      edgeCount: 2
      focalNode: "A1"
      opponentNode: "B3"
      sampleSize: 20
    }
    name: "Test Batch Group"
    description: "Testing batch mode with k=2"
  ) {
    groupId
    sessionsCreated
    sessionIds
  }
}
```

#### 查詢 SessionGroup
```graphql
query {
  sessionGroup(id: "<group-id>") {
    _id
    name
    config {
      edgeCount
      focalNode
      opponentNode
      sampleSize
    }
    totalSessions
    totalScenarios
    mode
    status
  }
}
```

#### 查詢 Group 的 Sessions
```graphql
query {
  sessionsByGroup(groupId: "<group-id>") {
    _id
    scenarioIds
    scenarios {
      _id
      activeEdgeIds
      edgeStates
    }
    submissionCount
  }
}
```

### 6. 測試 Unified Survey Flow

#### 開始調查 (需要 Turnstile cookie)
```graphql
mutation {
  startSurvey(sessionId: "<session-id>") {
    _id
    sessionId
    results {
      scenarioId
      cooperationProbability
    }
    isCompleted
  }
}
```

#### 儲存答案
```graphql
mutation {
  saveSurveyAnswer(
    submissionId: "<submission-id>"
    scenarioId: "<scenario-id>"
    cooperationProbability: 0.75
  ) {
    _id
    results {
      scenarioId
      cooperationProbability
      answeredAt
    }
  }
}
```

#### 完成調查
```graphql
mutation {
  completeSurvey(
    submissionId: "<submission-id>"
    demographics: {
      age: 25
      gender: "male"
      education: "bachelor"
    }
  ) {
    _id
    isCompleted
    completedAt
    demographics {
      age
      gender
      education
    }
  }
}
```

#### 查詢 Scenario 的 responseCount
```graphql
query {
  scenario(id: "<scenario-id>") {
    _id
    responseCount
    targetSize
    completionRate
    status
  }
}
```

### 7. 測試 Scenario Queries

#### 查詢特定 Group 的所有 Scenarios
```graphql
query {
  scenarios(groupId: "<group-id>", status: "active") {
    _id
    activeEdgeIds
    edgeStates
    responseCount
    targetSize
    completionRate
  }
}
```

## 預期結果

### Manual Mode (k=2)
- 應建立 4 個 scenarios (2^2 = 4)
- 1 個 session 引用這 4 個 scenarios
- `metadata.createdFor` = `"manual"`

### Batch Mode (k=2)
- 應建立 66 個 sessions (C(12,2) = 66)
- 每個 session 有 4 個 scenarios (2^2 = 4)
- 總共 264 個 scenarios (66 × 4 = 264)
- SessionGroup `mode` = `"batch"`

### Survey Flow
- 每個答案儲存後，對應 Scenario 的 `responseCount` 應 +1
- 調查完成後，Session 的 `submissionCount` 應 +1
- `completionRate` = `responseCount / targetSize`

## 除錯技巧

### 檢查 MongoDB 資料
```bash
# 連接到資料庫
mongosh

# 切換到開發資料庫
use pd-dev

# 查看 collections
show collections

# 查看 scenarios
db.scenarios.find().pretty()

# 查看 sessions
db.sessions.find().pretty()

# 統計 scenarios 數量
db.scenarios.countDocuments()

# 依 groupId 統計
db.scenarios.countDocuments({ groupId: "<group-id>" })
```

### 測試失敗排查
1. **Connection Error**: 確認 MongoDB 正在運行
2. **Schema Error**: 確認所有 models 已正確匯入
3. **Timeout**: 增加 `vitest.config.ts` 中的 `testTimeout`
4. **Assertion Error**: 檢查預期值是否符合新的資料結構

## 下一步

完成測試後，進行前端重構：
1. Phase 14: Utils 層更新
2. Phase 15: Admin UI 組件更新
3. Phase 16: Survey Flow 組件更新
