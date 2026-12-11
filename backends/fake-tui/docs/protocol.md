# 协议

传输：TCP；编码：UTF-8 JSON，一行一帧（NDJSON）。
客户端、服务端、backend 实现共用 `backends/fake-tui/src/protocol/index.mjs`。

> 本文只描述 fake chat server/TUI 的线上协议。dsh-imi 核心不直接使用本协议；
> 选中的 backend 实现负责把 `mentions` / `replyTo` 等字段加工成纯文本，再调用
> 核心注入的 `input(text)` 回调。过滤、引用拼装、输出点规则见
> [backend 合同](../../../docs/design/backend-contract.md)。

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
| `groups.invite` | `{ groupId, username }` | `{ group }`，成员邀请另一个用户入群 |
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

规则：

- 群聊至少 **2 名成员** 才能发消息；只有 1 人时返回 `GROUP_MIN_MEMBERS`。
  创建者用 `groups.invite` 拉人，或让对方 `groups.join`。
- 只有群成员能读历史；非成员 `groups.open` 返回 `NOT_MEMBER`。
- 邀请人必须是群成员；目标不存在返回 `NOT_FOUND`，已在群里返回 `BAD_REQUEST`。

## 私聊

| type | data | 成功响应 |
|---|---|---|
| `dm.list` | `{}` | `{ conversations: DirectConversation[] }` |
| `dm.open` | `{ conversationId }` 或 `{ username }` / `{ accountId }`；可选 `limit` | `{ conversation, messages: Message[] }` |
| `dm.send` | `{ conversationId, text, replyTo? }` 或 `{ username, text, replyTo? }` | `{ message }` |

`DirectConversation`：

```jsonc
{
  "id": "dm_<accountId>_<accountId>",  // 两个 id 排序后拼接，确定且稳定
  "kind": "dm",
  "peer": { "id": "uuid", "username": "bob", "displayName": "鲍勃" },
  "createdAt": "ISO",
  "lastMessage": { "id": "uuid", "senderId": "uuid", "senderName": "鲍勃", "text": "…", "createdAt": "ISO" }
}
```

规则：

- `dm.open` 幂等：第一次打开就建立会话（可以为空），之后双方看到同一个 `conversationId`。
- 只有两个参与者能 `dm.open` / `dm.send`；第三方读或写都返回 `NOT_MEMBER`。
- 不能和自己私聊（`BAD_REQUEST`）；目标用户不存在返回 `NOT_FOUND`。
- 私聊是**天然定向**的：文本里的 `@username` 不解析，`mentions` 恒为 `[]`；
  每条消息带 `recipientId`，表示唯一的接收者。
- 支持引用回复；`replyTo` 必须属于同一会话，否则 `REPLY_INVALID`。
- `dm.send` 可以直接传 `username` 开新会话再发送；TUI 使用 `conversationId`。

私聊 `Message`：

```jsonc
{
  "id": "uuid",
  "kind": "dm",
  "conversationId": "dm_<accountId>_<accountId>",
  "senderId": "uuid",
  "senderName": "爱丽丝",
  "senderUsername": "alice",
  "recipientId": "uuid",
  "text": "这句只发给你",
  "mentions": [],
  "replyTo": { "id": "uuid", "senderId": "uuid", "text": "被引用消息的摘要" },
  "createdAt": "ISO"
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
| `message.new` | `{ message }` | 群里有新消息，广播给群成员 |
| `dm.message` | `{ conversation, message }` | 私聊新消息，分别推给两个参与者；`conversation.peer` 按接收者视角生成 |
| `group.created` | `{ group }` | 建群 |
| `group.joined` | `{ group, member }` | 有人入群或被邀请入群 |
| `presence.changed` | `{ accountId, username, displayName, state, at }` | 登录/断开 |

## 错误码

`BAD_FRAME`、`BAD_REQUEST`、`UNAUTHORIZED`、`USERNAME_TAKEN`、`USERNAME_INVALID`、
`CREDENTIALS`、`NOT_FOUND`、`NOT_MEMBER`、`TEXT_INVALID`、`GROUP_NAME_INVALID`、
`GROUP_MIN_MEMBERS`、`REPLY_INVALID`、`INTERNAL`。

错误响应格式统一为 `{"ok":false,"err":{"code","message"}}`。

## 持久化

```text
<dataDir>/
├─ accounts.json            # [{ id, username, displayName, salt, hash, createdAt }]
├─ groups.json              # [{ id, name, ownerId, memberIds, createdAt }]
├─ directs.json             # [{ id, memberIds: [accountId, accountId], createdAt }]
└─ messages/
   ├─ <groupId>.jsonl       # 每行一条群 Message
   └─ <conversationId>.jsonl # 每行一条私聊 Message（conversationId 以 dm_ 开头）
```

账号/群/私聊用临时文件 + rename 原子写；消息用追加写。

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
