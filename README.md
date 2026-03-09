# Cloudflare Worker Mailbox Receiver

A Cloudflare Workers-based email receiving app. It supports API-driven mailbox creation, message retrieval, and verification-code detection.

## Features

- Create mailbox addresses via API
- Receive domain emails via Cloudflare Email Routing
- Store messages in D1
- Extract verification codes from subject/body

## Deployment

1. Create a D1 database and update `wrangler.toml` with the real `database_id`.
2. Set your email domain in `wrangler.toml` (`MAIL_DOMAIN`).
3. Install deps.

```bash
npm install
```

4. Apply schema to the **remote** D1 (recommended for production).

```bash
npx wrangler d1 execute DB --remote --file=./schema.sql
```

If you are using `wrangler dev --local`, apply schema to the local D1 instead:

```bash
npx wrangler d1 execute DB --local --file=./schema.sql
```

5. (Recommended) Set an API token.

```bash
wrangler secret put API_TOKEN
```

6. Deploy.

```bash
npm run deploy
```

7. Configure Cloudflare Email Routing for your domain and set the catch-all rule to this Worker.

## 部署流程（含登录与建库）

1. 登录 Cloudflare：

```bash
npx wrangler login
```

2. 创建 D1 数据库：

```bash
npx wrangler d1 create mailbox
```

将输出的 `database_id` 填入 `wrangler.toml` 的 `database_id`。

3. 设置域名与可选参数：

- `MAIL_DOMAIN = "你的域名"`
- （可选）`ALLOW_UNREGISTERED = "true"`

4. 安装依赖并给线上 D1 建表：

```bash
npm install
npx wrangler d1 execute DB --remote --file=./schema.sql
```

5. （可选但建议）设置 API_TOKEN：

```bash
npx wrangler secret put API_TOKEN
```

6. 部署：

```bash
npm run deploy
```

7. 在 Cloudflare Email Routing 中为你的域名配置 Catch-all，目标选择本 Worker。

## API

All API routes are under `/api`. If `API_TOKEN` is set, add header `Authorization: Bearer <token>`.

### Create mailbox

With token:

```bash
curl -X POST https://<your-worker-domain>/api/mailboxes \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{"id":"test123"}'
```

Without token:

```bash
curl -X POST https://<your-worker-domain>/api/mailboxes \
  -H "Content-Type: application/json" \
  -d '{"id":"test123"}'
```

Response:

```json
{
  "id": "test123",
  "address": "test123@example.com",
  "created_at": "2026-03-08T00:00:00.000Z"
}
```

If you omit `id`, a random mailbox id will be generated.

### Get mailbox

```bash
curl https://<your-worker-domain>/api/mailboxes/test123
```

### List messages

```bash
curl "https://<your-worker-domain>/api/mailboxes/test123/messages?limit=50"
```

### Get a message

```bash
curl https://<your-worker-domain>/api/mailboxes/test123/messages/<message-id>
```

Message response includes `codes` (detected verification codes).

## Notes

- `ALLOW_UNREGISTERED=true` will auto-create mailboxes when emails arrive.
- Verification code detection is numeric by default (4-8 digits) and scans subject + text body.
- For large emails, the text/html content is truncated to 20k chars.

## Troubleshooting

### 500 Internal Server Error when creating mailbox (after deployment)

Most common cause: schema was applied to **local** D1, but API is hitting **remote** D1.

Check which database you are querying:

```bash
npx wrangler d1 execute DB --command "SELECT name FROM sqlite_master WHERE type='table';"
```

If you see this line, you are on local D1:

```
Executing on local database DB ... add a --remote flag
```

Fix by applying schema to remote D1:

```bash
npx wrangler d1 execute DB --remote --file=./schema.sql
```

### `wrangler tail` has no logs

Make sure the request is hitting the same deployed Worker:

```bash
npx wrangler tail cf-mailbox-worker --format pretty
```

Then send the request again to the deployed URL.
