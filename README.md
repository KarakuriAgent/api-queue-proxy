# api-queue-proxy

HTTP APIの前段に置く、単一FIFOキュー付きの素通しプロキシです。

このプロキシに来たすべてのHTTPリクエストを同じキューで扱い、上流サーバーへ同時に転送する数だけを `MAX_CONCURRENCY` で制限します。パス、メソッド、JSON、SSEストリーム、ステータスコード、レスポンス本文は解釈せずに転送します。

## 認証

プロキシへのアクセスには `PROXY_API_KEY` が必要です。次のどちらかのヘッダで送ります。

- `Authorization: Bearer <PROXY_API_KEY>`
- `x-api-key: <PROXY_API_KEY>`

キーが一致しない場合は 401 を返し、キューには入れません。

上流へ転送するとき、クライアントの認証ヘッダは破棄し、クライアントが使ったのと同じ形式で `UPSTREAM_API_KEY` に差し替えます。

- `Authorization: Bearer ...` で来たリクエスト → `Authorization: Bearer <UPSTREAM_API_KEY>`
- `x-api-key: ...` で来たリクエスト → `x-api-key: <UPSTREAM_API_KEY>`

上流がキー不要な場合（ローカルLLMなど）も `UPSTREAM_API_KEY` は必須です。ダミー値を設定してください。

## 設定

| 環境変数 | 必須 | デフォルト | 説明 |
| --- | --- | --- | --- |
| `UPSTREAM_BASE_URL` | はい | なし | 転送先の上流HTTP APIサーバー |
| `PROXY_API_KEY` | はい | なし | クライアントがこのプロキシに接続するためのキー |
| `UPSTREAM_API_KEY` | はい | なし | 上流へ転送するときに付けるキー |
| `MAX_CONCURRENCY` | いいえ | `1` | 上流へ同時転送する最大数 |
| `PORT` | いいえ | `3000` | プロキシの待受ポート |
| `HOST` | いいえ | `0.0.0.0` | プロキシの待受ホスト |

`UPSTREAM_BASE_URL` には、クライアントがプロキシへ送るパスの前に付けるベースURLを指定します。

例: クライアントが `http://localhost:3000/api/jobs` に送るなら、上流が `https://api.example.com` の場合は `UPSTREAM_BASE_URL=https://api.example.com` にします。

## Docker

```bash
cp .env.example .env
docker compose up -d --build
```

`.env` で転送先と並列数を指定します。

`docker-compose.yml` には `restart: unless-stopped` を設定しています。アプリのプロセスが落ちた場合や Docker デーモン再起動後に、手動停止していない限りコンテナを自動起動します。

Docker デーモン自体の自動起動はホスト OS 側で有効化してください。Linux の systemd 環境では次のように設定できます。Docker Desktop を使う場合は、OS ログイン時に Docker Desktop を起動する設定を有効にしてください。

```bash
sudo systemctl enable --now docker
sudo systemctl enable --now containerd
```

```env
UPSTREAM_BASE_URL=https://api.example.com
PROXY_API_KEY=change-me-proxy-key
UPSTREAM_API_KEY=your-upstream-api-key
MAX_CONCURRENCY=2
HOST_BIND=127.0.0.1
HOST_PORT=3000
```

ホスト側で動いているAPIサーバーへ転送する場合:

```env
UPSTREAM_BASE_URL=http://host.docker.internal:8000
PROXY_API_KEY=change-me-proxy-key
UPSTREAM_API_KEY=dummy
MAX_CONCURRENCY=2
HOST_BIND=127.0.0.1
HOST_PORT=3000
```

ベースURLを変更できるSDKやHTTPクライアントから使う場合は、このプロキシに向け、APIキーには `PROXY_API_KEY` を指定します。

```bash
export API_BASE_URL=http://localhost:3000
export API_KEY=change-me-proxy-key
```

## ローカル実行

```bash
UPSTREAM_BASE_URL=https://api.example.com PROXY_API_KEY=change-me-proxy-key UPSTREAM_API_KEY=your-upstream-api-key MAX_CONCURRENCY=2 npm start
```

## テスト

```bash
npm test
```

## License

MIT
