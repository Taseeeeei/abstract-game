# 二人零和有限確定完全情報ゲーム（オンライン対戦つき）

ふたりで遊ぶ14のボードゲーム（将棋、5五将棋、量子将棋、チェス、リバーシ、五目並べ、四目並べ、三目並べ、マンカラ、ドット&ボックス、スクエアーズ、チェッカー、はさみ将棋、コリドール）。

- **この端末でふたりで**：1台のスマホを交代で使う。通信は不要。
- **オンラインで対戦**：ゲームを選ぶと4文字のコードができる。友達がコードか招待リンクで参加すると対戦が始まる。

## Render で公開する

1. GitHub に新しいリポジトリを作り、このフォルダの中身をそのまま push する。
   ```
   git init
   git add .
   git commit -m "二人零和有限確定完全情報ゲーム"
   git branch -M main
   git remote add origin https://github.com/<あなたのアカウント>/boardgame-box.git
   git push -u origin main
   ```
2. Render のダッシュボードで **New → Blueprint** を選び、そのリポジトリをつなぐ。
   `render.yaml` が読み込まれ、無料プランの Web Service「boardgame-box」ができる。
   （手で作る場合は **New → Web Service**：Runtime は Node、Build Command は `npm install`、Start Command は `npm start`、Instance Type は Free、Health Check Path は `/healthz`。）
3. デプロイが終わったら `https://boardgame-box-xxxx.onrender.com` を開く。
   スマホでは共有メニューから「ホーム画面に追加」すると、アプリのように起動できる。

## 知っておくこと

- 無料プランのサーバーは、15分間アクセスもメッセージもないと休止する。休止中に開くと、起動まで1分ほど待つ。アプリは自動で起こしてからつなぐ。
- 対戦中は、アプリが1分ごとに合図を送るのでサーバーは休止しない。
- 部屋はサーバーのメモリにだけ置く。サーバーが再起動して部屋が消えても、ふたりの端末が持っている盤面から自動で部屋を作り直す。
- 休止をなくしたい場合は、Render の有料プラン（Starter）に変える。

## 手元で動かす

```
npm install
npm start
```
http://localhost:3000 を開く。同じWi-Fiの別のスマホからは `http://<このPCのIPアドレス>:3000` で参加できる。

## ファイル

すべてリポジトリの一番上（フォルダに入れない）に置きます。

- `index.html`：アプリ本体（ゲームのルールと画面はすべてここ）
- `favicon.png`、`apple-touch-icon.png`、`icon-192.png`、`icon-512.png`、`manifest.webmanifest`：アプリのアイコンと、ホーム画面に追加したときの名前
- `server.js`：ページの配信と、WebSocket（`/ws`）での盤面の中継
- `package.json`、`package-lock.json`：Node.js の設定
- `render.yaml`：Render の設定
