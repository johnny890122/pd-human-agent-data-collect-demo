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
- ✓ 逾期（回訪期限）與作廢代碼的題目優先重新分配；suggested／progress 計算；progress ≥ 100% → 兩場次 completed
- ✓ 配對場次結束時不需輸入代碼（開始時已寫入）；非配對場次仍需要
- ✓ 刪除任一場次 = 刪除整組配對；失敗嘗試 90 天 TTL

E2E（`npm run test:e2e`，PC 與手機各跑一次）步驟 13「Paired sessions」與 EC-16…EC-19：UI 建立配對並下載代碼 → 錯誤代碼 → 第一次（無代碼步驟）→ 另一裝置第二次、中途離開 → 第三裝置以代碼續答（不經 intro）→ 同裝置換碼被拒 → 管理頁面板、代碼欄、兩份 CSV 新欄位 → 從列表刪除其中一場次，整組消失。

資料模擬（`npm run sim:data`）P1–P6：代碼持有人兩場次任一順序、兩台裝置；20% 只來一次，以「把完成時間往前移 15 天」模擬時間經過使其逾期，依 suggested 補發代碼直到每題都達 target 配對人數；比對 CSV／付款清單新欄位與 DB。

#### 手動驗證配對流程
1. `/admin/setup/mixed` →「Paired (配對)」→ 選參與者政黨、Codes、Return window → Launch Paired Sessions。
2. 場次頁的「Paired Sessions」面板：兩條連結、Download Codes。
3. 以無痕視窗開「國國」連結，輸入代碼 → 驗證代碼 → 顯示「這是您第一次參與（第一部分）」→ 勾同意 → 繼續。
4. 完成後用另一個瀏覽器（另一裝置）開「國民」連結、同一代碼 →「歡迎回來，這是您的第二部分」。
5. 中途關閉，再用第三個瀏覽器開同一連結、同一代碼 →「您上次尚未完成，將從中斷處繼續」→ 直接回到下一題。
6. 回第一個瀏覽器開「國國」連結輸入另一個代碼 →「此裝置已使用其他代碼參與，請聯絡研究人員」。
7. 面板的 Failed attempts 應列出被拒的輸入；Export CSV／Export Payments 末三欄為 Visit、Visit Started At、Pool Index(es)。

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
