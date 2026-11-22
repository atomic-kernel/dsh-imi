# 协议

传输：TCP；编码：UTF-8 JSON，一行一帧（NDJSON）。
客户端、服务端、DSH 插件共用 `packages/protocol/index.mjs`。

## 帧

```jsonc
// 请求
{"t":"req","rid":"c1","type":"auth.login","data":{"username":"alice","password":"..."}}

// 响应
{"t":"res","rid":"c1","ok":true,"data":{...}}

// 错误
{"t":"res","rid":"c1","ok":false,"err":{"code":"CREDENTIALS","message":"用户名或密码错误"}}

// 事件
{"t":"evt","e":"message.new","data":{"message":{...}}}
```

`rid` 由客户端生成，服务端原样带回；同一连接上可以并发多个请求。

## 认证

| type | data | 成功响应 |
|---|---|---|
| `auth.register` | `{ username, displayName, password }` | `{ account, token }` |
| `auth.login` | `{ username, password }` | `{ account, token }` |
| `auth.resume` | `{ token }` | `{ account, token }` |
| `auth.me` | `{}` | `{ account }` |

- `username`：`^[a-z][a-z0-9_-]{2,19}$`，全局唯一。
- `password`：4–128 字符；服务端用 scrypt + 随机 salt 存哈希。
- `token`：服务端内存态；服务重启后失效，客户端需重新登录。

## 群组

| type | data | 成功响应 |
|---|---|---|
| `groups.list` | `{}` | `{ groups: Group[] }`（含未加入的群，`joined` 标记） |
| `groups.create` | `{ name }` | `{ group }`，创建者自动入群 |
| `groups.join` | `{ groupId }` | `{ group }` |
| `groups.open` | `{ groupId, limit? }` | `{ group, messages: Message[], members: Member[] }`（仅成员） |
| `members.list` | `{ groupId }` | `{ members: Member[] }` |

`Group`：

```jsonc
{
  "id": "uuid",
  "name": "研发",
  "ownerId": "uuid",
  "memberCount": 3,
  "memberIds": ["uuid"],
  "createdAt": "ISO",
  "lastMessage": { "id": "uuid", "senderId": "uuid", "senderName": "爱丽丝", "text": "…", "createdAt": "ISO" },
  "joined": true
}
```

## 消息

| type | data | 成功响应 |
|---|---|---|
| `messages.send` | `{ groupId, text, replyTo? }` | `{ message }` |
| `messages.mentionNames` | `{ groupId, text }` | `{ names: string[] }` |

`Message`：

```jsonc
{
  "id": "uuid",
  "groupId": "uuid",
  "senderId": "uuid",
  "senderName": "爱丽丝",
  "senderUsername": "alice",
  "text": "@bob 帮我看下",
  "mentions": ["bob 的 accountId"],
  "replyTo": { "id": "uuid", "senderId": "uuid", "text": "被引用消息的摘要" },
  "createdAt": "ISO"
}
```

规则：

- 文本 1–4000 字符。
- `@username` 由服务端解析成 `mentions`（去重、最多 20 个、未知用户名忽略）。
- `replyTo` 必须指向同群的一条已存在消息，否则 `REPLY_INVALID`。
- 只有群成员能发消息和读历史（`NOT_MEMBER`）。

## 事件

| e | data | 触发 |
|---|---|---|
| `message.new` | `{ message }` | 有人发消息，广播给群成员 |
| `group.created` | `{ group }` | 建群 |
| `group.joined` | `{ group, member }` | 有人入群 |
| `presence.changed` | `{ accountId, username, displayName, state, at }` | 登录/断开 |

## 错误码

`BAD_FRAME`、`BAD_REQUEST`、`UNAUTHORIZED`、`USERNAME_TAKEN`、`USERNAME_INVALID`、
`CREDENTIALS`、`NOT_FOUND`、`NOT_MEMBER`、`TEXT_INVALID`、`GROUP_NAME_INVALID`、
`REPLY_INVALID`、`INTERNAL`。

错误响应格式统一为 `{"ok":false,"err":{"code","message"}}`。

## 持久化

```text
<dataDir>/
├─ accounts.json            # [{ id, username, displayName, salt, hash, createdAt }]
├─ groups.json              # [{ id, name, ownerId, memberIds, createdAt }]
└─ messages/<groupId>.jsonl # 每行一条 Message
```

账号/群用临时文件 + rename 原子写；消息用追加写。

## 限额

| 项 | 值 |
|---|---|
| 用户名 | 3–20 |
| 显示名 | 1–24 |
| 密码 | 4–128 |
| 群名 | 1–40 |
| 文本 | 4000 |
| 历史默认/最大 | 50 / 200 |
| 单条帧上限 | 1 MiB |
