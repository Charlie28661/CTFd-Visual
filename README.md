# CTFd Visual — 即時題目流量視覺化

把 CTF 比賽中「誰正在對哪一題發送請求」即時畫出來的儀表板，適合投影在會場大螢幕或給出題 / 維運人員監看。

## 畫面

- **流量圖（中央）**：外圈是隊伍 / 玩家，內圈是題目（依分類分組上色）。每個請求是一顆從外圈飛向題目的粒子；
  兩者之間的連線越亮，代表最近打得越兇。題目節點越大越亮 = 越熱門。
  - Flag 答錯：題目上出現紅圈與 ✕
  - 解出題目：擴散光環與 ✓，並跳出通知（首殺會特別標示）
  - **首殺特寫**：有人拿下某題的首殺時，先響起約 2 秒的**首殺警報**（警笛、閃爍的警告牌、警示條紋、紅色準星鎖定該玩家），
    接著鏡頭一邊推近一邊環繞該玩家 → 追蹤鏡頭跟著他的流量沿連線衝向題目（畫面隨路徑轉向，流量永遠朝畫面上方飛）
    → 題目碎裂、插上旗子，鏡頭繞著題目慢慢轉 → 轉回正向並拉回全景，全程約 11 秒。文字和旗子在旋轉時會保持正立。
    同時有多個首殺會排隊播放（最多排 2 個，其餘用一般解題特效）；可在「顯示選項」選單關閉。
  - **音效**：在「顯示選項」選單勾選「音效」後，警報、蓄力、命中與插旗都有音效（瀏覽器即時合成，不需要音檔）。
    瀏覽器規定頁面要先被點過才能出聲，所以重新整理後「顯示選項」按鈕旁會出現黃點，在頁面上任意點一下即可。設定會記在瀏覽器裡。
  - 空心圓 = 還對應不到帳號的來源 IP
  - **題目服務異常**：題目節點變成空心紅圈並有紅色警示環擴散，回應變慢則是琥珀色虛線環（設定方式見下方「題目服務健康監控」）
  - **題目或隊伍很多時**：題目節點會依間距自動縮小；題目名稱放不下時只顯示一部分（服務異常 > 目前焦點相關 > 最熱門），
    其他的滑鼠移上去仍看得到。外圈放不下的隊伍 / 玩家會合併成一個虛線外框的「其他 N 隊」節點，流量不會憑空消失；
    右側排行仍會列出每一隊。連線超過 600 條時只畫最熱的 600 條。
- **題目熱度（左）**：近 60 秒各題請求數排行，附解出 / 答錯次數。服務掛掉的題目一律排在最上面並標紅。
- **活躍隊伍（右上）**：近 60 秒最活躍的隊伍，以及他們主要在打哪一題。
- **即時動態（右下）**：事件流水帳。
- **時間軸（下）**：最近 5 分鐘每秒請求數，上方標記解出（綠三角）與答錯（紅點）。

右上角顯示現在時間（以伺服器時間為準）；有題目服務異常時旁邊會出現紅色的「N 題服務異常」提示，點一下會定位到該題，
同時跳出通知與提示音（有開音效時），恢復時也會通知並顯示中斷了多久。

滑鼠移到任一節點或排行列可以只看它的流量，點一下固定。右上角的「顯示選項」下拉選單可切換「隊伍 / 個人」、篩選事件類型、開關首殺特寫與音效；旁邊是全螢幕按鈕。
流量圖預設從斜上方俯視，並且每 3 分鐘自轉一圈；滑鼠停在節點上、或點選固定焦點時會暫停。首殺特寫會從當下的角度接手運鏡，結束後轉回原角度繼續自轉。選單的「視角」區可以分別關掉自轉和斜角（系統設定為減少動態效果時，預設不自轉）。
選單的「版面」區可以收起左側欄、右側欄和時間軸，讓中間的流量圖撐滿畫面（適合投影），設定會記在瀏覽器裡。

## 快速預覽

只需要 Python 3.8+，不用安裝任何套件：

```bash
python server.py --demo
```

打開 <http://localhost:8088> 就能看到模擬流量（demo 會不定時讓某題「掛掉」或「變慢」一陣子）。
想看大型比賽的樣子，可以加上 `--demo-scale 6`，題目和隊伍都會變成 6 倍。

## 架構

```
CTFd 外掛 ──────┐  (誰開了哪題、提交 flag、下載附件；同時回報 使用者 ↔ IP)
封包監聽器 ─────┼──POST /api/ingest──▶  server.py  ──SSE──▶  瀏覽器
access log 收集器┘  (哪個 IP 正在連哪一題的服務)
```

題目服務的流量只看得到來源 IP；伺服器會用 CTFd 外掛回報的登入紀錄把 IP 對回使用者 / 隊伍。

| 路徑 | 用途 |
| --- | --- |
| `server.py` | 視覺化伺服器（收事件、推播、提供網頁），只用標準函式庫 |
| `web/` | 前端頁面 |
| `ctfd_plugin/ctfd_visual/` | CTFd 外掛 |
| `collectors/sniffer.py` | 封包監聽收集器（需要 scapy + root） |
| `collectors/nginx_tail.py` | 反向代理 access log 收集器 |
| `demo.py` | 模擬流量 |

## 正式部署

### 1. 啟動視覺化伺服器

```bash
cp config.example.json config.json   # 修改 ingest_token 與 port_map
python server.py
```

`config.json` 欄位：

| 欄位 | 說明 |
| --- | --- |
| `ingest_token` | 收集器上傳事件用的密鑰。沒設定的話每次啟動會隨機產生並印出來 |
| `view_key` | 選用。設定後要用 `http://host:8088/?key=...` 才能看儀表板 |
| `mask_ip` | `true`（預設）時，對應不到帳號的 IP 會顯示成 `anon-xxxxx` 而不是真實 IP |
| `port_map` | 題目服務的 port → 題目。值可以是題目名稱、CTFd 題目 id（數字），或 `{"challenge": 名稱, "category": 分類}`；鍵可以是單一 port 或範圍 `"8001-8010"` |
| `host_map` | 網域 → 題目（給帶有 `host` 欄位的事件用） |
| `title` | 頁面標題 |

也可以用環境變數 `VISUAL_HOST` / `VISUAL_PORT` / `VISUAL_TOKEN` / `VISUAL_VIEW_KEY` 或 `--host --port --token` 參數覆寫。

### 2. 安裝 CTFd 外掛

把 `ctfd_plugin/ctfd_visual` 整個資料夾複製到 CTFd 的 `CTFd/plugins/` 底下，設定環境變數後重啟 CTFd：

```bash
CTFD_VISUAL_URL=http://<visual 伺服器>:8088
CTFD_VISUAL_TOKEN=<ingest_token>
```

docker-compose 的寫法：

```yaml
services:
  ctfd:
    environment:
      - CTFD_VISUAL_URL=http://visual:8088
      - CTFD_VISUAL_TOKEN=換成你的token
    volumes:
      - ./CTFd_visual/ctfd_plugin/ctfd_visual:/opt/CTFd/CTFd/plugins/ctfd_visual:ro
  visual:
    image: python:3.12-slim
    working_dir: /app
    command: python server.py
    volumes:
      - ./CTFd_visual:/app:ro
    ports:
      - "8088:8088"
```

外掛回報的事件：開啟題目、Flag 正確 / 錯誤、查看提示、下載附件。其他選項：

- `CTFD_VISUAL_INCLUDE_ADMINS=1`：連管理員的操作也顯示（預設不顯示）
- `CTFD_VISUAL_SYNC=0`：不主動同步題目清單，題目被玩家碰到才會出現在畫面上

外掛只在比賽開始後同步題目，隱藏題目與尚未解鎖（有前置條件）的題目不會主動送出。

### 3. 監控題目服務的流量（擇一或併用）

**封包監聽** — 適合 pwn / nc 類題目，或題目直接對外開 port：

```bash
pip install scapy
sudo python3 collectors/sniffer.py --server http://127.0.0.1:8088 --token <ingest_token> --ports 31337,8001-8010 --iface eth0
```

要在看得到玩家真實 IP 的對外網卡上跑；port 與題目的對應寫在 `config.json` 的 `port_map`。

**讀 access log** — 適合 web 題掛在 nginx 等反向代理後面：

```bash
python3 collectors/nginx_tail.py --server http://127.0.0.1:8088 --token <ingest_token> --map /var/log/nginx/web1.access.log="Baby Login"
```

每行第一欄必須是來源 IP（nginx 預設格式即可），`--map` 可重複指定多個 log。

### 4. 題目服務健康監控

在 `config.json` 加上 `health`，視覺化伺服器會定時主動檢查每一題的服務：

```json
"health": {
  "interval": 15,
  "timeout": 4,
  "fail_after": 2,
  "slow_ms": 1500,
  "checks": {
    "ret2win": "tcp://10.0.0.5:31337",
    "Baby Login": "https://login.ctf.example.com/",
    "12": "10.0.0.6:31338"
  }
}
```

- `checks` 的鍵是題目名稱或題目 id；值是 `tcp://主機:port`（只測能否連線，沒寫協定也當 tcp）或 `http(s)://` 網址
  （回應 5xx 才算異常，4xx 代表服務有在回應）。https 預設不驗證憑證，要驗證請加 `"verify_tls": true`。
- 連續失敗 `fail_after` 次才判定為「服務異常」，避免偶發失敗誤報；能連上但超過 `slow_ms` 毫秒算「回應慢」。
- 狀態變化會印在伺服器的終端機上。
- 視覺化伺服器要能連到題目所在的網路；連不到的話，可以在題目機器上自己檢查，再用下面的 API 回報 `health`。

### 自己送事件

任何來源都可以直接打 API：

```bash
curl -X POST http://127.0.0.1:8088/api/ingest -H "X-Visual-Token: <ingest_token>" -H "Content-Type: application/json" -d '{"events":[{"type":"traffic","ip":"203.0.113.7","port":31337,"count":5}]}'
```

事件欄位：

| 欄位 | 說明 |
| --- | --- |
| `type` | `view` `download` `hint` `traffic` `fail` `solve`，或只用來建立 IP 對應的 `seen` |
| `ip` | 來源 IP |
| `user` | 選用，`{"name": ..., "team": ...}`；沒給就用 `ip` 查對應 |
| 題目 | `challenge`（物件 `{id,name,category,value}` 或名稱字串）、`challenge_id`、`port`、`host` 擇一 |
| `count` | `traffic` 事件代表的請求數（預設 1） |

回報題目服務健康狀態（例如用自己的監控系統）：

```bash
curl -X POST http://127.0.0.1:8088/api/ingest -H "X-Visual-Token: <ingest_token>" -H "Content-Type: application/json" -d '{"health":[{"challenge":"ret2win","status":"down","detail":"拒絕連線"}]}'
```

`status` 是 `up`、`slow` 或 `down`；題目用和事件一樣的欄位指定；可另外帶 `latency_ms` 和 `detail`（說明文字）。

## 注意事項

- **同一個對外 IP 多人共用**（例如同一間教室的 NAT）時，題目服務的流量會算在該 IP 最近一次登入的使用者身上。
- 狀態都在記憶體裡，重啟伺服器後統計會歸零（題目清單與解題數會由外掛重新同步）。
- 動態開題（每隊一個容器、port 不固定）目前沒有自動對應，需要自己把「port → 題目」的事件送進 `/api/ingest`。
- 儀表板本身沒有登入機制；要對外公開請設定 `view_key` 或放在有驗證的反向代理後面。
- CTFd 外掛是依照 CTFd 3.x 的 API 寫的，上線前請先在測試環境確認事件有正常送出。
